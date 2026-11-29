import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AccessPrincipal } from '../../shared/access-control.interface';
import type { StocktakeSheet } from '../../shared/inventory-stocktake.interface';
import { STOCKTAKE_PHOTO_LIMIT } from '../../shared/inventory-stocktake.interface';
import { InventoryStocktakePhotoService } from '../../server/modules/inventory-management/inventory-stocktake-photo.service';
import { stocktakeMonth } from '../../server/modules/inventory-management/inventory-stocktake.rules';
import { InventoryStocktakeStore } from '../../server/modules/inventory-management/inventory-stocktake.store';

describe('重点抽盘核验照片', () => {
  const principal: AccessPrincipal = { role: 'admin', purchaseBuilding: null, accountId: 'account-test', displayName: '抽盘测试员' };
  const month = stocktakeMonth();
  const target = { month, building: 'A楼' as const, recordId: 'recSample' };
  const request = { ...target, clientMutationId: 'photo-test-upload', source: 'paste' as const };
  const file = { buffer: Buffer.from('isolated test input'), mimetype: 'image/jpeg' };
  const original = Buffer.from('watermarked evidence'), thumbnail = Buffer.from('small thumbnail');
  const current = jest.fn(), render = jest.fn();
  let root: string, store: InventoryStocktakeStore, service: InventoryStocktakePhotoService;
  const create = () => new InventoryStocktakePhotoService(store, { current } as never, { renderStocktakePhoto: render } as never);
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'nt-stocktake-proof-'));
    store = new InventoryStocktakeStore(join(root, 'ledger.json'));
    const line = (recordId: string) => ({
      inventory: { recordId, building: 'A楼', name: '光纤', sku: 'C514', specialty: '弱电' },
      version: 1, status: 'draft', actualQuantity: null, note: '', confirmer: null,
    });
    store.update(state => {
      state.sheets.push({ month, building: 'A楼', status: 'open', version: 1,
        lines: [line('recSample'), line('recOther')], review: { lines: [line('recReview')], status: 'open', version: 1 },
      } as unknown as StocktakeSheet);
      return true;
    });
    current.mockReset();
    render.mockReset().mockResolvedValue({ original, thumbnail });
    service = create();
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('生成服务端署名和物品绑定，上传回执可在重新登录与重启后重用，历史行继续展示', async () => {
    const [a, b] = await Promise.all([
      service.upload(request, file, principal, 'session-a'), service.upload(request, file, principal, 'session-a'),
    ]);
    expect(a).toEqual(b);
    expect(render).toHaveBeenCalledTimes(1);
    expect(render).toHaveBeenCalledWith(file, expect.objectContaining({ month, building: 'A楼', itemName:'光纤', sku:'C514',
      uploadedBy: principal.displayName, uploadedAt: a.uploadedAt, source: 'paste' }));
    const saved = store.read().sheets[0];
    expect(saved.version).toBe(1);
    expect(saved.lines[0]).toMatchObject({ version: 1, status: 'draft', photos: [a] });
    expect(saved.lines[0].sync).toBeUndefined();
    expect(saved.lines[1].photos).toBeUndefined();
    store.update(state => {state.sheets[0].lines[0].status = 'confirmed'; return true;});
    const restarted = create();
    await expect(restarted.upload(request, file, principal, 'session-b')).resolves.toEqual(a);
    await expect(restarted.read(target, a.id, 'original', principal)).resolves.toEqual(original);
    await expect(restarted.read(target, a.id, 'thumbnail', principal)).resolves.toEqual(thumbnail);
    await expect(restarted.upload(request, { ...file, buffer: Buffer.from('other') }, principal, 'session-b')).rejects.toThrow('内容不同');
  });

  it('阻止跨月、跨楼、跨记录或核盘条目引用照片', async () => {
    const a = await service.upload(request, file, principal, 'x');
    const bAdmin: AccessPrincipal = { role:'inventory_admin', purchaseBuilding:'B楼', accountId:'b', displayName:'B楼测试' };
    await expect(service.upload(request, file, bAdmin, 'b')).rejects.toThrow();
    await expect(service.read(target, a.id, 'thumbnail', bAdmin)).rejects.toThrow();
    await expect(service.read({ ...target, recordId:'recOther' }, a.id, 'original', principal)).rejects.toThrow();
    await expect(service.read({ ...target, month:'2019-01' }, a.id, 'original', principal)).rejects.toThrow();
    await expect(service.read({ ...target, building:'B楼' }, a.id, 'original', principal)).rejects.toThrow();
    await expect(service.read(target, '../ledger.json', 'original', principal)).rejects.toThrow();
    await expect(service.upload({ ...request, recordId:'recReview', clientMutationId:'review-photo' }, file, principal, 'x')).rejects.toThrow();
    await expect(service.upload({ ...request, scope:'review' }, file, principal, 'x')).rejects.toThrow();
    expect(render).toHaveBeenCalledTimes(1);
  });

  it('渲染期间确认的行不会再写照片，也不留下业务回执；同一待盘行最多保留六张', async () => {
    let finish!: (v: { original: Buffer; thumbnail: Buffer }) => void;
    render.mockImplementationOnce(() => new Promise(resolve => {finish = resolve;}));
    const pending = service.upload(request, file, principal, 'x');
    store.update(state => {state.sheets[0].lines[0].status = 'confirmed'; return true;});
    finish({ original, thumbnail });
    await expect(pending).rejects.toThrow('待盘');
    expect(store.read().receipts).toHaveLength(0);
    expect(readdirSync(root)).toEqual(['ledger.json']);
    for (let i = 0; i < STOCKTAKE_PHOTO_LIMIT; i++)
      await service.upload({ ...request, recordId: 'recOther', clientMutationId:'test-photo-' + i }, file, principal, 'x');
    await expect(service.upload({ ...request, recordId: 'recOther', clientMutationId:'test-photo-extra' }, file, principal, 'x')).rejects.toThrow('最多上传');
    expect(store.read().sheets[0].lines[1].photos).toHaveLength(STOCKTAKE_PHOTO_LIMIT);
  });

  it('按行专业区分只读与上传权限', async () => {
    const photo = await service.upload(request, file, principal, 'x');
    const reader: AccessPrincipal = {
      role: 'guest', accountId: 'reader-test', purchaseBuilding: null, displayName: '只读测试',
      effectiveAuthorization: {
        mode: 'independent',
        baseline: { nativeRole: null, pages: [], rules: [
          { id:'read-proof', module:'stocktake', actions:['read'], effect:'allow', buildings:['A楼'], specialties:['弱电'] },
        ] },
        overrides: { rules: [], allowPages: [], denyPages: [] },
      },
    };
    await expect(service.read(target, photo.id, 'thumbnail', reader)).resolves.toEqual(thumbnail);
    await expect(service.upload(request, file, reader, 'reader')).rejects.toThrow();
    reader.effectiveAuthorization!.baseline.rules[0].specialties = ['暖通'];
    await expect(service.read(target, photo.id, 'thumbnail', reader)).rejects.toThrow();
    expect(render).toHaveBeenCalledTimes(1);
  });
});

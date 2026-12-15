import type { HttpService } from '@nestjs/axios';
import type { Request } from 'express';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AccessPrincipal } from '../../shared/access-control.interface';
import { personalPermissionPagePaths, type PersonalPermissionRule } from '../../shared/business-permissions';
import { FilePublicationController } from '../../server/modules/file-publication/file-publication.controller';
import { FilePublicationGateway } from '../../server/modules/file-publication/file-publication.gateway';
import { FilePublicationService } from '../../server/modules/file-publication/file-publication.service';
import { FilePublicationStore } from '../../server/modules/file-publication/file-publication.store';
import type { UnifiedAccessService } from '../../server/common/access/unified-access.service';
import { getTenantAccessToken } from '../../server/common/feishu/bitable-direct-read';

jest.mock('../../server/common/feishu/bitable-direct-read', () => ({
  getTenantAccessToken: jest.fn().mockResolvedValue('fixture-tenant-token'),
}));

const original = 'https://example.feishu.cn/base/Demo?table=tblDefault';
const secondary = 'https://example.feishu.cn/base/Demo?table=tblSecondary';
const changed = 'https://example.feishu.cn/wiki/FakeWiki?table=tblReplacement';
const admin: AccessPrincipal = { role: 'admin', purchaseBuilding: null, accountId: 'local-fixture-admin' };
const guest: AccessPrincipal = { role: 'guest', purchaseBuilding: null };
const rule = (module: PersonalPermissionRule['module'], actions: PersonalPermissionRule['actions']): PersonalPermissionRule =>
  ({ id: module, module, actions, effect: 'allow', buildings: null, specialties: null });
const actor = (rules: PersonalPermissionRule[]): AccessPrincipal => ({
  ...guest, accountId: 'local-fixture-authorized',
  effectiveAuthorization: {
    mode: 'independent', baseline: { nativeRole: null, pages: [], rules },
    overrides: { allowPages: [], denyPages: [], rules: [] },
  },
});

describe('shared publication presets', () => {
  const keys = ['FILE_PUBLICATION_STATE_DIR', 'FILE_PUBLICATION_TABLES_JSON', 'FILE_PUBLICATION_GROUPS_JSON', 'PUBLIC_BASE_URL'];
  let old: Array<string | undefined>;
  let root: string;
  let gateway: FilePublicationGateway;
  let service: FilePublicationService;
  let store: FilePublicationStore;
  const columns = [
    { field_id: 'fldTitle', field_name: '资料名称', type: 1, is_primary: true },
    { field_id: 'fldExtra', field_name: '适用范围', type: 1 },
    { field_id: 'fldFile', field_name: '附件', type: 17 },
    { field_id: 'fldSpecialty', field_name: '专业', type: 3, property: { options: [
      { id: 'optElectrical', name: '电气' }, { id: 'optEmpty', name: '' },
    ] } },
  ];
  const ok = (data: unknown) => ({ data: { code: 0, data } });
  const http = { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn() };
  const fakeApp = { axiosRef: http } as unknown as HttpService;
  const revision = () => gateway.presetOptions().presetRevision;

  beforeEach(async () => {
    jest.resetAllMocks();
    jest.mocked(getTenantAccessToken).mockResolvedValue('fixture-tenant-token');
    old = keys.map(key => process.env[key]);
    root = await mkdtemp(join(tmpdir(), 'file-publication-presets-test-'));
    process.env.FILE_PUBLICATION_STATE_DIR = root;
    process.env.FILE_PUBLICATION_TABLES_JSON = JSON.stringify([{ label: '原台账', url: original, extraFields: ['适用范围'] }]);
    process.env.FILE_PUBLICATION_GROUPS_JSON = JSON.stringify([{ name: '演示通知群', id: 'oc_demo' }]);
    process.env.PUBLIC_BASE_URL = 'https://console.example.test';
    http.get.mockImplementation(async (url: string) => url.includes('/wiki/v2/')
      ? ok({ node: { obj_type: 'bitable', obj_token: 'Demo' } })
      : ok({ items: columns, has_more: false }));
    gateway = new FilePublicationGateway(fakeApp);
    store = new FilePublicationStore();
    service = new FilePublicationService(store, gateway);
  });

  afterEach(async () => {
    await service.onModuleDestroy();
    keys.forEach((key, i) => old[i] === undefined ? delete process.env[key] : process.env[key] = old[i]);
    await rm(root, { recursive: true, force: true });
  });

  it('adds, renames, changes and deletes named entries with read-only validation and no record ACL expansion', async () => {
    const seed = revision();
    expect(await gateway.parse(original + '&view=fixture', [])).toMatchObject({ sourceUrl: original, fields: expect.arrayContaining([
      expect.objectContaining({ key: 'fldExtra' }),
    ]) });
    const added = await service.changePresets(admin, { action: 'add', revision: seed, label: '共享发布台账', url: secondary + '&view=fixture' });
    expect(added.sources).toEqual([{ label: '原台账', url: original }, { label: '共享发布台账', url: secondary }]);
    const publisher = actor([rule('file_publication', ['create'])]);
    expect(service.getOptions(publisher)).toMatchObject({ sources: added.sources, canPublish: true, canReadPublication: false,
      groups: [{ name: '演示通知群', id: 'oc_demo' }], recordSources: [] });
    expect(service.getOptions(publisher)).not.toHaveProperty('presetRevision');
    expect(() => service.getOptions(guest)).toThrow('无权');
    await expect(service.parse(publisher, { link: secondary + '&view=paste' })).resolves.toMatchObject({
      tableName: '共享发布台账', sourceUrl: secondary, fields: expect.arrayContaining([
        expect.objectContaining({ key: 'fldSpecialty', manual: { type: 3, options: [{ id: 'optElectrical', name: '电气' }] } }),
      ]),
    });
    await expect(gateway.getRecordSchema(secondary)).rejects.toThrow('尚未配置');
    expect(new FilePublicationGateway(fakeApp).presetOptions()).toEqual(added);
    expect(gateway.recordSources()).toEqual([{ label: '原台账', url: original }]);
    await expect(service.changePresets(admin, { action: 'update', revision: seed, currentUrl: original, label: '旧页面覆盖', url: original })).rejects.toThrow('已被更新');
    await service.changePresets(admin, { action: 'update', revision: revision(), currentUrl: original, label: '改名不改表', url: original });
    await expect(gateway.parse(original, [])).resolves.toMatchObject({ tableName: '改名不改表', fields: expect.arrayContaining([
      expect.objectContaining({ key: 'fldExtra' }),
    ]) });
    await service.changePresets(admin, { action: 'update', revision: revision(), currentUrl: secondary, label: '换成知识库台账', url: changed });
    expect(http.get).toHaveBeenCalledWith('https://open.feishu.cn/open-apis/wiki/v2/spaces/get_node', expect.anything());
    await expect(gateway.parse(secondary, [])).rejects.toThrow('尚未配置');
    await service.changePresets(admin, { action: 'delete', revision: revision(), currentUrl: changed });
    await service.changePresets(admin, { action: 'delete', revision: revision(), currentUrl: original });
    expect(new FilePublicationGateway(fakeApp).presetOptions().sources).toEqual([]);
    await expect(gateway.getRecordSchema(original)).resolves.toMatchObject({ sourceUrl: original });
    expect(http.post).not.toHaveBeenCalled();
    expect(http.put).not.toHaveBeenCalled();
    expect(http.delete).not.toHaveBeenCalled();
  });

  it('rejects invalid, duplicate and unusable links without making them available', async () => {
    const base = { action: 'add', label: '候选台账', revision: revision() };
    await expect(service.changePresets(admin, { ...base, url: original.replace('feishu.cn', 'feishu.cn.invalid') })).rejects.toThrow('飞书多维表链接');
    await expect(service.changePresets(admin, { ...base, url: original.replace('/base/', '/bitable/') + '&view=x' })).rejects.toThrow('已预存');
    expect(http.get).not.toHaveBeenCalled();
    http.get.mockResolvedValueOnce(ok({ items: columns.slice(0, 1), has_more: false }));
    await expect(service.changePresets(admin, { ...base, url: secondary })).rejects.toThrow('附件列');
    expect(revision()).toBe(base.revision);
  });

  it('serializes concurrent admins and keeps the table of a publishing batch intact', async () => {
    const seed = revision();
    const results = await Promise.allSettled([
      service.changePresets(admin, { revision: seed, action: 'add', label: '第一候选', url: secondary }),
      service.changePresets(admin, { revision: seed, action: 'add', label: '第二候选', url: changed }),
    ]);
    expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const f = join(root, 'fixture.pdf');
    await writeFile(f, 'test');
    const batch = await service.submit(admin, { requestId: randomUUID(), link: original, metadata: { fldExtra: '示例范围' }, groupIds: ['oc_demo'], notice: { nature: 'new', code: 'DOC-01' } },
      [{ id: randomUUID(), path: f, name: 'fixture.pdf', size: 4 }]);
    expect(batch.status).toBe('publishing');
    await expect(service.changePresets(admin, { revision: revision(), action: 'delete', currentUrl: original })).rejects.toThrow('正在处理');
    await expect(service.changePresets(admin, { revision: revision(), action: 'update', label: '只改名字', url: original, currentUrl: original })).resolves.toHaveProperty('presetRevision');
    expect((await store.read(batch.id))?.sourceUrl).toBe(original);
  });

  it('rejects a new upload if its parsed target is removed just before admission', async () => {
    const filePath = join(root, 'race.pdf');
    await writeFile(filePath, 'test');
    const parse = gateway.parse.bind(gateway);
    let resolved!: () => void;
    let next!: () => void;
    const parsed = new Promise<void>(r => { resolved = r; });
    const continueAdmission = new Promise<void>(r => { next = r; });
    jest.spyOn(gateway, 'parse').mockImplementationOnce(async (link, files) => {
      const preview = await parse(link, files);
      resolved();
      await continueAdmission;
      return preview;
    });
    const rejected = expect(service.submit(admin, { requestId: randomUUID(), link: original, metadata: { fldExtra: '示例范围' }, groupIds: ['oc_demo'], notice: { nature: 'new', code: 'DOC-02' } },
      [{ id: randomUUID(), path: filePath, name: 'race.pdf', size: 4 }])).rejects.toThrow('不再可选');
    await parsed;
    try {
      await service.changePresets(admin, { revision: revision(), action: 'delete', currentUrl: original });
    } finally {
      next();
    }
    await rejected;
    expect(await store.list()).toEqual([]);
  });

  it('keeps anonymous, scoped, impersonated, synthetic admin and cross-origin requests from writing presets', async () => {
    const f = { revision: revision(), action: 'add', label: '候选台账', url: secondary };
    const scoped = actor([rule('file_publication', ['read', 'create'])]);
    const impersonated = { ...admin, impersonation: { actorAccountId: 'fixture', actorName: '真实管理员', targetName: '代登录', expiresAt: Date.now() + 5000 } };
    const firstLogin = { ...admin, requiresPasswordChange: true };
    for (const principal of [guest, scoped, impersonated, firstLogin]) {
      await expect(service.changePresets(principal, f)).rejects.toThrow('只有平台管理员');
    }
    const access = {
      cookieName: 'test-session',
      isAccessControlEnabled: jest.fn().mockReturnValue(true),
      readSession: jest.fn().mockReturnValue({ principal: guest }),
    } as unknown as UnifiedAccessService;
    const controller = new FilePublicationController(service, access);
    const req = { accessPrincipal: admin, headers: { cookie: 'test-session=fixture', origin: 'https://console.example.test' },
      protocol: 'https', get: () => 'console.example.test' } as unknown as Request & { accessPrincipal: AccessPrincipal };
    expect(controller.getOptions(req)).not.toHaveProperty('presetRevision');
    expect(() => controller.changePresets(req, f)).toThrow('平台管理员');
    jest.mocked(access.readSession).mockReturnValue({ principal: admin, expiresAt: Date.now() + 5000 });
    jest.mocked(access.isAccessControlEnabled).mockReturnValueOnce(false);
    expect(() => controller.changePresets(req, f)).toThrow('平台管理员');
    expect(controller.getOptions(req)).toHaveProperty('presetRevision', revision());
    expect(() => controller.changePresets({ ...req, headers: { ...req.headers, origin: 'https://foreign.example.test' } }, f)).toThrow('本站');
    await expect(controller.changePresets(req, f)).resolves.toHaveProperty('presetRevision');
  });

  it('gives create-only accounts an application without granting publication history', async () => {
    const createOnly = actor([rule('file_publication', ['create'])]);
    expect(personalPermissionPagePaths(createOnly, [])).toContain('/file-publication');
    expect(service.getOptions(createOnly)).toMatchObject({ canPublish: true, canReadPublication: false });
    await expect(service.list(createOnly)).rejects.toThrow('无权');
    const recordsOnly = actor([rule('file_publication_table', ['read'])]);
    expect(service.getOptions(recordsOnly)).toMatchObject({ canManageRecords: true, sources: [], recordSources: [{ url: original, label: '原台账' }] });
    createOnly.effectiveAuthorization!.overrides.denyPages = ['/file-publication'];
    expect(personalPermissionPagePaths(createOnly, [])).not.toContain('/file-publication');
  });
});

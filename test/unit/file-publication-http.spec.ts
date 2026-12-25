import { BadGatewayException, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FilePublicationGateway } from '../../server/modules/file-publication/file-publication.gateway';
import { FilePublicationModule } from '../../server/modules/file-publication/file-publication.module';
import { FilePublicationService } from '../../server/modules/file-publication/file-publication.service';
import type { AccessPrincipal } from '../../shared/access-control.interface';

jest.mock('../../server/common/hotfix-runtime-activation', () => ({
  currentHotfixActivation: () => ({ isAcceptingNewWork: () => true }),
  runHotfixInitialization: async (_owner: unknown, fn: () => void) => fn(),
  cancelHotfixInitialization: async () => undefined,
}));

describe('file publication HTTP flow', () => {
  it('publishes each file independently and creates a different archive record per file', async () => {
    const stateRoot = await mkdtemp(join(tmpdir(), 'file-publication-http-'));
    const previousRoot = process.env.FILE_PUBLICATION_STATE_DIR;
    process.env.FILE_PUBLICATION_STATE_DIR = stateRoot;
    let app: INestApplication | undefined;

    try {
      const link = 'https://example.feishu.cn/base/PublicationBase?table=tblPublication';
      const groups = [{ id: 'oc_first', name: '一号群' }, { id: 'oc_second', name: '二号群' }];
      const fields = [
        { key: 'fldTitle', name: '资料名称', value: '巡检指引', required: true },
        { key: 'fldCode', name: '文件编号', value: 'GL-2026-038' },
      ];
      const preview = {
        tableName: '发布台账', sourceUrl: link, title: '巡检指引', code: 'GL-2026-038', fields,
        schemaVersion: 'a'.repeat(64), codeFieldKey: 'fldCode',
      };
      const manualGroup = { id: 'oc_custom', name: '测试定向群', kind: 'group' };
      const person = { id: 'ou_person', name: '测试收件人', kind: 'person' };
      const people = [{ openId: person.id, name: person.name, building: 'B楼', position: '值班员' }];
      const searchRecipientPeople = jest.fn(async () => people);
      const roster = [...people, ...Array.from({ length: 26 }, (_, index) => ({
        openId: `ou_engineer_${index}`, name: `工程师 ${index}`, building: 'A楼', position: '电气工程师',
      }))];
      const listRecipientPeople = jest.fn(async () => roster);
      const resolveManualRecipients = jest.fn(async () => [manualGroup, person, groups[0]]);
      const prepareBatch = jest.fn(async (input: Parameters<FilePublicationGateway['prepareBatch']>[0]) => ({
        ...preview, title: input.metadata.fldTitle, code: input.metadata.fldCode,
        fields: { 文件名称: input.metadata.fldTitle, 附件: input.files.map(file => ({ file_token: file.name })) },
      }));
      const commitBatch = jest.fn(async (_body: unknown, id: string) => 'rec_' + id);
      const deleteArchivedRecord = jest.fn(async (_target: unknown, _id: string) => {});
      const notifyRecipient = jest.fn(async (_batch: { id: string }, _group: { id: string; name: string }) => 'om_publication');
      const registerSupervisorPublication = jest.fn(async () => 'recSupervisorFixture');
      const module = await Test.createTestingModule({ imports: [FilePublicationModule] })
        .overrideProvider(FilePublicationGateway).useValue({
          tables: () => [{ link, label: preview.tableName }], groups: () => groups, parse: async () => preview,
          recordSources: () => [{ url: link, label: preview.tableName }],
          prepareBatch, commitBatch, deleteArchivedRecord, notifyRecipient, resolveManualRecipients, searchRecipientPeople,
          listRecipientPeople, registerSupervisorPublication,
        }).compile();
      app = module.createNestApplication();
      app.use((request: Request, _response: Response, next: NextFunction) => {
        const accountId = request.headers['x-test-actor'];
        if (accountId) Object.assign(request, {
          accessPrincipal: { accountId, role: accountId === 'reviewer' ? 'admin' : 'editor', specialties: [] },
        });
        next();
      });
      await app.listen(0, '127.0.0.1');
      const api = `${await app.getUrl()}/api/file-publication`;
      const service = app.get(FilePublicationService);
      jest.spyOn(service as unknown as { wake(): void }, 'wake').mockImplementation(() => undefined);
      const send = (path: string, actor?: string, body?: FormData | string) => fetch(api + path, {
        method: body === undefined ? 'GET' : 'POST', body,
        headers: {
          ...(actor ? { 'x-test-actor': actor } : {}),
          ...(typeof body === 'string' ? { 'Content-Type': 'application/json' } : {}),
        },
      });

      expect((await send('/options')).status).toBe(403);
      const search = `/recipient-people?q=${encodeURIComponent(' 测试 ')}`;
      expect((await send(search)).status).toBe(403);
      expect((await send('/recipient-people')).status).toBe(403);
      expect(listRecipientPeople).not.toHaveBeenCalled();
      const rosterResponse = await send('/recipient-people', 'publisher');
      expect(rosterResponse.headers.get('Cache-Control')).toBe('private, no-store');
      expect(await rosterResponse.json()).toEqual({ people: roster });
      expect((await send('/recipient-people?q=one&q=two', 'publisher')).status).toBe(400);
      expect(searchRecipientPeople).not.toHaveBeenCalled();
      const candidates = await send(search, 'publisher');
      expect(candidates.headers.get('Cache-Control')).toBe('private, no-store');
      expect(await candidates.json()).toEqual({ people });
      expect(searchRecipientPeople).toHaveBeenCalledWith('测试');
      const parsed = await send('/parse', 'publisher', JSON.stringify({ link, files: [{ name: '巡检.pdf', size: 8 }] }));
      expect(await parsed.json()).toMatchObject({ fields });
      const mb = 1024 * 1024;
      const parseSizes = (...sizes: number[]) => send('/parse', 'publisher', JSON.stringify({
        link, files: sizes.map((size, index) => ({ name: `test-${index}.pdf`, size })),
      }));
      expect((await parseSizes(50 * mb + 1)).status).toBe(400);
      const overBatch = await parseSizes(50 * mb, 50 * mb, 1);
      expect(overBatch.status).toBe(400);
      expect(await overBatch.json()).toMatchObject({ message: expect.stringContaining('100 MB') });

      const requestId = randomUUID();
      const otherId = randomUUID();
      const upload = (version = preview.schemaVersion, second = false) => {
        const data = new FormData();
        data.set('requestId', second ? otherId : requestId);
        data.set('link', link);
        data.set('metadata', JSON.stringify(second
          ? { fldTitle: '巡检记录表', fldCode: 'GL-2026-039' }
          : { fldTitle: '巡检指引（新版）', fldCode: 'GL-2026-038' }));
        data.set('groupIds', JSON.stringify(groups.map(group => group.id)));
        data.set('recipientInputs', JSON.stringify([people[0].openId, 'oc_custom', groups[0].id]));
        data.set('schemaVersion', version);
        data.set('notice', JSON.stringify(second ? { nature: 'new' } : { nature: 'update', version: 'V2.1' }));
        data.append('files', new Blob([second ? 'file two' : 'file one']), second ? '记录.xlsx' : '巡检.pdf');
        return data;
      };
      const grouped = upload();
      grouped.append('files', new Blob(['file two']), '记录.xlsx');
      const rejected = await send('/batches', 'publisher', grouped);
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({ code: 'PUBLICATION_FILE_DETAILS_REQUIRED' });
      const outdated = await send('/batches', 'publisher', upload('b'.repeat(64)));
      expect(outdated.status).toBe(400);
      expect(await outdated.json()).toMatchObject({ code: 'PUBLICATION_SCHEMA_CHANGED' });
      expect(resolveManualRecipients).not.toHaveBeenCalled();
      resolveManualRecipients.mockRejectedValueOnce(new BadGatewayException('暂时无法核对飞书通知群'));
      const unavailable = await send('/batches', 'publisher', upload());
      expect(unavailable.status).toBe(422);
      expect(await unavailable.json()).toMatchObject({ message: '暂时无法核对飞书通知群' });
      expect(commitBatch).not.toHaveBeenCalled();
      const submissions = await Promise.all([send('/batches', 'publisher', upload()), send('/batches', 'publisher', upload())]);
      expect(submissions.map(response => response.status)).toEqual([201, 201]);
      const [batch, repeated] = await Promise.all(submissions.map(response => response.json()));
      expect(repeated.id).toBe(batch.id);
      expect(batch.groups).toEqual([manualGroup, person, ...groups]);
      expect(batch.notice).toEqual({ nature: 'update', version: 'V2.1' });
      expect(batch.files.map(file => file.name)).toEqual(['巡检.pdf']);
      const secondResponse = await send('/batches', 'publisher', upload(preview.schemaVersion, true));
      expect(secondResponse.status).toBe(201);
      const second = await secondResponse.json();
      expect(second.id).not.toBe(batch.id);
      expect(second).toMatchObject({ title: '巡检记录表', code: 'GL-2026-039', notice: { nature: 'new' }, files: [{ name: '记录.xlsx' }] });
      expect(await (await send('/batches', 'other-editor')).json()).toEqual({ batches: [] });

      await service.processPending();
      expect(prepareBatch).toHaveBeenCalledTimes(2);
      expect(registerSupervisorPublication).toHaveBeenCalledTimes(2);
      expect(commitBatch).toHaveBeenCalledTimes(2);
      expect(notifyRecipient).toHaveBeenCalledTimes(batch.groups.length * 2);
      for (const entry of [batch, second]) {
        const commitIndex = commitBatch.mock.calls.findIndex(([, id]) => id === entry.id);
        expect(commitIndex).toBeGreaterThanOrEqual(0);
        expect(commitBatch.mock.calls[commitIndex][0]).toMatchObject({
          title: entry.title, code: entry.code, fields: { 附件: [{ file_token: entry.files[0].name }] },
        });
        const deliveries = notifyRecipient.mock.calls.flatMap(([card], index) => card.id === entry.id ? [index] : []);
        expect(deliveries).toHaveLength(entry.groups.length);
        for (const index of deliveries) {
          expect(notifyRecipient.mock.calls[index][0]).toMatchObject({ notice: entry.notice, sourceUrl: link, files: entry.files });
          expect(notifyRecipient.mock.invocationCallOrder[index]).toBeLessThan(commitBatch.mock.invocationCallOrder[commitIndex]);
        }
      }
      expect(await (await send('/batches', 'reviewer')).json()).toMatchObject({
        batches: expect.arrayContaining([expect.objectContaining({ id: batch.id, title: '巡检指引（新版）',
          status: 'published', canReview: false, groups: batch.groups })]),
      });
      const review = `/batches/${batch.id}/review`;
      const approve = JSON.stringify({ decision: 'approve' });
      expect((await send(review, 'other-editor', approve)).status).toBe(403);
      expect((await send(review, 'reviewer', approve)).status).toBe(409);

      await service.processPending();
      await service.processPending();
      expect(notifyRecipient.mock.calls.filter(([card]) => card.id === batch.id).map(call => call[1])).toEqual(batch.groups);
      expect(commitBatch).toHaveBeenCalledTimes(2);
      expect(await (await send('/batches', 'other-editor')).json()).toMatchObject({
        batches: expect.arrayContaining([expect.objectContaining({ id: batch.id, status: 'published', canDownload: true })]),
      });
      const download = await send(`/batches/${batch.id}/files/${batch.files[0].id}`, 'other-editor');
      expect(download.headers.get('Content-Disposition')).toContain('attachment;');
      expect(download.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(await download.text()).toBe('file one');

      const numbered = upload();
      numbered.set('requestId', randomUUID());
      numbered.delete('metadata');
      numbered.delete('notice');
      numbered.delete('files');
      const maximumFile = new Blob([new Uint8Array(50 * mb)]);
      numbered.append('files', maximumFile, '巡检.pdf');
      numbered.append('files', maximumFile, '更新记录.xlsx');
      numbered.set('documents', JSON.stringify([
        { metadata: { fldTitle: '首次发布', fldCode: 'FP-010' }, notice: { nature: 'new', version: 'V1.0' } },
        { metadata: { fldTitle: '更新记录', fldCode: 'FP-011' }, notice: { nature: 'update', version: 'V2.1' } },
      ]));
      const numberedResponse = await send('/batches', 'publisher', numbered);
      expect(numberedResponse.status).toBe(201);
      const numberedBatch = await numberedResponse.json();
      expect(numberedBatch).toMatchObject({ documents: [
        { title: '首次发布', notice: { version: 'V1.0' } }, { title: '更新记录', notice: { version: 'V2.1' } },
      ] });
      await service.processPending();
      expect(notifyRecipient.mock.calls.filter(([card]) => card.id === numberedBatch.id)).toHaveLength(numberedBatch.groups.length);
      expect(commitBatch.mock.calls.slice(2).map(([body]) => body)).toMatchObject([
        { fields: { 附件: [{ file_token: '巡检.pdf' }] } },
        { fields: { 附件: [{ file_token: '更新记录.xlsx' }] } },
      ]);
      const [firstFile, secondFile] = numberedBatch.files;
      expect([firstFile.size, secondFile.size]).toEqual([50 * mb, 50 * mb]);
      const route = `/batches/${numberedBatch.id}/delete`;
      const removal = JSON.stringify({ documentId: firstFile.id });
      expect((await send(route, 'publisher', removal)).status).toBe(403);
      expect((await send(route, 'reviewer', '{}')).status).toBe(404);
      expect(deleteArchivedRecord).not.toHaveBeenCalled();
      deleteArchivedRecord.mockRejectedValueOnce(new BadGatewayException('存档删除待核对'));
      expect((await send(route, 'reviewer', removal)).status).toBe(502);
      expect(await (await send(`/batches/${numberedBatch.id}`, 'reviewer')).json()).toMatchObject({
        batch: { files: [{ id: firstFile.id }, { id: secondFile.id }] },
      });
      const removed = await send(route, 'reviewer', removal);
      expect(await removed.json()).toEqual({ deleted: true });
      expect(deleteArchivedRecord).toHaveBeenLastCalledWith(expect.objectContaining({ sourceUrl: link }), 'rec_' + firstFile.id);
      expect(await (await send(route, 'reviewer', removal)).json()).toEqual({ deleted: true });
      expect(deleteArchivedRecord).toHaveBeenCalledTimes(2);
      expect((await send(`/batches/${numberedBatch.id}/files/${firstFile.id}`, 'publisher')).status).toBe(404);
      expect(await (await send(`/batches/${numberedBatch.id}`, 'reviewer')).json()).toMatchObject({
        batch: { files: [{ id: secondFile.id }], documents: [{ fileId: secondFile.id }] },
      });
      const history = await (await send('/batches', 'reviewer')).json();
      expect(history.batches.filter((row: { id: string }) => row.id === numberedBatch.id))
        .toEqual([expect.objectContaining({ documentId: secondFile.id, canDelete: true })]);
      expect(await (await send(route, 'reviewer', JSON.stringify({ documentId: secondFile.id }))).json()).toEqual({ deleted: true });
      expect((await send(`/batches/${numberedBatch.id}`, 'reviewer')).status).toBe(404);
      expect(await (await send(`/submissions/${numbered.get('requestId')}`, 'publisher')).json()).toEqual({ batch: null });
      expect(await (await send(`/batches/${batch.id}/delete`, 'reviewer', '{}')).json()).toEqual({ deleted: true });
      expect((await send(`/batches/${batch.id}`, 'reviewer')).status).toBe(404);
    } finally {
      await app?.close();
      if (previousRoot === undefined) delete process.env.FILE_PUBLICATION_STATE_DIR;
      else process.env.FILE_PUBLICATION_STATE_DIR = previousRoot;
      await rm(stateRoot, { recursive: true, force: true });
    }
  }, 15_000);

  it('archives one multipart batch without approval or notification and keeps retries pinned to that mode', async () => {
    const stateRoot = await mkdtemp(join(tmpdir(), 'file-publication-archive-http-'));
    const previousRoot = process.env.FILE_PUBLICATION_STATE_DIR;
    process.env.FILE_PUBLICATION_STATE_DIR = stateRoot;
    let app: INestApplication | undefined;

    try {
      const link = 'https://example.feishu.cn/base/ArchiveFixture?table=tblArchiveFixture';
      const preview = {
        tableName: '演练台账', sourceUrl: link, title: '仅归档演练', code: 'ARC-TEST-01',
        fields: [{ key: 'fldTitle', name: '资料名称', value: '仅归档演练', maxLength: 200 }],
        schemaVersion: 'a'.repeat(64),
      };
      const prepareBatch = jest.fn(async () => ({ ...preview, fields: { 资料名称: '仅归档演练' } }));
      const commitBatch = jest.fn(async () => 'recArchiveFixture');
      const notifyRecipient = jest.fn(async () => 'om_should_not_be_used');
      const resolveManualRecipients = jest.fn(async () => []);
      const module = await Test.createTestingModule({ imports: [FilePublicationModule] })
        .overrideProvider(FilePublicationGateway).useValue({
          tables: () => [{ link, label: preview.tableName }], groups: () => [{ id: 'oc_forbidden_on_archive', name: '仅用于门禁演练' }],
          recordSources: () => [{ url: link, label: preview.tableName }],
          parse: async () => preview, prepareBatch, commitBatch, notifyRecipient, resolveManualRecipients,
        }).compile();
      const tablePermission = {
        id: 'archive-table-create', module: 'file_publication_table', effect: 'allow', actions: ['read', 'create'],
        buildings: null, specialties: null,
      } as const;
      const actors: Record<string, AccessPrincipal> = {
        uploader: { accountId: 'uploader', role: 'editor', purchaseBuilding: null,
          personalRules: [{ ...tablePermission, actions: [...tablePermission.actions] }] },
        'publisher-only': { accountId: 'publisher-only', role: 'editor', purchaseBuilding: null },
        'table-only': { accountId: 'table-only', role: 'inventory_admin', purchaseBuilding: null,
          personalRules: [{ ...tablePermission, actions: [...tablePermission.actions] }] },
        approver: { accountId: 'approver', role: 'admin', purchaseBuilding: null },
      };
      app = module.createNestApplication();
      app.use((request: Request, _response: Response, next: NextFunction) => {
        Object.assign(request, { accessPrincipal: actors[String(request.headers['x-test-actor'])] });
        next();
      });
      await app.listen(0, '127.0.0.1');
      const api = `${await app.getUrl()}/api/file-publication`;
      const service = app.get(FilePublicationService);
      jest.spyOn(service as unknown as { wake(): void }, 'wake').mockImplementation(() => undefined);
      const send = (path: string, actor = 'uploader', body?: FormData | string) => fetch(api + path, {
        method: body === undefined ? 'GET' : 'POST', body,
        headers: { 'x-test-actor': actor, ...(typeof body === 'string' ? { 'Content-Type': 'application/json' } : {}) },
      });

      expect(await (await send('/options')).json()).toMatchObject({ canPublish: true, canArchive: true, canReview: false });
      expect(await (await send('/options', 'publisher-only')).json()).toMatchObject({ canPublish: true, canArchive: false });
      expect(await (await send('/options', 'table-only')).json()).toMatchObject({ canPublish: false, canArchive: false });

      const requestId = randomUUID();
      const upload = (mode = 'archive', groupIds: string[] = [], recipientInputs?: string[]) => {
        const data = new FormData();
        data.set('requestId', requestId);
        data.set('link', link);
        data.set('mode', mode);
        data.set('metadata', JSON.stringify({ fldTitle: '仅归档演练' }));
        data.set('groupIds', JSON.stringify(groupIds));
        data.set('schemaVersion', preview.schemaVersion);
        if (recipientInputs) data.set('recipientInputs', JSON.stringify(recipientInputs));
        data.append('files', new Blob(['first']), '演练文档.pdf');
        return data;
      };

      expect((await send('/batches', 'publisher-only', upload())).status).toBe(403);
      expect((await send('/batches', 'table-only', upload())).status).toBe(403);
      const withGroup = await send('/batches', 'uploader', upload('archive', ['oc_forbidden_on_archive']));
      const withRecipient = await send('/batches', 'uploader', upload('archive', [], ['ou_forbidden_on_archive']));
      for (const invalid of [withGroup, withRecipient]) {
        expect(invalid.status).toBe(400);
        expect(await invalid.json()).toMatchObject({ message: expect.stringContaining('通知') });
      }
      await service.processPending();
      expect(commitBatch).not.toHaveBeenCalled();

      const grouped = upload();
      grouped.append('files', new Blob(['second']), '演练表格.xlsx');
      const rejected = await send('/batches', 'uploader', grouped);
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({ code: 'PUBLICATION_FILE_DETAILS_REQUIRED' });

      const response = await send('/batches', 'uploader', upload());
      expect(response.status).toBe(201);
      const batch = await response.json();
      expect(batch).toMatchObject({ mode: 'archive', status: 'syncing', groups: [], canReview: false });
      expect(batch.files.map((file: { name: string }) => file.name)).toEqual(['演练文档.pdf']);

      await service.processPending();
      const archived = { id: batch.id, mode: 'archive', status: 'archived', groups: [], canReview: false };
      expect(await (await send(`/batches/${batch.id}`)).json()).toMatchObject({ batch: archived });
      expect(await (await send(`/submissions/${requestId}`)).json()).toMatchObject({ batch: archived });
      expect(await (await send('/batches', 'uploader', upload())).json()).toMatchObject(archived);
      expect((await send('/batches', 'uploader', upload('publish'))).status).toBe(409);
      expect((await send(`/batches/${batch.id}/review`, 'approver', JSON.stringify({ decision: 'approve' }))).status).toBe(409);
      expect((await send(`/batches/${batch.id}`, 'publisher-only')).status).toBe(404);
      expect(await (await send(`/batches/${batch.id}`, 'approver')).json()).toMatchObject({ batch: archived });
      await service.processPending();
      expect(prepareBatch).toHaveBeenCalledTimes(1);
      expect(commitBatch).toHaveBeenCalledTimes(1);
      expect(resolveManualRecipients).not.toHaveBeenCalled();
      expect(notifyRecipient).not.toHaveBeenCalled();
    } finally {
      await app?.close();
      if (previousRoot === undefined) delete process.env.FILE_PUBLICATION_STATE_DIR;
      else process.env.FILE_PUBLICATION_STATE_DIR = previousRoot;
      await rm(stateRoot, { recursive: true, force: true });
    }
  });
});

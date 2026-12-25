import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import type { AccessPrincipal } from '../../shared/access-control.interface';
import { FilePublicationDeliveryRejected, type FilePublicationGateway, type PreparedFilePublication } from '../../server/modules/file-publication/file-publication.gateway';
import { FilePublicationService } from '../../server/modules/file-publication/file-publication.service';
import { FilePublicationStore, type PublicationArchiveRow, type PublicationBatch } from '../../server/modules/file-publication/file-publication.store';

const groups = [{ id: 'oc_a', name: '一号群' }, { id: 'oc_b', name: '二号群' }];
const url = 'https://example.feishu.cn/base/FilePublication?table=tblPublication';
const publisher: AccessPrincipal = { role: 'editor', accountId: 'publisher', purchaseBuilding: null, displayName: '发布人' };
const viewer: AccessPrincipal = { ...publisher, accountId: 'viewer' };
const manager: AccessPrincipal = { ...publisher, role: 'admin', accountId: 'reviewer', displayName: '审核人' };

function prepareGateway(batchField?: string) {
  const rows = new Map<string, string>();
  const records = {
    tableName: '文件台账', sourceUrl: url, title: '巡检规程', code: 'GL-2026-038', appToken: 'FilePublication',
    tableId: 'tblPublication', batchField, fields: { 文件附件: [{ file_token: 'file_a' }, { file_token: 'file_b' }] },
  };
  const createRecord = async (_body: PreparedFilePublication, id: string) => {
    if (!rows.has(id)) rows.set(id, 'rec_' + id);
    return rows.get(id)!;
  };
  const gateway = {
    tables: () => [{ link: url }],
    groups: () => groups,
    parse: jest.fn().mockResolvedValue({
      ...records, fields: [{ key: 'fldTitle', name: '资料名称', value: '巡检规程' }],
    }),
    prepareBatch: jest.fn().mockResolvedValue(records),
    commitBatch: jest.fn(createRecord),
    findCommittedBatch: jest.fn(async (_body: PreparedFilePublication, id: string) => rows.get(id) ?? null),
    notifyRecipient: jest.fn(async (_batch, group, _receipt?: boolean) => 'om_' + group.id),
    resolvePublisherOpenId: jest.fn().mockResolvedValue('ou_publisher'),
    registerSupervisorPublication: jest.fn(async (_batch: PublicationBatch, _row: PublicationArchiveRow, id: string) => 'recSupervisor' + id),
  };
  return { gateway, records, rows, createRecord };
}

describe('file publication durable workflow', () => {
  let testDirectory: string;
  let previousStateDirectory: string | undefined;

  beforeEach(async () => {
    testDirectory = await mkdtemp(join(tmpdir(), 'nantong-publication-test-'));
    previousStateDirectory = process.env.FILE_PUBLICATION_STATE_DIR;
    process.env.FILE_PUBLICATION_STATE_DIR = join(testDirectory, 'state');
  });

  afterEach(async () => {
    if (previousStateDirectory === undefined) delete process.env.FILE_PUBLICATION_STATE_DIR;
    else process.env.FILE_PUBLICATION_STATE_DIR = previousStateDirectory;
    if (dirname(resolve(testDirectory)) === resolve(tmpdir())) await rm(testDirectory, { force: true, recursive: true });
  });

  const input = (groupIds = groups.map(group => group.id)) => ({
    requestId: randomUUID(), link: url, metadata: {}, groupIds, notice: { nature: 'new' },
  });

  async function upload(name: string, text: string) {
    const id = randomUUID();
    const path = join(testDirectory, id);
    await writeFile(path, text);
    return { id, path, name, size: Buffer.byteLength(text) };
  }

  const service = (gateway: ReturnType<typeof prepareGateway>['gateway']) =>
    new FilePublicationService(new FilePublicationStore(), gateway as unknown as FilePublicationGateway);

  it('rechecks manual releases, deduplicates submissions, and registers each successfully published file', async () => {
    const { gateway } = prepareGateway();
    const files = [{ name: '巡检手册.pdf', size: 9 }, { name: '操作说明.docx', size: 10 }];
    const verifyArchivedFiles = jest.fn().mockResolvedValue({ files, revision: 'first' });
    const people = Array.from({ length: 24 }, (_, index) => ({ id: `ou_person_${index}`, name: `人员 ${index}`, kind: 'person' }));
    const resolveManualRecipients = jest.fn().mockResolvedValue([groups[0], ...people]);
    const deleteArchivedRecord = jest.fn();
    const manualGateway = { ...gateway, verifyArchivedFiles, resolveManualRecipients, deleteArchivedRecord };
    const app = service(manualGateway);
    const draft = {
      link: url, message: '请使用新版本', documents: files.map((file, index) => ({
        record: `${url}&record=recManual${index}`, fileName: file.name, title: `文件 ${index + 1}`,
        notice: { nature: index ? 'new' : 'update', code: `DOC-${index}`, version: 'V2.0' },
      })),
    };
    await expect(app.verifyManualPublication(publisher, draft)).rejects.toThrow('多维表记录读取权限');
    expect(verifyArchivedFiles).not.toHaveBeenCalled();
    const { verification } = await app.verifyManualPublication(manager, draft);
    const request = { ...draft, requestId: randomUUID(), verification, recipientInputs: ['oc_a', ...people.map(person => person.id)] };
    await expect(app.submitManualPublication(manager, { ...request, verification: undefined })).rejects.toThrow('请先校验');
    verifyArchivedFiles.mockResolvedValueOnce({ files, revision: 'replaced' });
    await expect(app.submitManualPublication(manager, request)).rejects.toThrow('已变化');
    expect(await app.submission(manager, request.requestId)).toEqual({ batch: null });
    expect(gateway.notifyRecipient).not.toHaveBeenCalled();

    const [first, second] = await Promise.all([
      app.submitManualPublication(manager, request), app.submitManualPublication(manager, request),
    ]);
    expect(first.id).toBe(second.id);
    expect(first).toMatchObject({ mode: 'manual', status: 'publishing', canDownload: false, canDelete: false });
    gateway.notifyRecipient.mockRejectedValueOnce(new FilePublicationDeliveryRejected('已确认发送失败'));
    await app.processPending();
    const failed = await app.detail(manager, first.id);
    expect(failed.batch.status).toBe('failed');
    expect(failed.batch.deliveries.slice(0, 2)).toMatchObject([
      { recipientId: 'oc_a', status: 'failed', canRetry: true }, { recipientId: people[0].id, status: 'sent' },
    ]);
    expect(gateway.registerSupervisorPublication).not.toHaveBeenCalled();
    await app.retryDeliveries(manager, first.id, { requestId: randomUUID(), recipientIds: ['oc_a'] });
    await app.processPending();
    const { batch } = await app.detail(manager, first.id);
    expect(batch).toMatchObject({ status: 'published', manualMessage: draft.message, supervisorRegistrationStatus: 'registered', documents: [
      { title: '文件 1', archived: true, archiveUrl: `${url}&record=recManual0` },
      { title: '文件 2', archived: true, archiveUrl: `${url}&record=recManual1` },
    ] });
    await expect(app.deleteHistoryEntry(manager, first.id, batch.documents?.[0].fileId)).rejects.toThrow('当前记录');
    await expect(app.download(manager, first.id, batch.files[0].id)).rejects.toThrow('附件不存在');
    expect(gateway.notifyRecipient.mock.calls.map(([, group]) => group.id)).toEqual(['oc_a', ...people.map(person => person.id), 'oc_a']);
    expect(gateway.registerSupervisorPublication.mock.calls.map(([, document]) => document.recordId)).toEqual(['recManual0', 'recManual1']);
    expect(gateway.prepareBatch).not.toHaveBeenCalled();
    expect(gateway.commitBatch).not.toHaveBeenCalled();
    expect(deleteArchivedRecord).not.toHaveBeenCalled();
  });

  it('validates the notice fields before admitting a new release', async () => {
    const { gateway } = prepareGateway();
    const app = service(gateway);
    const files = [await upload('工作指引.pdf', 'file')];
    const request = input();
    await expect(app.submit(publisher, { ...request, notice: undefined }, files)).rejects.toThrow('发布文件性质');
    await expect(app.submit(publisher, { ...request, notice: { nature: 'update', version: ' ' } }, files))
      .rejects.toThrow('更新的版本号');
    gateway.parse.mockResolvedValueOnce({ sourceUrl: url, title: '工作指引', code: '', fields: [] });
    await expect(app.submit(publisher, request, files)).rejects.toThrow('文件编号');
    expect(await app.submission(publisher, request.requestId)).toEqual({ batch: null });
    expect(gateway.notifyRecipient).not.toHaveBeenCalled();
  });

  it('delivers first, reuses the prepared row after receipt loss, then notifies the publisher once', async () => {
    const { gateway, rows, createRecord } = prepareGateway();
    gateway.commitBatch.mockImplementationOnce(async (body, id) => {
      await createRecord(body, id);
      throw new Error('Lost Bitable receipt');
    });
    gateway.notifyRecipient
      .mockResolvedValueOnce('om_a')
      .mockRejectedValueOnce(new Error('Lost group B receipt'));
    const files = [await upload('巡视说明.pdf', 'first')];
    const request = input();
    const boundPublisher = { ...publisher, accountId: 'feishu-' + 'a'.repeat(64) };
    const original = service(gateway);
    const batch = await original.submit(boundPublisher, request, files);
    await expect(original.submit(boundPublisher, { ...request, groupIds: [] }, files)).rejects.toThrow('该申请已受理');
    await expect(original.review(manager, batch.id, { decision: 'approve' })).rejects.toThrow('无需审核');
    expect(await original.list(viewer)).toEqual({ batches: [] });
    const now = Date.now();
    await original.processPending(now);
    expect(rows.size).toBe(0);
    expect(gateway.notifyRecipient.mock.calls.map(([, group]) => group.id)).toEqual(['oc_a', 'oc_b']);
    const restarted = service(gateway);
    await restarted.processPending(now + 30_000);
    expect(rows.size).toBe(1);
    expect(gateway.resolvePublisherOpenId).not.toHaveBeenCalled();
    await restarted.processPending(now + 60_000);
    expect(gateway.prepareBatch).toHaveBeenCalledTimes(1);
    expect(gateway.commitBatch.mock.calls).toHaveLength(2);
    expect(gateway.commitBatch.mock.calls[0]).toEqual(gateway.commitBatch.mock.calls[1]);
    expect(rows.size).toBe(1);
    await restarted.processPending(now + 90_000);
    expect(gateway.notifyRecipient.mock.calls.map(([, group]) => group.id)).toEqual(['oc_a', 'oc_b', 'oc_b', 'ou_publisher']);
    expect(gateway.notifyRecipient.mock.calls[3][2]).toBe(true);
    expect(await restarted.detail(boundPublisher, batch.id)).toMatchObject({ batch: { receiptStatus: 'sent' } });
    expect(gateway.notifyRecipient.mock.calls[0][0]).toMatchObject({ id: batch.id, files: batch.files });
    expect(await restarted.list(viewer)).toMatchObject({ batches: [{ id: batch.id, status: 'published' }] });
    const download = await restarted.download(viewer, batch.id, batch.files[0].id);
    const parts: Buffer[] = [];
    for await (const part of download.stream) parts.push(part);
    expect(Buffer.concat(parts).toString()).toBe('first');
  });

  it('isolates original submission lookups and filters the whole history before paging', async () => {
    const { gateway } = prepareGateway();
    const app = service(gateway);
    const files = [await upload('部署手册.pdf', 'test')];
    const request = input();
    expect(await app.submission(publisher, request.requestId)).toEqual({ batch: null });
    const first = await app.submit(publisher, request, files);
    expect(await app.submission(publisher, request.requestId)).toMatchObject({ batch: { id: first.id } });
    expect(await app.submission(viewer, request.requestId)).toEqual({ batch: null });
    await expect(app.detail(viewer, first.id)).rejects.toThrow('记录不存在');
    await app.submit(publisher, input(), [await upload('巡检附件.pdf', 'second')]);
    const page = await app.list(publisher, { page: '1', pageSize: '1', q: '部署手册' });
    expect(page).toMatchObject({ total: 1, page: 1, pageSize: 1, batches: [{ id: first.id }] });
    expect(await app.list(viewer, { page: '1' })).toMatchObject({ total: 0, batches: [] });
    await expect(app.list(publisher, { from: '2026-02-30' })).rejects.toThrow('日期无效');
    await expect(app.list(publisher, { status: 'published', pageSize: '101' })).rejects.toThrow('分页参数');
  });

  it('notifies once with the ordered files, archives separate rows, and sends one receipt after recovery', async () => {
    const { gateway, rows, createRecord, records } = prepareGateway('发布批次ID');
    gateway.parse.mockResolvedValue({ ...records, fields: [
      { key: 'fldTitle', name: '资料名称', value: '巡检规程' },
      { key: 'fldScope', name: '适用范围', value: '', manual: { type: 1 } },
    ] });
    const boundPublisher = { ...publisher, accountId: 'feishu-' + 'b'.repeat(64) };
    const files = [await upload('开机规程.pdf', 'first'), await upload('巡检表.xlsx', 'second')];
    const documents = [
      { metadata: { fldTitle: '开机规程', fldScope: '机房一' }, notice: { nature: 'new', code: 'OPS-010', version: 'V1.0' } },
      { metadata: { fldTitle: '巡检表' }, notice: { nature: 'update', code: 'OPS-011', version: 'V2.1' } },
    ];
    const request = { ...input(['oc_a']), notice: undefined, documents };
    const app = service(gateway);
    await expect(app.submit(boundPublisher, { ...request, documents: [{ ...documents[0], notice: { nature: 'new' } }, documents[1]] }, files))
      .rejects.toThrow('第 1 个文件：请填写发布版本号');
    await expect(app.submit(boundPublisher, { ...request, documents: [documents[0], { ...documents[1], metadata: { fldTitle: '巡检表', fldScope: 123 } }] }, files))
      .rejects.toThrow('第 2 个文件：请检查台账字段「适用范围」的填写格式');
    gateway.prepareBatch.mockImplementation(async input => ({ ...records, title: input.metadata.fldTitle, code: input.notice.code }));
    gateway.commitBatch.mockImplementationOnce(createRecord).mockImplementationOnce(async (body, id) => {
      await createRecord(body, id);
      throw new Error('Archive response lost');
    });
    const batch = await app.submit(boundPublisher, request, files);
    expect((await app.submit(boundPublisher, request, files)).id).toBe(batch.id);
    const now = Date.now();
    await app.processPending(now);
    expect(gateway.notifyRecipient.mock.calls).toHaveLength(1);
    expect(gateway.registerSupervisorPublication).not.toHaveBeenCalled();
    expect(gateway.notifyRecipient.mock.calls[0][0]).toMatchObject({ documents });
    expect(gateway.prepareBatch.mock.calls.map(([entry]) => entry.files.map(file => file.name)))
      .toEqual([['开机规程.pdf'], ['巡检表.xlsx']]);
    expect(gateway.prepareBatch.mock.calls.map(([entry]) => entry.metadata.fldScope)).toEqual(['机房一', undefined]);
    expect(new Set(gateway.commitBatch.mock.calls.map(([, id]) => id)).size).toBe(2);
    expect(rows.size).toBe(2);
    const restarted = service(gateway);
    await restarted.processPending(now + 60_000);
    expect(gateway.commitBatch).toHaveBeenCalledTimes(2);
    expect(gateway.notifyRecipient.mock.calls.map(([, group, receipt]) => [group.id, !!receipt]))
      .toEqual([['oc_a', false], ['ou_publisher', true]]);
    expect(gateway.registerSupervisorPublication.mock.calls.map(([, document]) => document.notice?.code)).toEqual(['OPS-010', 'OPS-011']);
    expect(new Set(gateway.registerSupervisorPublication.mock.calls.map(([, , id]) => id)).size).toBe(2);
    const history = await restarted.list(boundPublisher, { pageSize: '20' });
    expect(history).toMatchObject({ total: 2, batches: [
      { title: '开机规程', files: [{ name: '开机规程.pdf' }], notice: { version: 'V1.0' } },
      { title: '巡检表', files: [{ name: '巡检表.xlsx' }], notice: { version: 'V2.1' } },
    ] });
  });

  it('accepts and retries a list of more than 20 people, then retries supervisor registration independently after a restart', async () => {
    const { gateway } = prepareGateway();
    const people = Array.from({ length: 27 }, (_, index) => ({
      id: `ou_person_${index}`, name: `人员 ${index}`, kind: 'person',
    }));
    const recipientInputs = people.map(person => person.id);
    const configured = { ...gateway, resolveManualRecipients: jest.fn().mockResolvedValue(people) };
    const app = service(configured);
    gateway.notifyRecipient.mockRejectedValue(new FilePublicationDeliveryRejected('已确认发送失败'));
    const batch = await app.submit(publisher, { ...input([]), recipientInputs }, [await upload('SOP-001.pdf', 'test')]);
    expect(batch.groups).toHaveLength(27);
    const now = Date.now();
    await app.processPending(now);
    expect(gateway.notifyRecipient).toHaveBeenCalledTimes(27);
    expect(gateway.registerSupervisorPublication).not.toHaveBeenCalled();
    gateway.notifyRecipient.mockImplementation(async (_batch, group) => 'om_' + group.id);
    gateway.registerSupervisorPublication.mockRejectedValueOnce(new Error('Feishu response lost'));
    await app.retryDeliveries(publisher, batch.id, { requestId: randomUUID(), recipientIds: recipientInputs });
    await app.processPending(now + 1000);
    expect(await app.detail(publisher, batch.id)).toMatchObject({
      batch: { status: 'published', supervisorRegistrationStatus: 'retrying' },
    });
    const restarted = service(configured);
    await restarted.processPending(now + 60_000);
    expect(await restarted.detail(publisher, batch.id)).toMatchObject({
      batch: { status: 'published', supervisorRegistrationStatus: 'registered' },
    });
    expect(gateway.registerSupervisorPublication.mock.calls.map(([, , id]) => id))
      .toEqual([expect.any(String), gateway.registerSupervisorPublication.mock.calls[0][2]]);
    expect(gateway.notifyRecipient).toHaveBeenCalledTimes(54);
    expect(gateway.commitBatch).toHaveBeenCalledTimes(1);
  });

  it('does not register a file that was only saved to the selected archive', async () => {
    const { gateway } = prepareGateway();
    const app = service(gateway);
    const batch = await app.submit(manager, { ...input([]), mode: 'archive' }, [await upload('仅存档.pdf', 'test')]);
    await app.processPending();
    expect(await app.detail(manager, batch.id)).toMatchObject({ batch: { status: 'archived' } });
    expect(gateway.notifyRecipient).not.toHaveBeenCalled();
    expect(gateway.registerSupervisorPublication).not.toHaveBeenCalled();
  });

  it('retries only explicit failures and never turns an earlier lost receipt into a retryable failure', async () => {
    const { gateway } = prepareGateway();
    gateway.notifyRecipient.mockRejectedValueOnce(new FilePublicationDeliveryRejected('机器人未加入目标群'))
      .mockRejectedValueOnce(new Error('lost receipt'));
    const initial = service(gateway);
    const batch = await initial.submit(publisher, input(), [await upload('规程.pdf', 'test')]);
    const now = Date.now();
    await initial.processPending(now);
    expect(await initial.detail(manager, batch.id)).toMatchObject({ batch: { deliveries: [
      { recipientId: 'oc_a', status: 'failed', canRetry: true }, { recipientId: 'oc_b', status: 'sending', canRetry: false },
    ] } });
    const requestId = randomUUID();
    await expect(initial.retryDeliveries(viewer, batch.id, { requestId, recipientIds: ['oc_a'] })).rejects.toThrow('无权');
    await expect(initial.retryDeliveries(manager, batch.id, { requestId, recipientIds: ['oc_b'] })).rejects.toThrow('只有已确认发送失败');
    const restarted = service(gateway);
    const late = now + 56 * 60_000;
    await restarted.processPending(late);
    expect(await restarted.detail(manager, batch.id)).toMatchObject({ batch: { deliveries: [
      { recipientId: 'oc_a', status: 'failed', canRetry: true }, { recipientId: 'oc_b', status: 'uncertain', canRetry: false },
    ] } });
    await restarted.retryDeliveries(publisher, batch.id, { requestId, recipientIds: ['oc_a'] });
    await restarted.retryDeliveries(publisher, batch.id, { requestId, recipientIds: ['oc_a'] });
    await restarted.processPending(late + 1_000);
    expect(gateway.notifyRecipient.mock.calls.map(([, group]) => group.id)).toEqual(['oc_a', 'oc_b', 'oc_a']);
    expect(await restarted.detail(manager, batch.id)).toMatchObject({ batch: {
      status: 'failed', deliveries: [
        { recipientId: 'oc_a', status: 'sent', canRetry: false }, { recipientId: 'oc_b', status: 'uncertain', canRetry: false },
      ],
    } });
    expect(gateway.commitBatch).not.toHaveBeenCalled();
    await expect(restarted.retryDeliveries(manager, batch.id, { requestId: randomUUID(), recipientIds: ['oc_a'] }))
      .rejects.toThrow('只有已确认发送失败');
  });

  it('checks for an existing cloud row before replay, even after a long restart', async () => {
    const { gateway, rows, createRecord } = prepareGateway('发布批次ID');
    gateway.commitBatch.mockImplementationOnce(async (body, id) => {
      await createRecord(body, id);
      throw new Error('Lost Bitable receipt');
    });
    const first = service(gateway);
    const batch = await first.submit(publisher, input(['oc_a']), [await upload('规程.docx', 'content')]);
    const now = Date.now();
    await first.processPending(now);
    const restarted = service(gateway);
    await restarted.processPending(now + 86_400_000);
    expect(gateway.commitBatch).toHaveBeenCalledTimes(1);
    expect(gateway.findCommittedBatch).toHaveBeenCalledTimes(1);
    expect(rows.size).toBe(1);
    expect(await restarted.detail(manager, batch.id)).toMatchObject({ batch: { status: 'published' } });
    await restarted.processPending(now + 86_410_000);
    expect(gateway.notifyRecipient).toHaveBeenCalledTimes(1);
  });

  it('holds a cloud write with no receipt after automatic retry expires', async () => {
    const { gateway } = prepareGateway();
    gateway.commitBatch.mockRejectedValueOnce(new Error('Unknown Bitable result'));
    const first = service(gateway);
    const batch = await first.submit(publisher, input(), [await upload('手册.pdf', 'content')]);
    const now = Date.now();
    await first.processPending(now);
    const restarted = service(gateway);
    await restarted.processPending(now + 6 * 60_000);
    expect(gateway.commitBatch).toHaveBeenCalledTimes(1);
    expect(await restarted.list(publisher)).toMatchObject({
      batches: [{ id: batch.id, status: 'failed', error: '多维表写入结果待核对，请联系管理员检查原批次' }],
    });
    expect(gateway.notifyRecipient).toHaveBeenCalledTimes(groups.length);
  });

  it('does not resend an uncertain message beyond Feishu deduplication and records the warning', async () => {
    const { gateway } = prepareGateway();
    const original = service(gateway);
    const batch = await original.submit(publisher, input(['oc_a']), [await upload('巡视.pdf', 'audit')]);
    const now = Date.now();
    gateway.notifyRecipient.mockRejectedValueOnce(new Error('Lost message receipt'));
    await original.processPending(now + 10_000);
    const restarted = service(gateway);
    await restarted.processPending(now + 61 * 60_000);
    expect(gateway.notifyRecipient).toHaveBeenCalledTimes(1);
    expect(await restarted.list(viewer)).toMatchObject({
      batches: [{ id: batch.id, status: 'failed', error: '有通知未送达或结果待核对，存档将在送达后继续' }],
    });
  });

  it('keeps rejected records and unpublished files private and sends no group messages', async () => {
    const { gateway } = prepareGateway();
    const publication = service(gateway);
    const batch = await publication.submit(publisher, input(), [await upload('草拟.doc', 'draft')]);
    const store = new FilePublicationStore();
    const historical = (await store.read(batch.id))!;
    await store.save({ ...historical, mode: undefined, status: 'syncing' });
    await publication.processPending();
    expect(await publication.review(manager, batch.id, { decision: 'reject', reason: '请补齐文件' }))
      .toMatchObject({ status: 'rejected', reason: '请补齐文件' });
    await publication.processPending();
    expect(await publication.list(viewer)).toEqual({ batches: [] });
    await expect(publication.download(viewer, batch.id, batch.files[0].id)).rejects.toThrow('无权下载');
    expect(gateway.notifyRecipient).not.toHaveBeenCalled();
  });
});

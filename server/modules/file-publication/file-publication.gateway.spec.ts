import type { HttpService } from '@nestjs/axios';
import { ForbiddenException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { PassThrough } from 'node:stream';
import { buildFilePublicationCard, FilePublicationDeliveryRejected, FilePublicationGateway } from './file-publication.gateway';
import { fetchBitableRecords, resolveBitableAppToken } from '../../common/feishu/bitable-direct-read';
import { readCachedActivePersonnel } from '../bitable-sync/active-personnel-directory';
import { readEmployeeOnboardingConfig } from '../bitable-sync/employee-onboarding.config';

jest.mock('../../common/feishu/bitable-direct-read', () => ({
  ...jest.requireActual('../../common/feishu/bitable-direct-read'),
  fetchBitableRecords: jest.fn(),
  getTenantAccessToken: jest.fn().mockResolvedValue('test-tenant-token'),
  resolveBitableAppToken: jest.fn(),
}));
jest.mock('../bitable-sync/active-personnel-directory', () => ({
  ...jest.requireActual('../bitable-sync/active-personnel-directory'),
  readCachedActivePersonnel: jest.fn(),
}));

const LINK = 'https://enterprise.feishu.cn/base/appFileFixture?table=tblFileFixture';
const WIKI = 'https://enterprise.feishu.cn/wiki/wikiFileFixture?table=tblFileFixture';
const UUID = '4382ea12-599b-442a-9ba3-4240d4e21889';
const API = 'https://open.feishu.cn/open-apis';
const FIELD_URL = `${API}/bitable/v1/apps/appFileFixture/tables/tblFileFixture/fields`;
const RECORD_URL = `${API}/bitable/v1/apps/appFileFixture/tables/tblFileFixture/records`;
const FILES = [
  { name: 'GL-2026-038 高压配电手册.pdf', size: 3 },
  { name: '巡检表.xlsx', size: 4 },
];
const COLUMNS = [
  { field_id: 'fldName', field_name: '资料名称', type: 1, is_primary: true },
  { field_id: 'fldCode', field_name: '文件编号', type: 1 },
  { field_id: 'fldVersion', field_name: '版本号', type: 1 },
  { field_id: 'fldNature', field_name: '发布文件性质', type: 1 },
  { field_id: 'fldNote', field_name: '备注', type: 1 },
  { field_id: 'fldCustom', field_name: '专业分类', type: 1 },
  { field_id: 'fldBatch', field_name: '发布批次ID', type: 1 },
  { field_id: 'fldFormula', field_name: '系统公式', type: 20 },
  { field_id: 'fldFiles', field_name: '附件', type: 17 },
];
const ok = (data: unknown) => ({ data: { code: 0, data } });

describe('file publication Feishu adapter', () => {
  const envNames = ['FILE_PUBLICATION_TABLES_JSON', 'FILE_PUBLICATION_GROUPS_JSON', 'PUBLIC_BASE_URL', 'CLIENT_BASE_PATH',
    'FEISHU_ORG_APP_TOKEN', 'FEISHU_ORG_TABLE_ID', 'FEISHU_ORG_VIEW_ID', 'FEISHU_ORGANIZATION_APP_TOKEN',
    'FEISHU_EMPLOYEE_ONBOARDING_SOURCE_URL', 'FEISHU_EMPLOYEE_ONBOARDING_APP_TOKEN', 'FEISHU_EMPLOYEE_ONBOARDING_WIKI_TOKEN',
    'FEISHU_EMPLOYEE_ONBOARDING_TABLE_ID'];
  let oldEnv: (string | undefined)[];
  let http: { get: jest.Mock; post: jest.Mock };
  let gateway: FilePublicationGateway;

  beforeEach(() => {
    jest.mocked(readCachedActivePersonnel).mockReset().mockResolvedValue(null);
    jest.mocked(fetchBitableRecords).mockReset();
    jest.mocked(resolveBitableAppToken).mockReset();
    oldEnv = envNames.map(name => process.env[name]);
    process.env.FILE_PUBLICATION_TABLES_JSON = JSON.stringify([
      { label: '试验台账', url: LINK, extraFields: ['专业分类', '系统公式'] },
      { label: '知识库台账', url: WIKI },
    ]);
    process.env.FILE_PUBLICATION_GROUPS_JSON = JSON.stringify([{ id: 'oc_allowed', name: '试验群' }]);
    process.env.PUBLIC_BASE_URL = 'https://portal.example.test:3001';
    delete process.env.CLIENT_BASE_PATH;
    process.env.FEISHU_ORG_APP_TOKEN = 'appDirectoryFixture';
    process.env.FEISHU_ORG_TABLE_ID = 'tblDirectoryFixture';
    process.env.FEISHU_ORG_VIEW_ID = 'vewDirectoryFixture';
    http = { get: jest.fn(async (url: string) => {
      if (url.includes('/tables/tblDirectoryFixture/fields') || url.includes('/tables/tblWikiDirectoryFixture/fields')) {
        return ok({ items: ['姓名', '员工姓名', '机楼/专业', '岗位', '离职/异动情况', 'Open ID'].map((name, index) =>
          ({ field_name: name, field_id: `fldDirectory${index}`, type: 1 })) });
      }
      throw new Error('Unexpected request');
    }), post: jest.fn() };
    gateway = new FilePublicationGateway({ axiosRef: http } as unknown as HttpService);
  });

  afterEach(() => {
    envNames.forEach((name, index) => {
      if (oldEnv[index] === undefined) delete process.env[name];
      else process.env[name] = oldEnv[index];
    });
  });

  it('reads the configured field schema and presents backend-inferred metadata under its real labels', async () => {
    http.get.mockResolvedValue(ok({ items: COLUMNS, has_more: false }));
    const result = await gateway.parse(LINK + '&view=viewNotMaterial', FILES);
    expect(result).toMatchObject({ tableName: '试验台账', sourceUrl: LINK, title: '高压配电手册', code: 'GL-2026-038' });
    expect(result).toMatchObject({
      codeFieldKey: 'fldCode', attachmentField: { key: 'fldFiles', name: '附件' },
      batchField: { key: 'fldBatch', name: '发布批次ID' }, schemaVersion: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(result.fields).toEqual([
      { key: 'fldName', name: '资料名称', value: '高压配电手册', maxLength: 180, required: true },
      { key: 'fldCode', name: '文件编号', value: 'GL-2026-038', maxLength: 180 },
      { key: 'fldNote', name: '备注', value: expect.stringContaining('巡检表.xlsx'), maxLength: 2000 },
      { key: 'fldNature', name: '发布文件性质', value: '', maxLength: 2000, notice: 'nature' },
      { key: 'fldVersion', name: '版本号', value: '', maxLength: 2000, notice: 'version' },
      { key: 'fldCustom', name: '专业分类', value: '', maxLength: 2000, manual: { type: 1 } },
    ]);
    expect(http.get).toHaveBeenCalledWith(FIELD_URL, expect.objectContaining({ maxRedirects: 0 }));
    expect(http.post).not.toHaveBeenCalled();
  });

  it('only inspects exact allowed table targets and resolves Wiki nodes through Feishu', async () => {
    await expect(gateway.parse(LINK.replace('enterprise.feishu.cn', 'enterprise.feishu.cn.invalid'), FILES)).rejects.toThrow('飞书多维表链接');
    await expect(gateway.parse(LINK.replace('tblFileFixture', 'tblNotAllowed'), FILES)).rejects.toThrow('尚未配置');
    expect(http.get).not.toHaveBeenCalled();
    http.get.mockResolvedValueOnce(ok({ node: { obj_type: 'bitable', obj_token: 'appFileFixture' } }));
    http.get.mockResolvedValueOnce(ok({ items: COLUMNS, has_more: false }));
    expect(await gateway.parse(WIKI, [])).toMatchObject({ tableName: '知识库台账', title: '' });
    expect(http.get).toHaveBeenNthCalledWith(1, `${API}/wiki/v2/spaces/get_node`, expect.objectContaining({
      maxRedirects: 0, params: { token: 'wikiFileFixture' },
    }));
    expect(http.get).toHaveBeenNthCalledWith(2, FIELD_URL, expect.any(Object));
  });

  it('shows numbered versions with one row of actions and no repeated attachment list', () => {
    const batch = { title: '开机规程', code: 'OPS-010', sourceUrl: LINK,
      documents: [
        { title: '开机规程', code: 'OPS-010', notice: { nature: 'new' as const, version: 'V1.0' }, metadata: { fldScope: '仅归档的机房一' } },
        { title: '巡检表', code: 'OPS-011', notice: { nature: 'update' as const, version: 'V2.1' }, metadata: { fldScope: '仅归档的机房二' } },
      ],
    };
    const card = buildFilePublicationCard(batch, 'https://example.invalid/file-publication') as { body: { elements: Array<{ content?: string; text?: { content: string } }> } };
    const text = card.body.elements.flatMap(item => item.content ?? item.text?.content ?? []);
    expect(text).toEqual([
      "1.发布文件性质：<font color='red'>新增</font>", '文件名称：开机规程', '文件编号：OPS-010', '更新的版本号：V1.0',
      "2.发布文件性质：<font color='green'>更新</font>", '文件名称：巡检表', '文件编号：OPS-011', '更新的版本号：V2.1',
    ]);
    expect(JSON.stringify(card)).not.toContain('仅归档的机房');
    expect(card.body.elements.at(-1)).toMatchObject({ tag: 'column_set', flex_mode: 'flow', columns: [
      { elements: [{ tag: 'button', text: { content: '查看并下载文件' },
        behaviors: [{ type: 'open_url', default_url: 'https://example.invalid/file-publication' }] }] },
      { elements: [{ tag: 'button', text: { content: '存档多维链接' },
        behaviors: [{ type: 'open_url', default_url: LINK }] }] },
    ] });
  });

  it('infers each uploaded file independently with one schema read', async () => {
    http.get.mockResolvedValue(ok({ items: COLUMNS, has_more: false }));
    const preview = await gateway.parse(LINK, [
      { name: '21V-JSNTFOC-SOP-RD-310-开机规程.pdf', size: 128 },
      { name: 'GL-2026-039 巡检记录.xlsx', size: 256 },
    ]);
    expect(preview.fileDefaults).toEqual([
      { name: '21V-JSNTFOC-SOP-RD-310-开机规程.pdf', size: 128, code: '21V-JSNTFOC-SOP-RD-310', recognizedCode: true, values: {
        fldName: '开机规程', fldCode: '21V-JSNTFOC-SOP-RD-310', fldNote: '附件 1 个：21V-JSNTFOC-SOP-RD-310-开机规程.pdf',
      } },
      { name: 'GL-2026-039 巡检记录.xlsx', size: 256, code: 'GL-2026-039', recognizedCode: true, values: {
        fldName: '巡检记录', fldCode: 'GL-2026-039', fldNote: '附件 1 个：GL-2026-039 巡检记录.xlsx',
      } },
    ]);
    expect(http.get).toHaveBeenCalledTimes(1);
  });

  it('streams a large attachment as ordered parts and stores the finalized attachment token', async () => {
    const root = await mkdtemp(join(tmpdir(), 'file-publication-multipart-'));
    try {
      const mb = 1024 * 1024;
      const file = { name: '设备手册.pdf', size: 50 * mb, path: join(root, 'fixture') };
      await writeFile(file.path, '');
      await truncate(file.path, file.size);
      http.get.mockResolvedValue(ok({ items: COLUMNS, has_more: false }));
      const parts: Array<{ seq: string; size: number; payload: number }> = [];
      http.post.mockImplementation(async (url, data) => {
        if (url.endsWith('/upload_prepare')) {
          expect(data).toEqual({ file_name: file.name, parent_type: 'bitable_file', parent_node: 'appFileFixture', size: file.size });
          return ok({ upload_id: 'fixture-upload', block_size: 20 * mb, block_num: 3 });
        }
        if (url.endsWith('/upload_part')) {
          const expectedLength = data.getLengthSync();
          const stream = data.pipe(new PassThrough());
          let received = 0;
          let header = '';
          for await (const chunk of stream) {
            if (received < 2_048) header += chunk.subarray(0, 2_048 - received).toString();
            received += chunk.length;
          }
          expect(header).toContain('fixture-upload');
          parts.push({
            seq: /name="seq"\r\n\r\n(\d+)/u.exec(header)?.[1] ?? '',
            size: Number(/name="size"\r\n\r\n(\d+)/u.exec(header)?.[1]),
            payload: received - expectedLength,
          });
          return ok({});
        }
        expect(url).toBe(`${API}/drive/v1/medias/upload_finish`);
        expect(data).toEqual({ upload_id: 'fixture-upload', block_num: 3 });
        return ok({ file_token: 'large_fixture_token' });
      });
      const prepared = await gateway.prepareBatch({ batchId: UUID, link: LINK, metadata: {}, files: [file] });
      expect(prepared.fields.附件).toEqual([{ file_token: 'large_fixture_token' }]);
      expect(parts).toEqual([20, 20, 10].map((size, seq) => ({ seq: String(seq), size: size * mb, payload: 0 })));
      expect(http.post.mock.calls.map(([url]) => url.split('/').at(-1))).toEqual([
        'upload_prepare', 'upload_part', 'upload_part', 'upload_part', 'upload_finish',
      ]);
    } finally {
      if (resolve(root).startsWith(resolve(tmpdir()) + sep)) await rm(root, { recursive: true, force: true });
    }
  });

  it('prepares both attachments, writes one record and reads back a lost acknowledgment by the original UUID', async () => {
    const root = await mkdtemp(join(tmpdir(), 'file-publication-gateway-owned-'));
    try {
      const files = await Promise.all(FILES.map(async (file, index) => {
        const path = join(root, `fixture-${index}`);
        await writeFile(path, Buffer.alloc(file.size));
        return { ...file, path };
      }));
      const items = [...COLUMNS,
        { field_id: 'fldFlags', field_name: '适用范围', type: 4, property: { options: [{ id: 'opt1', name: '室内' }] } },
        { field_id: 'fldCheck', field_name: '是否有历史版本', type: 7 },
        { field_id: 'fldDays', field_name: '保留天数', type: 2 },
        { field_id: 'fldUrl', field_name: '关联网页', type: 15 },
        { field_id: 'fldDate', field_name: '修订日期', type: 5 },
        { field_id: 'fldTime', field_name: '最新发布时间', type: 5 },
        { field_id: 'fldGrade', field_name: '优先级', type: 3, property: { options: [{ id: 'opt2', name: 'P2-低' }] } },
      ];
      http.get.mockResolvedValue(ok({ items, has_more: false }));
      const preview = await gateway.parse(LINK, files);
      expect(preview.fields.find(field => field.key === 'fldFlags')?.manual).toEqual({ type: 4, options: [{ id: 'opt1', name: '室内' }] });
      http.get.mockResolvedValueOnce(ok({ items: COLUMNS.filter(column => !['fldVersion', 'fldNature'].includes(column.field_id)), has_more: false }));
      const oldPreview = await gateway.parse(LINK, files);
      await expect(gateway.prepareBatch({
        batchId: UUID, link: LINK, files, metadata: { fldBatch: 'forged' }, schemaVersion: preview.schemaVersion,
      })).rejects.toThrow('资料字段');
      await expect(gateway.prepareBatch({
        batchId: UUID, link: LINK, files, metadata: {}, schemaVersion: oldPreview.schemaVersion,
        notice: { nature: 'new' },
      })).rejects.toThrow('多维表写入字段已变化');
      http.get.mockResolvedValueOnce(ok({ items: items.map(column =>
        column.field_id === 'fldFiles' ? { ...column, field_name: '上传文件' } : column), has_more: false }));
      await expect(gateway.prepareBatch({
        batchId: UUID, link: LINK, files, metadata: {}, schemaVersion: preview.schemaVersion,
      })).rejects.toThrow('多维表写入字段已变化');
      await expect(gateway.prepareBatch({ batchId: UUID, link: LINK, files, metadata: { fldBatch: 'forged' } })).rejects.toThrow('资料字段');
      expect(http.post).not.toHaveBeenCalled();
      http.post.mockResolvedValueOnce(ok({ file_token: 'box_first' }));
      http.post.mockResolvedValueOnce(ok({ file_token: 'box_second' }));
      const prepared = await gateway.prepareBatch({
        batchId: UUID, link: LINK, files, metadata: { fldName: '编辑后的标题', fldCustom: '电气',
          fldDays: '0', fldFlags: ['室内'], fldCheck: false, fldUrl: { text: '', link: 'https://example.test/archive' }, fldDate: 1797292800000,
          fldTime: null, fldGrade: '',
        }, schemaVersion: preview.schemaVersion,
        notice: { nature: 'update', version: 'V2.1' },
      });
      expect(prepared.fields).toMatchObject({
        资料名称: '编辑后的标题', 文件编号: 'GL-2026-038', 专业分类: '电气', 发布批次ID: UUID,
        发布文件性质: '更新', 版本号: 'V2.1',
        保留天数: 0, 适用范围: ['室内'], 是否有历史版本: false, 关联网页: { text: 'https://example.test/archive', link: 'https://example.test/archive' },
        修订日期: 1797292800000,
        附件: [{ file_token: 'box_first' }, { file_token: 'box_second' }],
      });
      expect(prepared.fields).not.toHaveProperty('最新发布时间');
      expect(prepared.fields).not.toHaveProperty('优先级');
      expect(http.post.mock.calls.map(([url]) => url)).toEqual([
        `${API}/drive/v1/medias/upload_all`, `${API}/drive/v1/medias/upload_all`,
      ]);
      http.post.mockRejectedValueOnce(new Error('lost acknowledgment fixture'));
      http.post.mockResolvedValueOnce(ok({ items: [{
        record_id: 'recFixture',
        fields: { ...prepared.fields, 发布批次ID: [{ text: UUID }], 适用范围: [{ id: 'opt1' }] },
      }], has_more: false }));
      await expect(gateway.commitBatch(prepared, UUID)).resolves.toBe('recFixture');
      expect(http.post.mock.calls.filter(([url]) => url === RECORD_URL)).toEqual([[
        RECORD_URL, { fields: prepared.fields },
        expect.objectContaining({ params: { client_token: UUID, ignore_consistency_check: false } }),
      ]]);
      expect(http.post.mock.calls.at(-1)?.[0]).toBe(`${RECORD_URL}/search`);
    } finally {
      if (!resolve(root).startsWith(resolve(tmpdir()) + sep) || !root.includes('file-publication-gateway-owned-')) throw Error('Unsafe test cleanup');
      await rm(root, { recursive: true, force: true });
    }
  });

  it('can finish a submission admitted before editable columns were discovered', async () => {
    http.get.mockResolvedValue(ok({ items: COLUMNS, has_more: false }));
    const legacySchema = createHash('sha256').update(JSON.stringify([
      'appFileFixture', 'tblFileFixture', { key: 'fldName', name: '资料名称' }, { key: 'fldCode', name: '文件编号' },
      { key: 'fldFiles', name: '附件' }, { key: 'fldBatch', name: '发布批次ID' },
      [['fldName', '资料名称'], ['fldCode', '文件编号'], ['fldNote', '备注'], ['fldCustom', '专业分类']],
      [{ key: 'fldNature', name: '发布文件性质' }, { key: 'fldVersion', name: '版本号' }],
    ])).digest('hex');
    // Validation reaches the preexisting attachment step without requiring new manual fields.
    await expect(gateway.prepareBatch({ batchId: UUID, link: LINK, metadata: {}, schemaVersion: legacySchema,
      files: [{ ...FILES[0], path: join(tmpdir(), `missing-${UUID}.pdf`) }], notice: { nature: 'new', version: 'V1.0' },
    })).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    { nature: 'new', label: '新增', color: 'red', version: undefined },
    { nature: 'update', label: '更新', color: 'green', version: 'V2.1' },
  ] as const)('renders the $label notice with its colour, version and archive link', ({ nature, label, color, version }) => {
    const card = buildFilePublicationCard({
      title: '机房巡检指引', code: 'GL-2026-038', sourceUrl: LINK, notice: { nature, version },
    }, 'https://portal.example.test/file-publication');
    expect(card).toMatchObject({ body: { elements: [
      { tag: 'markdown', content: `发布文件性质：<font color='${color}'>${label}</font>` },
      { tag: 'div', text: { tag: 'plain_text', content: '文件名称：机房巡检指引' } },
      { tag: 'div', text: { tag: 'plain_text', content: '文件编号：GL-2026-038' } },
      { tag: 'div', text: { tag: 'plain_text', content: `更新的版本号：${version ?? '—'}` } },
      { tag: 'column_set', columns: [
        { elements: [{ tag: 'button', text: { content: '查看并下载文件' } }] },
        { elements: [{ tag: 'button', type: 'default', text: { tag: 'plain_text', content: '存档多维链接' },
          behaviors: [{ type: 'open_url', default_url: LINK }] }] },
      ] },
    ] } });
  });

  it('builds a single aggregate card per registered group with a stable send UUID and no public token', async () => {
    const group = { id: 'oc_allowed', name: '试验群' };
    const batch = { id: UUID, title: '测试批次', code: 'GL-2026-038', files: FILES };
    await expect(gateway.notifyRecipient(batch, { ...group, id: 'oc_not_allowed' })).rejects.toThrow('允许名单');
    expect(http.post).not.toHaveBeenCalled();
    http.post.mockResolvedValue(ok({ message_id: 'om_summary' }));
    await expect(gateway.notifyRecipient(batch, group)).resolves.toBe('om_summary');
    expect(http.post).toHaveBeenCalledTimes(1);
    const [, original, config] = http.post.mock.calls[0];
    expect(config.params).toEqual({ receive_id_type: 'chat_id' });
    expect(original).toMatchObject({ receive_id: group.id, msg_type: 'interactive' });
    expect(original.content).not.toContain(FILES[0].name);
    expect(original.content).not.toContain(FILES[1].name);
    expect(original.content).toContain(`https://portal.example.test:3001/file-publication?batch=${UUID}`);
    await gateway.notifyRecipient(batch, group);
    expect(http.post.mock.calls[1][1]).toEqual(original);
  });

  it('distinguishes a known Feishu rejection from an ambiguous notification receipt', async () => {
    const group = { id: 'oc_allowed', name: '试验群' };
    const batch = { id: UUID, title: '测试批次', code: 'GL-2026-038', files: FILES };
    http.post.mockRejectedValueOnce({ response: { data: { code: 230002 } } })
      .mockResolvedValueOnce({ data: { code: 230049 } });
    await expect(gateway.notifyRecipient(batch, group)).rejects.toBeInstanceOf(FilePublicationDeliveryRejected);
    await expect(gateway.notifyRecipient(batch, group)).rejects.toThrow('结果待核对');
    expect(http.post.mock.calls[0][1].uuid).toBe(http.post.mock.calls[1][1].uuid);
  });

  it('stores the uploaded file card in the existing supervisor text field and recovers a lost write receipt', async () => {
    const records = `${API}/bitable/v1/apps/MliKbC3fXa8PXrsndKscmxjdn1g/tables/tblL5N6TdeDS7I80/records`;
    const registrationId = '7da26038-30a3-4934-870f-787644562816';
    const batch = { id: UUID, sourceUrl: LINK, title: '测试文件', code: 'SOP-001', mode: 'publish' as const };
    const document = { ...batch, notice: { nature: 'update' as const, code: 'SOP-001', version: 'V2.0' } };
    http.get.mockResolvedValue(ok({ items: [{ field_id: 'fldphuVsCk', field_name: '文本', type: 1 }] }));
    http.post.mockResolvedValueOnce(ok({ items: [], total: 0 })).mockRejectedValueOnce(new Error('Lost receipt'));
    await expect(gateway.registerSupervisorPublication(batch, document, registrationId)).rejects.toThrow();
    expect(http.post.mock.calls[0]).toEqual([`${records}/search`, {
      field_names: ['文本'],
      filter: { conjunction: 'and', conditions: [{ field_name: '文本', operator: 'contains', value: [`登记编号：${registrationId}`] }] },
    }, expect.anything()]);
    const expected = [
      '文件发布通知', '发布文件性质：更新', '文件名称：测试文件', '文件编号：SOP-001', '更新的版本号：V2.0',
      `存档多维链接：${LINK}`, `查看并下载文件：https://portal.example.test:3001/file-publication?batch=${UUID}`,
      `登记编号：${registrationId}`,
    ].join('\n');
    expect(http.post.mock.calls[1]).toEqual([records, { fields: { 文本: expected } }, expect.objectContaining({
      params: { client_token: registrationId, ignore_consistency_check: false },
    })]);
    http.post.mockResolvedValueOnce(ok({ items: [{ record_id: 'recSupervisor', fields: { 文本: [{ text: expected }] } }] }));
    await expect(gateway.registerSupervisorPublication(batch, document, registrationId)).resolves.toBe('recSupervisor');
    expect(http.post.mock.calls.filter(([url]) => url === records)).toHaveLength(1);
  });

  it('registers the description and record link from a manual publication card', async () => {
    http.get.mockResolvedValue(ok({ items: [{ field_id: 'fldphuVsCk', field_name: '文本', type: 1 }] }));
    http.post.mockResolvedValueOnce(ok({ total: 0 })).mockResolvedValueOnce(ok({ record: { record_id: 'recManualLog' } }));
    const batch = { id: UUID, title: '操作手册', code: 'MOP-099', mode: 'manual' as const, sourceUrl: LINK, manualMessage: '请查阅最新版本' };
    const document = { ...batch, recordId: 'recExisting', notice: { nature: 'new' as const, code: 'MOP-099', version: 'V1.0' } };
    await expect(gateway.registerSupervisorPublication(batch, document, UUID)).resolves.toBe('recManualLog');
    expect(http.post.mock.calls[1][1].fields.文本).toEqual([
      '文件发布通知', '请查阅最新版本', '发布文件性质：新增', '文件名称：操作手册', '文件编号：MOP-099', '更新的版本号：V1.0',
      `查看台账附件：${LINK}&record=recExisting`, `存档多维链接：${LINK}`, `登记编号：${UUID}`,
    ].join('\n'));
  });

  it('searches the active roster, deduplicates by Open ID and returns only picker fields', async () => {
    const first = { name: '测试同名', openId: 'ou_first', buildings: ['A', '110'], position: '工程师', employeeNo: 'private-fixture' };
    const roster = [
      first, first, { ...first, openId: 'ou_second', buildings: ['H'] },
      { ...first, openId: 'invalid' }, { ...first, name: '不匹配', openId: 'ou_other' },
      { ...first, name: '测试别名', openId: 'ou_other' },
      ...Array.from({ length: 24 }, (_, index) => ({ ...first, openId: `ou_extra_${index}` })),
    ];
    const cached = readCachedActivePersonnel as jest.Mock;
    cached.mockResolvedValueOnce({ selectablePersonnel: roster, snapshot: { stale: false, fetchedAt: Date.now() } });
    const people = await gateway.searchRecipientPeople('测试');
    expect(people).toHaveLength(20);
    expect(people.slice(0, 2)).toEqual([
      { name: first.name, openId: first.openId, building: 'A楼、110站', position: first.position },
      { name: first.name, openId: 'ou_second', building: 'H楼', position: first.position },
    ]);
    expect(people.map(person => person.openId)).not.toContain('invalid');
    expect(people.map(person => person.openId)).not.toContain('ou_other');
    expect(fetchBitableRecords).not.toHaveBeenCalled();
    expect(http.get).not.toHaveBeenCalled();
    expect(http.post).not.toHaveBeenCalled();

    cached.mockResolvedValueOnce({ selectablePersonnel: roster, snapshot: { stale: false, fetchedAt: Date.now() } });
    const directory = await gateway.listRecipientPeople();
    expect(directory).toHaveLength(27);
    cached.mockResolvedValueOnce({ selectablePersonnel: roster, snapshot: { stale: false, fetchedAt: Date.now() } });
    const selected = await gateway.resolveManualRecipients(directory.map(person => person.openId));
    expect(selected.map(person => person.id)).toEqual(directory.map(person => person.openId));
    expect(http.post).not.toHaveBeenCalled();
  });

  it.each(['missing', 'expired', 'old but unexpired', 'read error'])('recovers recipient search from a %s snapshot', async state => {
    const cached = readCachedActivePersonnel as jest.Mock;
    if (state === 'read error') cached.mockRejectedValue(new Error('unreadable snapshot'));
    else cached.mockResolvedValue(state === 'missing' ? null : {
      selectablePersonnel: [{ name: '测试旧员工', openId: 'ou_old' }],
      snapshot: { stale: state === 'expired', fetchedAt: Date.now() - 310_000 },
    });
    jest.mocked(fetchBitableRecords).mockResolvedValue([
      { record_id: 'recActive', fields: { 姓名: '测试在职', 员工姓名: [{ id: 'ou_active' }], 岗位: '工程师', '机楼/专业': ['H楼'] } },
      { record_id: 'recExplicit', fields: { 姓名: '测试已绑定', 'Open ID': 'ou_explicit' } },
      { record_id: 'recInactive', fields: { 姓名: '测试离职', 员工姓名: [{ id: 'ou_inactive' }], '离职/异动情况': true } },
      { record_id: 'recUnbound', fields: { 姓名: '测试未绑定', 员工姓名: [] } },
    ]);
    expect(await gateway.searchRecipientPeople('测试')).toEqual([
      { name: '测试已绑定', openId: 'ou_explicit', building: '', position: '' },
      { name: '测试在职', openId: 'ou_active', building: 'H楼', position: '工程师' },
    ]);
    expect(fetchBitableRecords).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      appToken: 'appDirectoryFixture', tableId: 'tblDirectoryFixture', viewId: 'vewDirectoryFixture',
      strict: true, allowStale: false,
      filter: { conjunction: 'or', conditions: [{ field_name: '姓名', operator: 'contains', value: ['测试'] }] },
    }));
    expect(jest.mocked(fetchBitableRecords).mock.calls[0][1].fieldNames).toEqual(
      ['姓名', '员工姓名', 'Open ID', '机楼/专业', '岗位', '离职/异动情况'],
    );
    await expect(gateway.resolveManualRecipients(['ou_active'])).resolves.toEqual([{ id: 'ou_active', name: '测试在职', kind: 'person' }]);
    await expect(gateway.resolveManualRecipients(['ou_inactive'])).rejects.toThrow('未找到通知人员');
    await expect(gateway.resolveManualRecipients(['ou_old'])).rejects.toThrow('未找到通知人员');
    expect(http.post).not.toHaveBeenCalled();
  });

  it('reads the configured personnel pool when only a Wiki source is provided', async () => {
    delete process.env.FEISHU_ORG_APP_TOKEN;
    delete process.env.FEISHU_ORGANIZATION_APP_TOKEN;
    delete process.env.FEISHU_EMPLOYEE_ONBOARDING_SOURCE_URL;
    delete process.env.FEISHU_EMPLOYEE_ONBOARDING_APP_TOKEN;
    process.env.FEISHU_EMPLOYEE_ONBOARDING_WIKI_TOKEN = 'wikiDirectoryFixture';
    process.env.FEISHU_EMPLOYEE_ONBOARDING_TABLE_ID = 'tblWikiDirectoryFixture';
    expect(readEmployeeOnboardingConfig()).toMatchObject({ wikiToken: 'wikiDirectoryFixture', tableId: 'tblWikiDirectoryFixture' });
    jest.mocked(resolveBitableAppToken).mockResolvedValue('resolvedDirectoryFixture');
    jest.mocked(fetchBitableRecords).mockResolvedValue([]);
    await expect(gateway.searchRecipientPeople('测试')).resolves.toEqual([]);
    expect(resolveBitableAppToken).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ wikiToken: 'wikiDirectoryFixture' }));
    expect(fetchBitableRecords).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      appToken: 'resolvedDirectoryFixture', tableId: 'tblWikiDirectoryFixture', viewId: undefined,
    }));
  });

  it('keeps an expired roster out of both search and submission when the table cannot be read', async () => {
    (readCachedActivePersonnel as jest.Mock).mockResolvedValue({
      selectablePersonnel: [{ name: '测试旧员工', openId: 'ou_old' }],
      snapshot: { stale: true, fetchedAt: Date.now() - 310_000 },
    });
    jest.mocked(fetchBitableRecords).mockRejectedValue(new ForbiddenException('sensitive diagnostic'));
    await expect(gateway.searchRecipientPeople('测试')).rejects.toThrow('请联系管理员核对多维表访问权限');
    await expect(gateway.resolveManualRecipients(['ou_old'])).rejects.toThrow('请联系管理员核对多维表访问权限');
    expect(http.post).not.toHaveBeenCalled();
  });

  it('resolves a named person and a chat without sending, then uses the proper Feishu target type', async () => {
    const roster = [
      { name: '测试甲', openId: 'ou_person_one' },
      { name: '同名人员', openId: 'ou_person_two' },
      { name: '同名人员', openId: 'ou_person_three' },
      { name: '未绑定', openId: '' },
    ];
    (readCachedActivePersonnel as jest.Mock).mockResolvedValue({ selectablePersonnel: roster, snapshot: { stale: false, fetchedAt: Date.now() } });
    http.get.mockResolvedValueOnce(ok({ name: '测试工作群', chat_mode: 'group' }));
    const result = await gateway.resolveManualRecipients(['测试甲', 'oc_manual', 'ou_person_two', 'oc_allowed']);
    expect(result).toEqual([
      { id: 'ou_person_one', name: '测试甲', kind: 'person' },
      { id: 'oc_manual', name: '测试工作群', kind: 'group' },
      { id: 'ou_person_two', name: '同名人员', kind: 'person' },
      { id: 'oc_allowed', name: '试验群' },
    ]);
    expect(http.get).toHaveBeenCalledTimes(1);
    expect(http.get).toHaveBeenCalledWith(`${API}/im/v1/chats/oc_manual`, expect.any(Object));
    await expect(gateway.resolveManualRecipients(['同名人员'])).rejects.toThrow('重名');
    await expect(gateway.resolveManualRecipients(['未绑定'])).rejects.toThrow('尚未绑定');
    await expect(gateway.resolveManualRecipients(['ou_unknown'])).rejects.toThrow('未找到通知人员');
    http.get.mockResolvedValueOnce(ok({ name: '测试单聊', chat_mode: 'p2p' }));
    await expect(gateway.resolveManualRecipients(['oc_private'])).rejects.toThrow('无法核对群');
    expect(http.post).not.toHaveBeenCalled();
    http.post.mockResolvedValue(ok({ message_id: 'om_summary' }));
    const batch = { id: UUID, title: '测试批次', code: 'GL-2026-038', files: FILES };
    await gateway.notifyRecipient(batch, result[0]);
    await gateway.notifyRecipient(batch, result[1]);
    expect(http.post.mock.calls.map(([, body, config]) => [body.receive_id, config.params.receive_id_type])).toEqual([
      ['ou_person_one', 'open_id'], ['oc_manual', 'chat_id'],
    ]);
    await gateway.notifyRecipient(batch, result[0], true);
    expect(http.post.mock.calls[2][1].uuid).not.toBe(http.post.mock.calls[0][1].uuid);
    expect(JSON.parse(http.post.mock.calls[2][1].content)).toMatchObject({
      header: { title: { content: '文件已发布并存档' } },
    });
  });
});

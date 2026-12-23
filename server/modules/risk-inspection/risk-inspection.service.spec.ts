import type { HttpService } from '@nestjs/axios';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  fetchBitableRecords,
  getBitableRecordsFetchedAt,
  getTenantAccessToken,
  readLatestPersistedBitableRecordSnapshot,
  resolveBitableAppToken,
  type BitableRecordItem,
} from '../../common/feishu/bitable-direct-read';
import { RiskInspectionService } from './risk-inspection.service';
import { QualityFollowUpTaskStore } from './quality-follow-up-task.store';

jest.mock('../../common/feishu/bitable-direct-read', () => {
  const actual = jest.requireActual(
    '../../common/feishu/bitable-direct-read',
  ) as object;
  return {
    ...actual,
    fetchBitableRecords: jest.fn(),
    getBitableRecordsFetchedAt: jest.fn(),
    getTenantAccessToken: jest.fn(),
    readLatestPersistedBitableRecordSnapshot: jest.fn(),
    resolveBitableAppToken: jest.fn(),
  };
});

const mockedFetch = jest.mocked(fetchBitableRecords);
const mockedFetchedAt = jest.mocked(getBitableRecordsFetchedAt);
const mockedGetTenantAccessToken = jest.mocked(getTenantAccessToken);
const mockedReadSnapshot = jest.mocked(
  readLatestPersistedBitableRecordSnapshot,
);
const mockedResolve = jest.mocked(resolveBitableAppToken);
const httpService = {} as HttpService;

function riskRecord(recordId: string): BitableRecordItem {
  return {
    record_id: recordId,
    fields: {
      发现时间: '2026-07-01',
      风险等级: '低',
      风险状态: '整改中',
      专业: '消防专业',
      '风险&问题内容描述': '测试风险',
      截止日期: '2026-07-30',
    },
  };
}

function crossRecord(recordId: string): BitableRecordItem {
  return {
    record_id: recordId,
    fields: {
      年度: '2026',
      月份: '6',
      楼栋: '南通A楼',
      类型: '其他',
      检查范围: '消防安全',
      问题: '测试交叉互查问题',
      整改情况: '',
      当月问题数量: [1],
      当月问题整改完成数量: [0],
      整改率: [0],
    },
  };
}

function monthlyQualityRecord(recordId: string): BitableRecordItem {
  return {
    record_id: recordId,
    fields: {
      月份: '7月',
      检查项目: '值班纪律',
      楼栋: 'A楼',
      问题: '夜班人员瞌睡',
      问题补充描述: '已完成提醒谈话',
    },
  };
}

function monthlyQualityRatingRecord(recordId: string): BitableRecordItem {
  return {
    record_id: recordId,
    fields: {
      年份: '2026年',
      月份: '7月',
      楼栋: 'B楼',
      评分: 'A+',
      '累计A+数量': { type: 2, value: [1] },
      是否属于近期: { type: 1, value: [{ type: 'text', text: '√' }] },
    },
  };
}

describe('RiskInspectionService', () => {
  const originalAliSource = process.env.FEISHU_RISK_INSPECTION_ALI_SOURCE_URL;
  const originalCrossSource =
    process.env.FEISHU_RISK_INSPECTION_CROSS_SOURCE_URL;
  const originalRiskAppId = process.env.FEISHU_RISK_INSPECTION_APP_ID;
  const originalRiskAppSecret = process.env.FEISHU_RISK_INSPECTION_APP_SECRET;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.FEISHU_RISK_INSPECTION_ALI_SOURCE_URL;
    delete process.env.FEISHU_RISK_INSPECTION_CROSS_SOURCE_URL;
    process.env.FEISHU_RISK_INSPECTION_APP_ID = 'risk-app-id';
    process.env.FEISHU_RISK_INSPECTION_APP_SECRET = 'risk-app-secret';
    mockedResolve.mockImplementation(async (_httpService, options) =>
      options.appToken ? options.appToken : 'resolved-ali-app-token',
    );
    mockedGetTenantAccessToken.mockResolvedValue('tenant-token');
    mockedFetchedAt.mockImplementation(() => Date.now());
    mockedReadSnapshot.mockResolvedValue(null);
  });

  afterAll(() => {
    if (originalAliSource === undefined) {
      delete process.env.FEISHU_RISK_INSPECTION_ALI_SOURCE_URL;
    } else {
      process.env.FEISHU_RISK_INSPECTION_ALI_SOURCE_URL = originalAliSource;
    }
    if (originalCrossSource === undefined) {
      delete process.env.FEISHU_RISK_INSPECTION_CROSS_SOURCE_URL;
    } else {
      process.env.FEISHU_RISK_INSPECTION_CROSS_SOURCE_URL = originalCrossSource;
    }
    if (originalRiskAppId === undefined) {
      delete process.env.FEISHU_RISK_INSPECTION_APP_ID;
    } else {
      process.env.FEISHU_RISK_INSPECTION_APP_ID = originalRiskAppId;
    }
    if (originalRiskAppSecret === undefined) {
      delete process.env.FEISHU_RISK_INSPECTION_APP_SECRET;
    } else {
      process.env.FEISHU_RISK_INSPECTION_APP_SECRET = originalRiskAppSecret;
    }
  });

  test('reads the Ali wiki table with the exact table and view ids', async () => {
    mockedFetch.mockResolvedValue([riskRecord('ali-1')]);
    const service = new RiskInspectionService(httpService);

    const result = await service.getAliDashboard({
      month: '2026-07',
      refresh: '1',
    });

    expect(result.sourceStatus).toBe('fresh');
    expect(result.summary.historyTotal).toBe(1);
    expect(mockedResolve).toHaveBeenCalledWith(httpService, {
      appToken: '',
      wikiToken: 'SOwsw315aiBJjgkl48ccoxIPntc',
      tableName: '现场风险检查-Ali',
      auth: {
        appId: 'risk-app-id',
        appSecret: 'risk-app-secret',
      },
    });
    expect(mockedFetch).toHaveBeenCalledWith(httpService, {
      appToken: 'resolved-ali-app-token',
      tableId: 'tblcTPsC1Z057ic8',
      viewId: 'vewD2Rmoz3',
      tableName: '现场风险检查-Ali',
      cacheTtlMs: 300_000,
      forceRefresh: true,
      strict: true,
      auth: {
        appId: 'risk-app-id',
        appSecret: 'risk-app-secret',
      },
    });
  });

  const qualityAdmin: AccessPrincipal = {
    role: 'building_admin', purchaseBuilding: 'A楼', buildings: ['A楼'],
    effectiveAuthorization: { mode: 'follow', templateId: 'builtin-building_admin', templateVersion: 1,
      baseline: { nativeRole: 'building_admin', pages: ['/quality-assessment'], rules: [] },
      overrides: { allowPages: [], denyPages: [], rules: [] } },
  };
  test('limits quality issues, ratings and evidence to the current building even without personal rules', async () => {
    mockedFetch.mockImplementation(async (_httpService, options) => {
      const make = options.tableId === 'tblNXLt8mIDaaB2e' ? monthlyQualityRatingRecord : monthlyQualityRecord;
      return ['A楼', 'B楼', '', 'A楼、B楼'].map((building, index) => {
        const record = make('recScope' + index);
        record.fields!['楼栋'] = building;
        return record;
      });
    });
    const service = new RiskInspectionService(httpService);
    const result = await service.getAliMonthlyQuality({}, qualityAdmin);
    expect(result.issues.map(issue => issue.building)).toEqual(['A楼']);
    expect(result.ratings.map(rating => rating.building)).toEqual(['A楼']);
    for (const id of ['recScope1', 'recScope2', 'recScope3']) {
      await expect(service.getAliMonthlyQualityEvidence(id, 'image', '0', qualityAdmin))
        .rejects.toBeInstanceOf(ForbiddenException);
    }
    expect(mockedGetTenantAccessToken).not.toHaveBeenCalled();
  });

  test('keeps every authorized building for the follow-up button even when the list displays one', async () => {
    const principal = structuredClone(qualityAdmin);
    principal.effectiveAuthorization!.overrides.rules = [{ id: 'read-quality-b', module: 'quality',
      actions: ['read'], effect: 'allow', buildings: ['B楼'], specialties: ['电气'] }];
    const record = monthlyQualityRecord('recShared');
    Object.assign(record.fields!, { 楼栋: '南通A楼、南通B楼', 专业: '电气' });
    mockedFetch.mockResolvedValue([record]);
    const service = new RiskInspectionService(httpService);
    const result = await service.getAliMonthlyQuality({}, principal);
    expect(result.issues[0]).toMatchObject({ building: 'A楼', permissionBuildings: ['A楼', 'B楼'], specialty: '电气' });
  });

  test('honors a personal quality update for one extra building and specialty without opening unrelated rows', async () => {
    const principal = structuredClone(qualityAdmin);
    principal.permissionContext = { module: 'quality', action: 'update' };
    principal.effectiveAuthorization!.overrides.rules = [{ id: 'allow-quality-b', module: 'quality',
      actions: ['update'], effect: 'allow', buildings: ['B楼'], specialties: ['电气'] }];
    const record = monthlyQualityRecord('recQualityExtra');
    const get = jest.fn(async () => ({ data: { code: 0, data: { record: structuredClone(record) } } }));
    const put = jest.fn(async () => {
      record.fields!['问题补充描述'] = '已核查';
      return { data: { code: 0 } };
    });
    const service = new RiskInspectionService({ axiosRef: { get, put } } as unknown as HttpService);
    const input = { clientMutationId: 'quality-extra-scope', supplemental: '已核查', expectedSupplemental: '已完成提醒谈话' };
    Object.assign(record.fields!, { 楼栋: 'B楼', 专业: '电气' });
    await expect(service.updateAliMonthlyQualitySupplemental('recQualityExtra', input, principal))
      .resolves.toMatchObject({ syncStatus: 'success' });
    for (const [楼栋, 专业] of [['B楼', '暖通'], ['B楼', ''], ['C楼', '电气'], ['', '电气'], ['B楼、C楼', '电气']]) {
      Object.assign(record.fields!, { 楼栋, 专业 });
      await expect(service.getAliMonthlyQualitySupplemental('recQualityExtra', principal)).rejects.toBeInstanceOf(ForbiddenException);
    }
    principal.effectiveAuthorization!.overrides.rules.push({ id: 'deny-quality-a', module: 'quality',
      actions: ['update'], effect: 'deny', buildings: ['A楼'], specialties: null });
    Object.assign(record.fields!, { 楼栋: 'A楼', 专业: '电气' });
    await expect(service.getAliMonthlyQualitySupplemental('recQualityExtra', principal)).rejects.toBeInstanceOf(ForbiddenException);
    expect(put).toHaveBeenCalledTimes(1);
  });

  test('reads the monthly quality wiki view with the exact table and view ids', async () => {
    mockedFetch.mockImplementation(async (_httpService, options) => {
      if (options.tableId === 'tblNXLt8mIDaaB2e') {
        return [monthlyQualityRatingRecord('rating-1')];
      }
      return [monthlyQualityRecord('quality-1')];
    });
    const service = new RiskInspectionService(httpService);

    const result = await service.getAliMonthlyQuality({ refresh: '1' });

    expect(result.sourceStatus).toBe('fresh');
    expect(result.issues).toHaveLength(1);
    expect(result.ratings).toHaveLength(1);
    expect(result.sources).toMatchObject({
      issues: { status: 'fresh' },
      ratings: { status: 'fresh' },
    });
    expect(
      mockedResolve.mock.calls.map(([, options]) => options.tableName),
    ).toEqual(
      expect.arrayContaining(['阿里月度质量检查清单', '阿里月度质量评级']),
    );
    expect(
      mockedFetch.mock.calls.map(([, options]) => ({
        tableId: options.tableId,
        viewId: options.viewId,
        forceRefresh: options.forceRefresh,
      })),
    ).toEqual(
      expect.arrayContaining([
        {
          tableId: 'tbl2ukkCV1Fjh149',
          viewId: 'vewPxuzNcN',
          forceRefresh: true,
        },
        {
          tableId: 'tblNXLt8mIDaaB2e',
          viewId: 'vewtVt4UKI',
          forceRefresh: true,
        },
      ]),
    );
  });

  test('writes and confirms only the supplemental field for the administrator building', async () => {
    const original = monthlyQualityRecord('recQuality1');
    const updated = {
      ...original,
      fields: { ...original.fields, 问题补充描述: '已完成二次核查' },
    };
    const get = jest.fn()
      .mockResolvedValueOnce({ data: { code: 0, data: { record: original } } })
      .mockResolvedValueOnce({ data: { code: 0, data: { record: updated } } });
    const put = jest.fn().mockResolvedValue({ data: { code: 0 } });
    const service = new RiskInspectionService({ axiosRef: { get, put } } as unknown as HttpService);

    await expect(service.updateAliMonthlyQualitySupplemental('recQuality1', {
      supplemental: '已完成二次核查',
      expectedSupplemental: '已完成提醒谈话',
      clientMutationId: 'quality-test-1',
    }, { role: 'building_admin', purchaseBuilding: 'A楼' })).resolves.toEqual({
      recordId: 'recQuality1',
      supplemental: '已完成二次核查',
      clientMutationId: 'quality-test-1',
      syncStatus: 'success',
    });
    expect(put).toHaveBeenCalledWith(
      expect.stringContaining('/records/recQuality1'),
      { fields: { 问题补充描述: '已完成二次核查' } },
      expect.objectContaining({ headers: { Authorization: 'Bearer tenant-token' } }),
    );

    get.mockResolvedValueOnce({ data: { code: 0, data: { record: original } } });
    await expect(service.updateAliMonthlyQualitySupplemental('recQuality1', {
      supplemental: '跨楼栋修改',
      expectedSupplemental: '已完成提醒谈话',
      clientMutationId: 'quality-test-2',
    }, { role: 'building_admin', purchaseBuilding: '110站' })).rejects.toBeInstanceOf(ForbiddenException);
    expect(put).toHaveBeenCalledTimes(1);
  });

  test.each([null, '', [], [{ type: 'text', text: ' \r\n ' }]])(
    'writes an empty narrative field and preserves commas, repeated phrases and line breaks (%j)',
    async (initial) => {
      const original = monthlyQualityRecord('recQualityEmpty');
      original.fields!['问题补充描述'] = initial;
      const supplemental = '已核对，已核对；请继续\n复查、归档';
      const confirmed = { ...original, fields: { ...original.fields, 问题补充描述: [
        { type: 'text', text: '已核对，已核对；' }, { type: 'text', text: '请继续\n复查、归档' },
      ] } };
      const get = jest.fn()
        .mockResolvedValueOnce({ data: { code: 0, data: { record: original } } })
        .mockResolvedValueOnce({ data: { code: 0, data: { record: confirmed } } });
      const put = jest.fn().mockResolvedValue({ data: { code: 0 } });
      const service = new RiskInspectionService({ axiosRef: { get, put } } as unknown as HttpService);
      await expect(service.updateAliMonthlyQualitySupplemental('recQualityEmpty', {
        supplemental, expectedSupplemental: '', clientMutationId: 'quality-empty-punctuation',
      }, { role: 'admin' })).resolves.toMatchObject({ supplemental, syncStatus: 'success' });
      expect(put).toHaveBeenCalledTimes(1);
    },
  );

  test('reads only the requested latest narrative and enforces its building scope', async () => {
    const original = monthlyQualityRecord('recQualityLatest');
    original.fields!['问题补充描述'] = '已有内容，等候复查';
    const get = jest.fn().mockResolvedValue({ data: { code: 0, data: { record: original } } });
    const put = jest.fn();
    const service = new RiskInspectionService({ axiosRef: { get, put } } as unknown as HttpService);
    await expect(service.getAliMonthlyQualitySupplemental('recQualityLatest', {
      role: 'building_admin', purchaseBuilding: 'A楼',
    })).resolves.toEqual({ recordId: 'recQualityLatest', supplemental: '已有内容，等候复查' });
    expect(get).toHaveBeenCalledTimes(1);
    expect(mockedFetch).not.toHaveBeenCalled();
    await expect(service.getAliMonthlyQualitySupplemental('recQualityLatest', {
      role: 'building_admin', purchaseBuilding: 'B楼',
    })).rejects.toBeInstanceOf(ForbiddenException);
    expect(put).not.toHaveBeenCalled();
  });

  test('returns the current narrative on genuine conflicts and never overwrites it', async () => {
    const original = monthlyQualityRecord('recQualityConflict');
    original.fields!['问题补充描述'] = '其他人已填写，等待复核';
    const get = jest.fn().mockResolvedValue({ data: { code: 0, data: { record: original } } });
    const put = jest.fn();
    const service = new RiskInspectionService({ axiosRef: { get, put } } as unknown as HttpService);
    try {
      await service.updateAliMonthlyQualitySupplemental('recQualityConflict', {
        supplemental: '我的草稿', expectedSupplemental: '', clientMutationId: 'quality-real-conflict',
      }, { role: 'admin' });
      throw new Error('expected conflict');
    } catch (error) {
      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toMatchObject({
        currentSupplemental: '其他人已填写，等待复核',
      });
    }
    expect(put).not.toHaveBeenCalled();
  });

  test('recovers a lost write response with punctuation without sending a second write', async () => {
    const supplemental = '已改正，已归档；继续复核\n逐项确认';
    const current = monthlyQualityRecord('recQualityRetry');
    current.fields!['问题补充描述'] = supplemental;
    const get = jest.fn().mockResolvedValue({ data: { code: 0, data: { record: current } } });
    const put = jest.fn();
    const service = new RiskInspectionService({ axiosRef: { get, put } } as unknown as HttpService);
    await expect(service.updateAliMonthlyQualitySupplemental('recQualityRetry', {
      supplemental, expectedSupplemental: '', clientMutationId: 'quality-lost-write-response',
    }, { role: 'admin' })).resolves.toMatchObject({ syncStatus: 'success', supplemental });
    expect(get).toHaveBeenCalledTimes(1);
    expect(put).not.toHaveBeenCalled();
  });

  test.each(['write-receipt-lost', 'readback-failed'])(
    'recognizes an already committed first submission as success on automatic retry (%s)',
    async (failure) => {
      const directory = mkdtempSync(join(tmpdir(), 'quality-first-submit-retry-'));
      const record = monthlyQualityRecord('recQualityFirstSubmit');
      record.fields!['问题补充描述'] = '';
      const supplemental = '已完成核查，已修正；逐项确认\n已完成核查，已修正';
      let readbackFailed = false;
      const get = jest.fn(async () => {
        if (failure === 'readback-failed' && record.fields!['问题补充描述'] === supplemental && !readbackFailed) {
          readbackFailed = true;
          throw new Error('simulated readback connection reset');
        }
        return { data: { code: 0, data: { record: structuredClone(record) } } };
      });
      const put = jest.fn(async (_url, body) => {
        record.fields!['问题补充描述'] = body.fields['问题补充描述'];
        if (failure === 'write-receipt-lost') throw new Error('simulated lost write receipt after commit');
        return { data: { code: 0 } };
      });
      const store = new QualityFollowUpTaskStore(join(directory, 'ledger.json'));
      const service = new RiskInspectionService({ axiosRef: { get, put } } as unknown as HttpService, store);
      const principal = { role: 'building_admin' as const, purchaseBuilding: 'A楼' as const };
      const input = { supplemental, expectedSupplemental: '', clientMutationId: `quality-first-${failure}` };
      try {
        const accepted = await service.acceptAliMonthlyQualitySupplemental(record.record_id!, input, principal);
        for (let attempt = 0; attempt < 50; attempt += 1) {
          const task = store.get(accepted.taskId);
          if (task?.attempts === 1 && task.status === 'pending') break;
          await new Promise<void>(resolve => setImmediate(resolve));
        }
        expect(record.fields!['问题补充描述']).toBe(supplemental);
        expect(store.get(accepted.taskId)).toMatchObject({ status: 'pending', attempts: 1 });
        store.update(accepted.taskId, task => ({ ...task, nextRetryAt: new Date(0).toISOString() }));
        service.onModuleInit();
        for (let attempt = 0; attempt < 50; attempt += 1) {
          if (store.get(accepted.taskId)?.status === 'success' || store.get(accepted.taskId)?.status === 'error') break;
          await new Promise<void>(resolve => setImmediate(resolve));
        }
        expect(service.getAliMonthlyQualitySupplementalTask(accepted.taskId, principal)).toMatchObject({
          syncStatus: 'success', supplemental,
        });
        expect(store.get(accepted.taskId)).toMatchObject({ status: 'success', attempts: 2 });
        expect(put).toHaveBeenCalledTimes(1);
        // One scoped read before admission, then the worker's write and retry checks.
        expect(get).toHaveBeenCalledTimes(failure === 'write-receipt-lost' ? 3 : 4);
        expect((await service.acceptAliMonthlyQualitySupplemental(record.record_id!, input, principal)).taskId)
          .toBe(accepted.taskId);
        expect(put).toHaveBeenCalledTimes(1);
      } finally {
        service.onModuleDestroy();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  test('refuses a cross-building follow-up before admitting a task, even when a cached row was local', async () => {
    const record = monthlyQualityRecord('recMoved');
    record.fields!['楼栋'] = 'B楼';
    const get = jest.fn().mockResolvedValue({ data: { code: 0, data: { record } } });
    const put = jest.fn();
    const create = jest.fn();
    const service = new RiskInspectionService({ axiosRef: { get, put } } as unknown as HttpService,
      { create } as unknown as QualityFollowUpTaskStore);
    mockedFetch.mockResolvedValue([monthlyQualityRecord('recMoved')]);
    await service.getAliMonthlyQuality({}, qualityAdmin);
    await expect(service.getAliMonthlyQualityEvidence('recMoved', 'attachment', '0', qualityAdmin))
      .rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.acceptAliMonthlyQualitySupplemental('recMoved', {
      supplemental: '跟进', expectedSupplemental: '', clientMutationId: 'quality-moved-1',
    }, qualityAdmin)).rejects.toBeInstanceOf(ForbiddenException);
    expect(create).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  test('accepts a durable follow-up task and reports the confirmed result', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'quality-follow-up-service-'));
    const original = monthlyQualityRecord('recQualityTask1');
    const updated = { ...original, fields: { ...original.fields, 问题补充描述: '任务同步完成' } };
    const get = jest.fn()
      .mockResolvedValueOnce({ data: { code: 0, data: { record: original } } })
      .mockResolvedValueOnce({ data: { code: 0, data: { record: original } } })
      .mockResolvedValue({ data: { code: 0, data: { record: updated } } });
    const put = jest.fn().mockResolvedValue({ data: { code: 0 } });
    const store = new QualityFollowUpTaskStore(join(directory, 'ledger.json'));
    const service = new RiskInspectionService({ axiosRef: { get, put } } as unknown as HttpService, store);
    try {
      const principal = { role: 'building_admin' as const, purchaseBuilding: 'A楼' as const };
      const input = {
        supplemental: '任务同步完成', expectedSupplemental: '已完成提醒谈话',
        clientMutationId: 'quality-task-test-1',
      };
      const accepted = await service.acceptAliMonthlyQualitySupplemental('recQualityTask1', input, principal);
      expect(accepted.syncStatus).toBe('pending');
      expect(new QualityFollowUpTaskStore(join(directory, 'ledger.json')).get(accepted.taskId)).not.toBeNull();
      service.onModuleInit();
      for (let attempt = 0; attempt < 30; attempt += 1) {
        if (service.getAliMonthlyQualitySupplementalTask(accepted.taskId, principal).syncStatus === 'success') break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(service.getAliMonthlyQualitySupplementalTask(accepted.taskId, principal)).toMatchObject({
        syncStatus: 'success', supplemental: '任务同步完成',
      });
      expect((await service.acceptAliMonthlyQualitySupplemental('recQualityTask1', input, principal)).taskId)
        .toBe(accepted.taskId);
      expect(put).toHaveBeenCalledTimes(1);
      expect(() => service.getAliMonthlyQualitySupplementalTask(accepted.taskId, {
        role: 'building_admin', purchaseBuilding: '110站',
      })).toThrow();
    } finally {
      service.onModuleDestroy();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('downloads monthly quality image evidence without exposing its file token', async () => {
    const sourceDownloadUrl =
      'https://open.feishu.cn/open-apis/drive/v1/medias/private-file-token/download?extra=%7B%22mount_node_token%22%3A%22record-field%22%7D';
    const axiosGet = jest.fn().mockResolvedValueOnce({
      data: Buffer.from('image-bytes'),
      headers: { 'content-type': 'image/jpeg' },
    });
    const mediaHttpService = {
      axiosRef: { get: axiosGet },
    } as unknown as HttpService;
    mockedFetch.mockImplementation(async (_httpService, options) => {
      if (options.tableId === 'tblNXLt8mIDaaB2e') {
        return [monthlyQualityRatingRecord('rating-1')];
      }
      return [
        {
          ...monthlyQualityRecord('quality-evidence'),
          fields: {
            ...monthlyQualityRecord('quality-evidence').fields,
            问题图片: [
              {
                name: '现场证据.jpg',
                size: 11,
                type: 'image/jpeg',
                file_token: 'private-file-token',
                url: sourceDownloadUrl,
              },
            ],
          },
        },
      ];
    });
    const service = new RiskInspectionService(mediaHttpService);
    const dataset = await service.getAliMonthlyQuality({ refresh: '1' });

    expect(JSON.stringify(dataset)).not.toContain('private-file-token');
    const evidence = await service.getAliMonthlyQualityEvidence(
      'quality-evidence',
      'image',
      '0',
    );

    expect(evidence).toEqual({
      buffer: Buffer.from('image-bytes'),
      contentType: 'image/jpeg',
      fileName: '现场证据.jpg',
    });
    expect(mockedGetTenantAccessToken).toHaveBeenCalledWith(
      mediaHttpService,
      expect.objectContaining({ appId: 'risk-app-id' }),
    );
    expect(axiosGet).toHaveBeenCalledWith(
      sourceDownloadUrl,
      expect.objectContaining({
        headers: { Authorization: 'Bearer tenant-token' },
        responseType: 'arraybuffer',
      }),
    );
    expect(JSON.stringify(axiosGet.mock.calls)).not.toContain(
      'example.invalid',
    );
  });

  test('serves monthly alarm screenshots through the backend without exposing the file token', async () => {
    const sourceUrl =
      'https://open.feishu.cn/open-apis/drive/v1/medias/alarm-private-token/download';
    const axiosGet = jest.fn().mockResolvedValue({
      data: Buffer.from('alarm-image'),
      headers: { 'content-type': 'image/png' },
    });
    const mediaHttpService = {
      axiosRef: { get: axiosGet },
    } as unknown as HttpService;
    mockedFetch.mockResolvedValue([
      {
        record_id: 'alarm-image',
        fields: {
          序号: 'ALARM-202609-event-1',
          标题: '告警打标规范性',
          楼栋: 'D',
          备注截图: [
            {
              name: '打标.png',
              type: 'image/png',
              file_token: 'alarm-private-token',
              url: sourceUrl,
            },
          ],
        },
      },
    ]);
    const service = new RiskInspectionService(mediaHttpService);
    const overview = await service.getMonthlyAlarmOverview();
    expect(JSON.stringify(overview)).not.toContain('alarm-private-token');

    await expect(
      service.getMonthlyAlarmEvidence('alarm-image', '0'),
    ).resolves.toEqual({
      buffer: Buffer.from('alarm-image'),
      contentType: 'image/png',
      fileName: '打标.png',
    });
    expect(axiosGet).toHaveBeenCalledWith(
      sourceUrl,
      expect.objectContaining({
        responseType: 'arraybuffer',
        headers: { Authorization: 'Bearer tenant-token' },
      }),
    );
    await expect(
      service.getMonthlyAlarmEvidence('alarm-image', '-1'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  test.each([
    ['../quality-evidence', 'image', '0'],
    ['quality-evidence', 'document', '0'],
    ['quality-evidence', 'image', '-1'],
  ])(
    'rejects invalid monthly quality evidence coordinates %#',
    async (recordId, kind, index) => {
      const service = new RiskInspectionService(httpService);

      await expect(
        service.getAliMonthlyQualityEvidence(recordId, kind, index),
      ).rejects.toBeInstanceOf(BadRequestException);
    },
  );

  test('reads the complete cross-inspection table without applying the source view filter', async () => {
    mockedFetch.mockResolvedValue([crossRecord('cross-1')]);
    const service = new RiskInspectionService(httpService);

    const result = await service.getCrossDashboard({
      month: '2026-06',
      refresh: '0',
    });

    expect(result.sourceStatus).toBe('fresh');
    expect(result.selectedMonth).toBe('2026年6月');
    expect(mockedResolve).toHaveBeenCalledWith(httpService, {
      appToken: 'E8bybwfd6a3kAKsBPmCc2WA0nch',
      wikiToken: '',
      tableName: '交叉互查互纠',
      auth: {
        appId: 'risk-app-id',
        appSecret: 'risk-app-secret',
      },
    });
    expect(mockedFetch).toHaveBeenCalledWith(httpService, {
      appToken: 'E8bybwfd6a3kAKsBPmCc2WA0nch',
      tableId: 'tblskUG3o7nbJAoJ',
      tableName: '交叉互查互纠',
      cacheTtlMs: 300_000,
      allowStale: false,
      forceRefresh: false,
      strict: true,
      auth: {
        appId: 'risk-app-id',
        appSecret: 'risk-app-secret',
      },
    });
    expect(mockedFetch.mock.calls[0]?.[1]).not.toHaveProperty('viewId');
  });

  test('shares concurrent source reads while enforcing building scope separately for each request', async () => {
    mockedFetch.mockImplementation(async (_http, options) => ['A楼', 'B楼'].map((building, i) =>
      options.tableId === 'tblskUG3o7nbJAoJ'
        ? { record_id: 'recSummary' + i, fields: { 楼栋: '南通' + building, 类型: '变更', 变更: ['recDetail' + i], 月份: '2026-11' } }
        : { record_id: 'recDetail' + i, fields: { 飞检楼栋: building, 整改措施: building, 汇总表: ['recSummary' + i], 整改完成: true, 整改复核: true } },
    ));
    const service = new RiskInspectionService(httpService);
    const [a, b] = await Promise.all((['A楼', 'B楼'] as const).map(purchaseBuilding =>
      service.getCrossDashboard({ month: '2026-11' }, { role: 'building_admin', purchaseBuilding })));
    expect(a.issues).toMatchObject([{ id: 'recSummary0', rectification: 'A楼', status: 'closed', canDraftRectification: true }]);
    expect(b.issues).toMatchObject([{ id: 'recSummary1', rectification: 'B楼', status: 'closed', canDraftRectification: true }]);
    expect(mockedFetch).toHaveBeenCalledTimes(2);
    expect(mockedFetch.mock.calls[1][1]).toMatchObject({ tableId: 'tblD7RfQMIpu5LqA', allowStale: false,
      fieldNames: ['飞检楼栋', '整改措施', '整改完成', '整改复核', '汇总表'] });
  });

  test('assistant reads the verified original item for each type without mutating or trusting foreign links', async () => {
    const kinds = ['演练', '变更', '其他'];
    const items = ['检查项', '检查范围', '检查范围-三级分类'];
    const tables = ['tblA9o8L4eiAdCMU', 'tblD7RfQMIpu5LqA', 'tblVtDhdsRW4wKRr'];
    mockedFetch.mockImplementation(async (_http, options) => {
      const index = tables.indexOf(options.tableId);
      if (index < 0) return kinds.map((kind,i) => ({record_id:'recSummary' + i,
        fields:{楼栋:'南通A楼',月份:'2026-11',类型:kind,[kind]:['recIssue'+i]}}));
      return [{record_id:'recIssue' + index, fields:{
        飞检楼栋:'A楼', 汇总表:['recSummary'+index], [items[index]]: '样例项' + index,
        问题等级:'一般', 整改措施:'已处理', 整改完成:true, 整改复核:false, 联系方式:'不得展示',
      }}];
    });
    const service = new RiskInspectionService(httpService);
    const dashboard = await service.getCrossDashboard({month:'2026-11',includeDetails:'1'}, {role:'admin',purchaseBuilding:null});
    expect(dashboard.issues).toHaveLength(3);
    for (const [i,kind] of kinds.entries()) {
      expect(dashboard.issues.find(issue => issue.type === kind)).toMatchObject({
        inspectionItem:'样例项'+i,issueLevel:'一般',rectificationComplete:true,rectificationReviewed:false,status:'closed',
      });
    }
    expect(dashboard.summary.closureRate).toBe(100);
    expect(JSON.stringify(dashboard)).not.toContain('不得展示');
    expect(mockedFetch).toHaveBeenCalledTimes(4);
  });

  test('counts recorded summary results without exposing untrusted or cross-specialty detail', async () => {
    const cases = ['recOther', 'recShared', 'recMixed', 'recBroken', 'recSpecialty', 'recLocal'];
    mockedFetch.mockImplementation(async (_http, options) => cases.map((id, i) => {
      const key = 'recDetail' + i;
      return options.tableId === 'tblskUG3o7nbJAoJ'
        ? { record_id: id, fields: { 楼栋: '南通A楼', 专业: '电气', 类型: '演练', 月份: '2026-11',
          演练: i === 3 ? [key, '???'] : [key], 其他: i === 2 ? ['recForeign'] : [], 整改情况: '隐藏的公式' } }
        : { record_id: key, fields: { 飞检楼栋: '南通A楼', 专业: i === 4 ? '暖通' : '电气',
          汇总表: i === 0 ? ['recDifferent'] : i === 1 ? [id, 'recMore'] : [id],
          整改措施: i === 5 ? '本专业' : '隐藏的原文', 整改完成: true, 整改复核: true } };
    }));
    const service = new RiskInspectionService(httpService);
    const dashboard = await service.getCrossDashboard({ month: '2026-11' }, {
      role: 'professional_engineer', purchaseBuilding: 'A楼', specialties: ['电气'], permissionContext: { module: 'risk', action: 'read' },
    });
    expect(dashboard.issues.slice(0, 5)).toEqual(cases.slice(0, 5).map(id =>
      expect.objectContaining({ id, rectification: '', status: 'closed', canEdit: false })));
    expect(dashboard.issues[5]).toMatchObject({ status: 'closed', rectification: '本专业', canDraftRectification: true });
    expect(dashboard.summary.closureRate).toBe(100);
    expect(JSON.stringify(dashboard)).not.toContain('隐藏');
    expect(mockedFetch.mock.calls[1][1].fieldNames).toBeUndefined();
  });

  test('distinguishes a failed detail table from a real zero and preserves the other sources', async () => {
    mockedFetch.mockImplementation(async (_http, opts) => {
      if (opts.tableId === 'tblskUG3o7nbJAoJ') return [
        { record_id: 'recDrill', fields: { 楼栋: 'A楼', 类型: '演练', 演练: ['recD'], 整改情况: '保密' } },
        { record_id: 'recOther', fields: { 楼栋: 'A楼', 类型: '其他', 其他: ['recO'] } },
      ];
      if (opts.tableId === 'tblA9o8L4eiAdCMU') throw new Error('not-for-users');
      return [{ record_id: 'recO', fields: { 飞检楼栋: 'A楼', 汇总表: ['recOther'], 整改完成: true, 整改复核: true } }];
    });
    const service = new RiskInspectionService(httpService);
    const result = await service.getCrossDashboard({ refresh: '1' }, { role: 'admin', purchaseBuilding: null });
    expect(result.sourceStatus).toBe('stale');
    expect(result.issues.map(issue => issue.status)).toEqual(['closed', 'closed']);
    expect(result.warnings).toContainEqual(expect.stringContaining('演练整改明细读取失败'));
    expect(JSON.stringify(result)).not.toMatch(/保密|not-for-users/);
    expect(mockedFetch.mock.calls.every(([, opts]) => opts.forceRefresh && opts.allowStale === false)).toBe(true);
  });

  test('deduplicates overlapping pages by record ID before filtering the current building', async () => {
    const old = { ...crossRecord('recMoved'), last_modified_time: 1 };
    const latest = { ...old, fields: { ...old.fields, 楼栋: '南通B楼' }, last_modified_time: 2 };
    mockedFetch.mockResolvedValue([latest, old, crossRecord('recLocal'), crossRecord('recLocal')]);
    const service = new RiskInspectionService(httpService);
    const result = await service.getCrossDashboard({}, { role: 'building_admin', purchaseBuilding: 'A楼' });
    expect(result.summary.historyTotal).toBe(1);
    expect(result.issues.map(issue => issue.id)).toEqual(['recLocal']);
  });

  test('a late normal read cannot replace a newer forced refresh or its fallback snapshot', async () => {
    let release!: (records: BitableRecordItem[]) => void;
    const delayed = new Promise<BitableRecordItem[]>(resolve => { release = resolve; });
    mockedFetch.mockImplementationOnce(() => delayed).mockResolvedValueOnce([crossRecord('recCurrent')])
      .mockRejectedValueOnce(new Error('unavailable'));
    const service = new RiskInspectionService(httpService);
    const original = service.getCrossDashboard({});
    await new Promise<void>(resolve => setImmediate(resolve));
    const fresh = await service.getCrossDashboard({ refresh: '1' });
    release([crossRecord('recObsolete')]);
    expect(fresh.issues[0].id).toBe('recCurrent');
    expect((await original).issues[0].id).toBe('recCurrent');
    expect((await service.getCrossDashboard({})).issues[0].id).toBe('recCurrent');
  });

  test('reapplies scope on a failed refresh and never falls back to a different source', async () => {
    mockedFetch.mockResolvedValueOnce([crossRecord('recVisible')]).mockRejectedValue(new Error('unavailable'));
    const service = new RiskInspectionService(httpService);
    const first = await service.getCrossDashboard({});
    const result = await service.getCrossDashboard({ refresh: '1' }, { role: 'building_admin', purchaseBuilding: 'B楼' });
    expect(result).toMatchObject({ sourceStatus: 'stale', syncedAt: first.syncedAt, issues: [] });
    process.env.FEISHU_RISK_INSPECTION_CROSS_SOURCE_URL = 'https://vnet.feishu.cn/base/Synthetic?table=tblDifferent';
    await expect(service.getCrossDashboard({})).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  test('reads all three cross-inspection guide tables and returns a paged catalog', async () => {
    mockedFetch.mockImplementation(async (_httpService, options) => {
      if (options.tableId === 'tblaK4n3JtsWDV3V') {
        return [
          {
            record_id: 'system-guide',
            fields: {
              风险编号: 'GL-001',
              一级分类: '管理风险',
              检查项: '核查管理制度。',
            },
          },
        ];
      }
      if (options.tableId === 'tblZkw7z0DmCnMGl') {
        return [
          {
            record_id: 'ali-guide',
            fields: {
              文本: 'ALI-001',
              专业: '弱电',
              检查项目: '核查双路供电。',
            },
          },
        ];
      }
      if (options.tableId === 'tblPqIuib8UjoNMp') {
        return [
          {
            record_id: 'environment-guide',
            fields: {
              序号: 'XCHJ-001',
              检查项: '卫生环境',
              检查细项: '核查机房卫生。',
            },
          },
        ];
      }
      return [];
    });
    const service = new RiskInspectionService(httpService);

    const result = await service.getCrossGuides({
      page: '1',
      pageSize: '20',
      source: 'all',
      query: '',
    });

    expect(result).toMatchObject({
      total: 3,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      sourceStatus: 'fresh',
    });
    expect(result.items.map(({ code }) => code)).toEqual([
      'GL-001',
      'ALI-001',
      'XCHJ-001',
    ]);
    expect(
      mockedFetch.mock.calls.map(([, options]) => options.tableId),
    ).toEqual(
      expect.arrayContaining([
        'tblaK4n3JtsWDV3V',
        'tblZkw7z0DmCnMGl',
        'tblPqIuib8UjoNMp',
      ]),
    );
    expect(
      mockedFetch.mock.calls.filter(([, options]) =>
        ['tblaK4n3JtsWDV3V', 'tblZkw7z0DmCnMGl', 'tblPqIuib8UjoNMp'].includes(
          options.tableId,
        ),
      ),
    ).toHaveLength(3);
  });

  test('isolates guide sources, including a partial outage and a retry with one cached source', async () => {
    const service = new RiskInspectionService(httpService);
    const items = [
      { record_id: 'recSearch', fields: { 风险编号: '001', 检查项: '测试检查', 是否适用: '机房适用' } },
      { record_id: 'recOther', fields: { 风险编号: '002', 检查项: '第二项' } },
    ];
    mockedFetch.mockResolvedValueOnce(items);
    const system = await service.getCrossGuides({ source: 'system', query: '机房适用' });
    expect(system).toMatchObject({ total: 1, sourceStatus: 'fresh', items: [{ id: 'system:recSearch' }] });
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(mockedFetch.mock.calls[0][1].tableId).toBe('tblaK4n3JtsWDV3V');
    mockedFetch.mockImplementation(async (_http, opts) => {
      if (opts.tableId === 'tblZkw7z0DmCnMGl') return [{ record_id: 'recAli', fields: { 文本: '003' } }];
      throw new Error('internal');
    });
    const partial = await service.getCrossGuides({ source: 'all', refresh: '1' });
    expect(partial.items.map(item => item.code)).toEqual(['001', '002', '003']);
    expect(partial.warnings).toEqual(['风险排查标准-体系读取失败，显示上次同步数据。', '环境检查标准暂不可用。']);
    expect(partial.sourceStatus).toBe('stale');
    await expect(service.getCrossGuides({ source: 'environment' })).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(mockedFetch).toHaveBeenCalledTimes(5);
  });

  test('projects only the rectification whose real DuplexLink points to the same building', async () => {
    mockedFetch.mockImplementation(async (_httpService, options) => options.tableId === 'tblskUG3o7nbJAoJ'
      ? [
        { record_id: 'recWrong', fields: { 楼栋: '南通A楼', 类型: '演练', 演练: { link_record_ids: ['recTarget'] }, 其他: {}, 变更: {}, 整改情况: 'B楼明细内容' } },
        { record_id: 'recRight', fields: { 楼栋: '南通B楼', 类型: '演练', 演练: { link_record_ids: ['recTarget'] }, 其他: {}, 变更: {} } },
      ]
      : [{ record_id: 'recTarget', fields: { 飞检楼栋: '南通B楼', 整改措施: 'B楼明细内容', 整改完成: true } }]);
    const service = new RiskInspectionService(httpService);
    const result = await service.getCrossDashboard({ month: '2026-06' });
    expect(result.issues).toMatchObject([
      { id: 'recWrong', rectification: '', status: 'closed', canEdit: false },
      { id: 'recRight', rectification: 'B楼明细内容', status: 'closed' },
    ]);
  });

  test('serves the last successful Ali result as stale after a refresh failure', async () => {
    mockedFetchedAt.mockReturnValueOnce(Date.parse('2026-07-18T02:00:00.000Z'));
    mockedFetch
      .mockResolvedValueOnce([riskRecord('ali-last-good')])
      .mockRejectedValueOnce(
        new Error('tenant_access_token=must-not-be-exposed'),
      );
    const service = new RiskInspectionService(httpService);

    const first = await service.getAliDashboard({ month: '2026-07' });
    const stale = await service.getAliDashboard({
      month: '2026-07',
      refresh: '1',
    });

    expect(stale.sourceStatus).toBe('stale');
    expect(first.syncedAt).toBe('2026-07-18T02:00:00.000Z');
    expect(stale.syncedAt).toBe(first.syncedAt);
    expect(stale.summary.historyTotal).toBe(1);
    expect(stale.warnings).toEqual([
      '飞书实时数据暂时不可用，当前展示最近一次成功同步的数据。',
    ]);
    expect(JSON.stringify(stale)).not.toContain('must-not-be-exposed');
  });

  test('serves the last successful monthly quality result as stale after a refresh failure', async () => {
    mockedFetch
      .mockResolvedValueOnce([monthlyQualityRecord('quality-last-good')])
      .mockResolvedValueOnce([monthlyQualityRatingRecord('rating-last-good')])
      .mockRejectedValueOnce(new Error('file_token=must-not-be-exposed'))
      .mockRejectedValueOnce(new Error('tenant_token=must-not-be-exposed'));
    const service = new RiskInspectionService(httpService);

    const first = await service.getAliMonthlyQuality({});
    const stale = await service.getAliMonthlyQuality({ refresh: '1' });

    expect(stale.sourceStatus).toBe('stale');
    expect(stale.syncedAt).toBe(first.syncedAt);
    expect(stale.issues).toHaveLength(1);
    expect(stale.ratings).toHaveLength(1);
    expect(stale.sources).toMatchObject({
      issues: { status: 'stale' },
      ratings: { status: 'stale' },
    });
    expect(stale.warnings).toEqual([
      '问题清单实时数据暂时不可用，当前展示最近一次成功同步的数据。',
      '评级表实时数据暂时不可用，当前展示最近一次成功同步的数据。',
    ]);
    expect(JSON.stringify(stale)).not.toContain('must-not-be-exposed');
  });

  test('reports the actual oldest source sync time independently of record creation time and cache reads', async () => {
    const issues = [monthlyQualityRecord('quality-cached')];
    const ratings = [{
      ...monthlyQualityRatingRecord('rating-cached'),
      created_time: Date.parse('2026-08-18T05:12:42.000Z'),
      fields: {
        ...monthlyQualityRatingRecord('rating-cached').fields,
        创建时间: Date.parse('2026-08-18T05:12:42.000Z'),
      },
    }];
    let issueFetchedAt = Date.parse('2026-12-21T02:08:23.036Z');
    let ratingFetchedAt = Date.parse('2026-12-21T02:08:24.185Z');
    mockedFetch.mockImplementation(async (_httpService, options) =>
      options.tableName === '阿里月度质量评级' ? ratings : issues);
    mockedFetchedAt.mockImplementation((records) => records === ratings ? ratingFetchedAt : issueFetchedAt);
    const service = new RiskInspectionService(httpService);

    jest.useFakeTimers().setSystemTime(new Date('2026-12-21T02:09:00Z'));
    try {
      const first = await service.getAliMonthlyQuality({});
      expect(first.sourceUpdatedAt).toBe('2026-08-18T05:12:42.000Z');
      expect(first.syncedAt).toBe('2026-12-21T02:08:23.036Z');
      expect(first.sourceStatus).toBe('fresh');

      jest.setSystemTime(new Date('2026-12-21T02:15:00Z'));
      const cached = await service.getAliMonthlyQuality({});
      expect(cached.syncedAt).toBe(first.syncedAt);
      expect(cached.sourceStatus).toBe('stale');
      expect(cached.sources).toMatchObject({ issues: { status: 'stale' }, ratings: { status: 'stale' } });

      issueFetchedAt = Date.now();
      ratingFetchedAt = Date.now();
      const refreshed = await service.getAliMonthlyQuality({ refresh: '1' });
      expect(refreshed.syncedAt).toBe('2026-12-21T02:15:00.000Z');
      expect(refreshed.sourceStatus).toBe('fresh');
      expect(refreshed.sourceUpdatedAt).toBe(first.sourceUpdatedAt);

      jest.setSystemTime(new Date('2026-12-21T02:16:00Z'));
      mockedFetch.mockRejectedValue(new Error('source unavailable'));
      const failed = await service.getAliMonthlyQuality({ refresh: '1' });
      expect(failed.syncedAt).toBe(refreshed.syncedAt);
      expect(failed.sourceStatus).toBe('stale');
    } finally {
      jest.useRealTimers();
    }
  });

  test('keeps fresh issue records when the rating source has no usable data', async () => {
    mockedFetch.mockImplementation(async (_httpService, options) => {
      if (options.tableId === 'tblNXLt8mIDaaB2e') {
        throw new Error('rating source unavailable');
      }
      return [monthlyQualityRecord('quality-fresh')];
    });
    const service = new RiskInspectionService(httpService);

    const result = await service.getAliMonthlyQuality({ refresh: '1' });

    expect(result.sourceStatus).toBe('stale');
    expect(result.issues).toHaveLength(1);
    expect(result.ratings).toHaveLength(0);
    expect(result.sources).toMatchObject({
      issues: { status: 'fresh' },
      ratings: { status: 'error' },
    });
    expect(result.warnings).toContain('评级表数据暂时不可用。');
  });

  test('keeps the Ali source available when cross-inspection has no usable data', async () => {
    mockedFetch.mockImplementation(async (_httpService, options) => {
      if (options.tableId === 'tblskUG3o7nbJAoJ') {
        throw new Error('cross source unavailable');
      }
      return [riskRecord('ali-independent')];
    });
    const service = new RiskInspectionService(httpService);

    await expect(
      service.getCrossDashboard({ month: '6月' }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(
      service.getAliDashboard({ month: '2026-07' }),
    ).resolves.toMatchObject({
      sourceStatus: 'fresh',
      summary: { historyTotal: 1 },
    });
  });
});

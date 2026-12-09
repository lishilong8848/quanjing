import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HttpService } from '@nestjs/axios';
import { AttendanceCorrectionService } from './attendance-correction.service';
import { AttendanceCorrectionStore } from './attendance-correction.store';
import { DingTalkCorrectionGateway, NativeApprovalListOverflow } from './dingtalk-correction.gateway';

jest.mock('../../common/hotfix-runtime-activation', () => ({ currentHotfixActivation: () => ({ isAcceptingNewWork: () => true }) }));
jest.mock('../duty-schedule/dingtalk-api-budget', () => ({
  ...jest.requireActual('../duty-schedule/dingtalk-api-budget'), reserveDingTalkApiCalls: jest.fn(),
}));

const min = 60_000;
const round = 120 * min;
const base = Date.parse('2034-10-15T01:00:00.000Z');
const target = base + 20 * min;
const template = 'PROC-native-overflow-fixture';
const owner = { accountId: 'fixture-owner', name: '测试申请人', dingId: 'ding-fixture-worker', openId: 'ou_overflow_owner', approvers: ['fixture-approver'] };
const approver = { accountId: 'fixture-approver', name: '测试审批人', dingId: 'ding-fixture-approver', openId: 'ou_overflow_approver', approvers: [] };
type Synthetic = { id: string; created: number; pending?: boolean; template?: string; noMapping?: boolean; status?: string };
type ListQuery = { processCode: string; startTime: number; endTime: number; nextToken: number; maxResults: number };

describe('bounded DingTalk native correction discovery', () => {
  let directory: string;
  let previousEnv: NodeJS.ProcessEnv;
  let ledger: AttendanceCorrectionStore;
  let service: AttendanceCorrectionService;
  let gateway: DingTalkCorrectionGateway;
  let rows: Synthetic[];
  let queries: ListQuery[];
  let details: string[];
  let scope: jest.SpyInstance;

  function boot() {
    ledger = new AttendanceCorrectionStore();
    scope = jest.spyOn(ledger, 'reserveNativeScan');
    const http = { axiosRef: { request: jest.fn(async (req: { url: string; data?: ListQuery; params?: { processInstanceId?: string } }) => {
      if (req.url.endsWith('/oauth2/accessToken')) return { data: { accessToken: 'synthetic-token', expireIn: 7200 } };
      if (req.url.endsWith('/instanceIds/query')) {
        const query = req.data!;
        queries.push(query);
        const selected = rows.filter(row => (row.template ?? template) === query.processCode && row.created >= query.startTime && row.created <= query.endTime);
        const end = query.nextToken + query.maxResults;
        const page = selected.slice(query.nextToken, end);
        return { data: { success: true, result: { list: page.map(row => row.id), nextToken: end < selected.length ? end : 0 } } };
      }
      const id = req.params?.processInstanceId;
      if (!req.url.endsWith('/processInstances') || !id) throw Error('意外的外部请求');
      details.push(id);
      const row = rows.find(entry => entry.id === id)!;
      return { data: { success: true, result: {
        // Mimic the real omission; after restart this must be recovered from the persisted list proof.
        originatorUserId: row.noMapping ? 'ding-fixture-unbound' : owner.dingId, createTime: row.created,
        status: row.status ?? (row.pending ? 'RUNNING' : 'COMPLETED'), result: row.pending ? '' : 'agree',
        tasks: row.pending && !row.noMapping ? [{ taskId: 17001, userId: approver.dingId, taskStatus: 'RUNNING' }] : [],
      } } };
    }) } };
    gateway = new DingTalkCorrectionGateway(http as unknown as HttpService);
    service = new AttendanceCorrectionService(ledger, gateway, {} as never, {} as never);
  }

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(target);
    directory = mkdtempSync(join(tmpdir(), 'panorama-native-list-overflow-'));
    previousEnv = process.env;
    process.env = { ...previousEnv,
      ATTENDANCE_CORRECTION_DB_PATH: join(directory, 'test.sqlite'), ATTENDANCE_CORRECTION_ENABLED: '1',
      ATTENDANCE_CORRECTION_NATIVE_READ: '1', ATTENDANCE_CORRECTION_NATIVE_APPROVAL: '1', ATTENDANCE_CORRECTION_FEISHU_CARDS: '0',
      ATTENDANCE_CORRECTION_NATIVE_SINCE: '2034-10-15T01:00:00Z', ATTENDANCE_CORRECTION_NATIVE_PROCESS_CODE: template,
      ATTENDANCE_CORRECTION_NATIVE_SYNC_MINUTES: '120', ATTENDANCE_CORRECTION_MEMBERS_JSON: JSON.stringify([owner, approver]),
      DINGTALK_CORRECTION_WORKFLOW_CLIENT_ID: 'fixture-workflow-app', DINGTALK_CORRECTION_WORKFLOW_CLIENT_SECRET: 'fixture-workflow-secret',
    };
    rows = []; queries = []; details = [];
    boot();
  });

  afterEach(() => {
    ledger.onModuleDestroy();
    process.env = previousEnv;
    jest.useRealTimers();
    rmSync(directory, { recursive: true, force: true });
  });

  async function scan(after = 0) {
    jest.setSystemTime(Date.now() + after);
    await service.drain();
    await service.waitForNativeDiscovery();
  }

  it('narrows a >200 list across rounds, resumes a proven queue after restart and covers both sides of a narrow split', async () => {
    rows = Array.from({ length: 206 }, (_, k) => ({ id: `synthetic-native-${k}`, created: base + (k + 1) * 2400, pending: k === 36 || k === 205 }));
    rows.push({ id: 'isolate-other-template', created: base + 1_000, template: 'PROC-other-fixture' });
    await expect(gateway.listNativeApprovalIds(template, base, target)).rejects.toBeInstanceOf(NativeApprovalListOverflow);
    expect(queries).toHaveLength(10);
    queries.length = 0;
    await scan();
    const scanScope = String(scope.mock.calls[0][0]);
    expect(queries).toHaveLength(10);
    expect(ledger.nativeScan(scanScope).checkedThrough).toBe(0);
    expect(ledger.nativeScanSlice(scanScope)).toMatchObject({ from: base, through: base + 10 * min, target });
    expect(details).toHaveLength(0);
    await scan(round);
    expect(queries).toHaveLength(20);
    expect(ledger.nativeScanSlice(scanScope)).toMatchObject({ from: base, through: base + 5 * min, target });
    await scan(round);
    expect(details).toHaveLength(12);
    expect(ledger.nativeScanSlice(scanScope)?.pending?.length).toBeGreaterThan(12);
    expect(ledger.nativeScanSlice(scanScope)?.credentialFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(ledger.nativeScan(scanScope).checkedThrough).toBe(0);
    const beforeResume = queries.length;
    ledger.onModuleDestroy();
    boot();
    await scan(round);
    expect(queries).toHaveLength(beforeResume);
    expect(details).toHaveLength(24);

    // Let the regular schedule, not an extra accelerated loop in the worker, drain the entire window.
    for (let i = 0; i < 40 && ledger.nativeScan(scanScope).checkedThrough < target; i++) {
      const listCount = queries.filter(query => query.nextToken === 0).length;
      await scan(round);
      expect(queries.filter(query => query.nextToken === 0).length - listCount).toBeLessThanOrEqual(1);
    }
    expect(ledger.nativeScan(scanScope).checkedThrough).toBe(target);
    expect(ledger.nativeScanSlice(scanScope)).toBeUndefined();
    expect(new Set(details)).toEqual(new Set(rows.filter(row => row.template !== 'PROC-other-fixture').map(row => row.id)));
    expect(ledger.native('synthetic-native-36')).toMatchObject({ source: 'dingtalk', status: 'pending' });
    expect(ledger.native('synthetic-native-205')).toMatchObject({ source: 'dingtalk', status: 'pending' });
    const scanned = queries.filter(query => query.nextToken === 0);
    expect(scanned).toHaveLength(6);
    expect(scanned.slice(2).map(query => query.startTime)).toEqual([base, base + 5 * min, base + 10 * min, base + 15 * min]);
  });

  it('uses the original normal quota and re-reads a cached slice only when its workflow credential has changed', async () => {
    rows = [{ id: 'one-normal-native', created: target - min, pending: true }];
    await scan();
    const scanScope = String(scope.mock.calls[0][0]);
    expect(ledger.nativeScan(scanScope).checkedThrough).toBe(target);
    expect(ledger.nativeScanSlice(scanScope)).toBeUndefined();
    expect(queries).toHaveLength(1);
    expect(details).toEqual(['one-normal-native']);
    rows.push(...Array.from({ length: 20 }, (_, k) => ({ id: `rotate-native-${k}`, created: target + (k + 1) * min, pending: k === 19 })));
    await scan(round);
    const held = ledger.nativeScanSlice(scanScope)!;
    expect(held.pending).toHaveLength(8);
    process.env.DINGTALK_CORRECTION_WORKFLOW_CLIENT_SECRET = 'fixture-rotated-workflow-secret';
    ledger.onModuleDestroy();
    boot();
    await scan(round);
    expect(queries.at(-1)).toMatchObject({ startTime: held.from, endTime: held.through, nextToken: 20 });
    expect(ledger.native('rotate-native-19')).toMatchObject({ source: 'dingtalk', status: 'pending' });
    expect(ledger.nativeScan(scanScope).checkedThrough).toBe(target + round);
    expect(ledger.nativeScanSlice(scanScope)).toBeUndefined();
  });

  it('does not skip unqueried dates when the rolling 48-hour horizon moves ahead of a stalled slice', async () => {
    rows = Array.from({ length: 13 }, (_, k) => ({ id: `delay-native-${k}`, created: base + (k + 1) * min }));
    rows.push({ id: 'bridge-native', created: target + min, pending: true });
    await scan();
    const scanScope = String(scope.mock.calls[0][0]);
    expect(ledger.nativeScanSlice(scanScope)?.pending).toEqual(['delay-native-12']);
    await scan(50 * 3_600_000);
    expect(ledger.nativeScan(scanScope).checkedThrough).toBe(target);
    expect(ledger.nativeScanSlice(scanScope)).toMatchObject({ from: target, through: target + 48 * 3_600_000, enrollment: base });
    expect(ledger.native('bridge-native')).toBeUndefined();
    await scan(round);
    expect(ledger.native('bridge-native')).toMatchObject({ source: 'dingtalk', status: 'pending' });
    expect(queries.at(-1)?.startTime).toBe(target);
  });

  it('continues known/deferred details during overflow and keeps an anchored unknown status deferred', async () => {
    const deferred: Synthetic = { id: 'unbound-deferred', created: target - min, pending: true, noMapping: true };
    rows = [{ id: 'known-pending', created: target - 2 * min, pending: true }, deferred];
    await scan();
    const scanScope = String(scope.mock.calls[0][0]);
    expect(ledger.hasNativeDeferred(scanScope, deferred.id)).toBe(true);
    deferred.status = 'SUSPENDED';
    rows.push(...Array.from({ length: 205 }, (_, k) => ({ id: `new-flood-${k}`, created: target + (k + 1) * 1000 })));
    const listPages = queries.length;
    details.length = 0;
    await scan(6 * 3_600_000);
    expect(queries.length - listPages).toBe(10);
    expect(details.sort()).toEqual([deferred.id, 'known-pending'].sort());
    expect(ledger.nativeScan(scanScope).checkedThrough).toBe(target);
    expect(ledger.hasNativeDeferred(scanScope, deferred.id)).toBe(true);
    expect(ledger.dueNativeDeferred(scanScope, 8, Date.now())).toHaveLength(0);
  });
});

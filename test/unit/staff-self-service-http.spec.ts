import type { INestApplication } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { AccessPrincipal } from '../../shared/access-control.interface';
import { ATTENDANCE_CORRECTION_SELF_SERVICE_PAGE } from '../../shared/staff-self-service-access';
import { IMMERSIVE_SANDBOX_PAGE } from '../../shared/immersive-sandbox';
import { UnifiedAccessController } from '../../server/common/access/unified-access.controller';
import { UnifiedAccessGuard } from '../../server/common/access/unified-access.guard';
import { UnifiedAccessService } from '../../server/common/access/unified-access.service';
import { FeishuAccessService } from '../../server/common/access/feishu-access.service';
import { AttendanceCorrectionController } from '../../server/modules/attendance-correction/attendance-correction.controller';
import { AttendanceCorrectionService, shanghaiDate } from '../../server/modules/attendance-correction/attendance-correction.service';
import { AttendanceCorrectionStore } from '../../server/modules/attendance-correction/attendance-correction.store';

jest.mock('../../server/common/hotfix-runtime-activation', () => ({
  currentHotfixActivation: () => ({ isAcceptingNewWork: () => true }),
  runHotfixInitialization: () => Promise.resolve(),
  cancelHotfixInitialization: () => Promise.resolve(),
}));

const member = (letter: string, name: string, approvers: string[] = []) => ({
  accountId: 'feishu-' + letter.repeat(64), openId: 'ou_isolated_' + letter,
  dingId: 'synthetic-ding-' + letter, name, approvers,
});
const reviewer = member('b', '合成楼栋审批人');
const applicant = member('a', '合成员工', [reviewer.accountId]);
const other = member('c', '合成他人');
const historicalLocal = { ...member('f', '历史已登记本地账号'), accountId: 'local-editor-all' };
const portal = '/api/attendance/corrections';
const signed = (accountId: string): AccessPrincipal => ({
  role: 'guest', purchaseBuilding: null, accountId, authorizationVersion: 1,
  effectiveAuthorization: { mode: 'independent', baseline: { nativeRole: null, pages: [], rules: [] },
    overrides: { allowPages: [], denyPages: [], rules: [] } },
});
const approved = signed(applicant.accountId);
const actors: Record<string, AccessPrincipal> = {
  applicant: approved, other: { accountId: other.accountId, role: 'site_member', purchaseBuilding: null, authorizationVersion: 1 },
  reviewer: signed(reviewer.accountId),
  historicalLocal: { role: 'editor', purchaseBuilding: null, accountId: historicalLocal.accountId, authorizationVersion: 1 },
  unbound: signed(member('d', '未映射').accountId),
  visitor: { role: 'guest', purchaseBuilding: null, accountId: member('e', '访客').accountId },
  shared: { role: 'site_member', purchaseBuilding: null, accountId: 'local-site_member-all', authorizationVersion: 1 },
  explicitDeny: { ...approved, effectiveAuthorization: { ...approved.effectiveAuthorization!,
    overrides: { allowPages: [], denyPages: [ATTENDANCE_CORRECTION_SELF_SERVICE_PAGE, IMMERSIVE_SANDBOX_PAGE], rules: [] } } },
  firstLogin: { ...approved, requiresPasswordChange: true },
  impersonating: { ...approved, impersonation: { actorAccountId: 'local-admin-all', actorName: '管理员', targetName: '申请人', expiresAt: Date.now() + 60_000 } },
};

describe('staff self-service with real HTTP guard, correction controller, and isolated storage', () => {
  let app: INestApplication | undefined, url: string, dir: string, ownership: string, saved: NodeJS.ProcessEnv;
  let accessControlEnabled = true;
  const identity = (token: string) => ({
    principal: actors[token] || { role: 'guest', purchaseBuilding: null },
    principalFingerprint: actors[token] ? 'synthetic-signed-' + token : null,
    expiresAt: actors[token] ? Date.now() + 60_000 : null,
  });
  const access = {
    cookieName: 'self_service_fixture',
    isAccessControlEnabled: () => accessControlEnabled,
    readSessionIdentity: identity, renew: (token: string) => actors[token] ? identity(token) : null,
    impersonationReturnContext: () => undefined,
    pagePermissions: () => ({ paths: [], revision: 1, configured: true }),
  };
  beforeAll(async () => {
    saved = { ...process.env };
    dir = mkdtempSync(join(realpathSync(tmpdir()), 'nt-staff-self-service-http-'));
    ownership = randomUUID();
    writeFileSync(join(dir, '.owner'), ownership, { flag: 'wx' });
    Object.assign(process.env, {
      FEISHU_APP_ID: 'cli_isolated_staff_test',
      ATTENDANCE_CORRECTION_DB_PATH: join(dir, 'attendance.sqlite'),
      ATTENDANCE_CORRECTION_ENABLED: '1', ATTENDANCE_CORRECTION_FEISHU_CARDS: '0',
      ATTENDANCE_CORRECTION_NATIVE_READ: '0', ATTENDANCE_CORRECTION_DINGTALK_TODO: '0',
      ATTENDANCE_CORRECTION_APPROVER_ROUTING_JSON: '',
      ATTENDANCE_CORRECTION_MEMBERS_JSON: JSON.stringify([applicant, reviewer, other, historicalLocal]),
    });
    delete process.env.CLIENT_BASE_PATH;
    const ledger = new AttendanceCorrectionStore();
    const service = new AttendanceCorrectionService(ledger, {} as never, {} as never);
    // This suite tests ingress, ownership and admission without sending the isolated record to external services.
    jest.spyOn(service as unknown as { wake(): void }, 'wake').mockImplementation(() => undefined);
    const tested = await Test.createTestingModule({
      controllers: [AttendanceCorrectionController, UnifiedAccessController],
      providers: [
        { provide: AttendanceCorrectionStore, useValue: ledger },
        { provide: AttendanceCorrectionService, useValue: service },
        { provide: UnifiedAccessService, useValue: access },
        { provide: FeishuAccessService, useValue: {} },
        { provide: APP_GUARD, useFactory: (reflector: Reflector) => new UnifiedAccessGuard(reflector, access as never), inject: [Reflector] },
      ],
    }).compile();
    app = tested.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl();
    process.env.ATTENDANCE_CORRECTION_PORTAL_ORIGIN = url;
  });
  afterAll(async () => {
    await app?.close();
    process.env = saved;
    if (dirname(resolve(dir)).toLowerCase() !== realpathSync(tmpdir()).toLowerCase() ||
        readFileSync(join(dir, '.owner'), 'utf8') !== ownership) throw new Error('fixture ownership mismatch');
    rmSync(dir, { recursive: true, force: false });
  });
  const call = (path: string, actor?: string, data?: object, origin = url) => fetch(url + path, {
    ...(data !== undefined && { method: 'POST', body: JSON.stringify(data) }),
    headers: { ...(actor && { Cookie: 'self_service_fixture=' + actor }), ...(data !== undefined && { Origin: origin, 'Content-Type': 'application/json' }) },
  });

  it('lists two default entry points for managed staff independent of template or native role, with personal denials preserved', async () => {
    for (const account of ['applicant', 'other', 'historicalLocal']) {
      const reply = await (await call('/api/access/session', account)).json();
      expect(reply.pagePaths).toEqual(expect.arrayContaining([IMMERSIVE_SANDBOX_PAGE, ATTENDANCE_CORRECTION_SELF_SERVICE_PAGE]));
      expect(reply.pagePaths).not.toContain('/monthly-schedule');
    }
    const shared = await (await call('/api/access/session', 'shared')).json();
    expect(shared.pagePaths).toContain(IMMERSIVE_SANDBOX_PAGE);
    expect(shared.pagePaths).not.toContain(ATTENDANCE_CORRECTION_SELF_SERVICE_PAGE);
    for (const account of [undefined, 'visitor', 'explicitDeny']) {
      const response = await call('/api/access/session', account);
      expect(response.status).toBe(200);
      const reply = await response.json();
      expect(reply.pagePaths).not.toContain(IMMERSIVE_SANDBOX_PAGE);
      expect(reply.pagePaths).not.toContain(ATTENDANCE_CORRECTION_SELF_SERVICE_PAGE);
    }
  });

  it('admits a verified caller and their own record, without exposing another person or opening approval, sync or cross-origin writes', async () => {
    for (const actor of [undefined, 'visitor', 'shared', 'explicitDeny', 'firstLogin', 'impersonating']) {
      expect((await call(portal, actor)).status).toBe(403);
    }
    expect(await (await call(portal, 'unbound')).json()).toMatchObject({ message: '当前账号未开通补卡' });
    const workDate = shanghaiDate(Date.now() - 86_400_000);
    const draft = { clientMutationId: randomUUID(), workDate, actualAt: workDate + 'T09:05', pointId: 'synthetic-punch-1', reason: '隔离测试' };
    expect((await call(portal, 'applicant', draft, 'https://unrelated.invalid')).status).toBe(403);
    const created = await call(portal, 'applicant', draft);
    expect(created.status).toBe(202);
    const { record } = await created.json();
    expect(record).toMatchObject({ isMine: true, canApprove: false });
    expect(await (await call(portal, 'applicant')).json()).toMatchObject({ records: [{ id: record.id, isMine: true }] });
    expect(await (await call(portal, 'other')).json()).toMatchObject({ records: [] });
    expect(await (await call(portal, 'historicalLocal')).json()).toMatchObject({ enabled: true, records: [] });
    expect((await call(portal + '/' + record.id, 'other')).status).toBe(404);
    expect((await call(portal + '/' + record.id + '/evidence/0', 'other')).status).toBe(404);
    expect((await call(portal + '/' + record.id + '/decision', 'applicant', { clientMutationId: randomUUID(), revision: record.revision, decision: 'approve' })).status).toBe(403);
    expect((await call(portal + '/native-sync', 'applicant', {})).status).toBe(403);
    expect((await call(portal + '/' + record.id, 'reviewer')).status).toBe(200);
    accessControlEnabled = false;
    try { expect((await call(portal, 'applicant')).status).toBe(403); }
    finally { accessControlEnabled = true; }
  });
});

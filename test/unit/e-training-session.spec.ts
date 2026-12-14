import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { ManagedAccount } from '../../shared/access-configuration.interface';
import { AccessConfigurationService } from '../../server/common/access/access-configuration.service';
import { feishuIdentityFingerprint } from '../../server/common/access/feishu-access-approved-grants';
import { UnifiedAccessService } from '../../server/common/access/unified-access.service';
import { signTrainingSession } from '../../server/modules/immersive-sandbox/training-session';

const appId = 'cli_training_fixture';
const path = '/fixture/e-training/access';
const appSecret = randomBytes(32).toString('hex');
const staff = { openId: 'ou_training_test', name: '隔离员工', inactive: false };
const hash = feishuIdentityFingerprint(appId, staff.openId);
const feishu: ManagedAccount = { id: 'feishu-' + hash, kind: 'feishu', name: staff.name, role: 'admin',
  version: 1, source: 'configuration', appId, identityHash: hash, openId: staff.openId,
  building: null, enabled: true, deleted: false };
const local = { id: 'local-admin-all', kind: 'local', role: 'admin', name: '隔离管理员',
  source: 'configuration', version: 1, enabled: true, deleted: false, building: null,
  passwordHash: ['scrypt', randomBytes(16).toString('base64'), randomBytes(32).toString('base64')].join('$') } as const;

// Use the platform's real token creation, validation, account projection and aliases with an in-memory store.
function fixture(...rows: ManagedAccount[]) {
  const accounts = Object.fromEntries(rows.map(row => [row.id, { ...row }]));
  const state = { accounts, revision: 1, schemaVersion: 1, audit: [], cardRules: {}, rolePageRules: {} };
  const config: AccessConfigurationService = Object.assign(Object.create(AccessConfigurationService.prototype), {
    defaults: {}, store: { read: () => state }, sessionRevocationDirectory: () => undefined,
  });
  const access = new UnifiedAccessService(config);
  const source = { appId, personnelComplete: true, snapshotAt: Date.now(), employees: [{ ...staff }] };
  const directory = { read: jest.fn(async () => source) };
  const cookie = (id = rows[0].id) => {
    const current = config.currentPrincipal(id, 1)!;
    return 'vnet_access_session=' + access.issueTrustedSession(current as never).token;
  };
  const sign = (header: string) => signTrainingSession(header, 'GET', path, access, config, directory as never);
  return { accounts, access, cookie, directory, sign, source };
}

describe('E training login reuse', () => {
  const env = process.env;
  beforeEach(() => {
    process.env = { NODE_ENV: 'test', FEISHU_APP_ID: appId, FEISHU_APP_SECRET: appSecret,
      LOCAL_ACCESS_SESSION_SECRET: randomBytes(32).toString('base64'), LOCAL_ACCESS_CONTROL_ENABLED: 'true' };
  });
  afterEach(() => { process.env = env; jest.restoreAllMocks(); });
  it('signs exactly the application, time, method, full mount and encoded identity expected by the gateway', async () => {
    const { sign, cookie, directory } = fixture(feishu);
    const signed = (await sign('__Host-' + cookie()))!;
    expect(signed.signature).toBe(createHmac('sha256', appSecret)
      .update(['etraining-session-v1', signed.time, 'GET', path, signed.identity].join('\n')).digest('hex'));
    expect(signed.identity).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(JSON.parse(Buffer.from(signed.identity, 'base64url').toString())).toEqual({ uid: staff.openId, name: staff.name, admin: true });
    expect(directory.read).not.toHaveBeenCalled();
  });
  it.each([local, { ...feishu, openId: undefined }])('allows a verified global $kind admin without any directory lookup', async row => {
    const { sign, cookie, directory } = fixture(row);
    const signed = (await sign(cookie()))!;
    expect(JSON.parse(Buffer.from(signed.identity, 'base64url').toString())).toEqual({
      uid: 'local_' + createHash('sha256').update(row.id).digest('hex'), name: row.name, admin: true,
    });
    expect(directory.read).not.toHaveBeenCalled();
  });
  it.each(['editor', 'purchase_admin', 'construction_admin'] as const)('never promotes %s to global admin', async role => {
    const { sign, cookie } = fixture({ ...feishu, role });
    const signed = (await sign(cookie()))!;
    expect(JSON.parse(Buffer.from(signed.identity, 'base64url').toString())).toMatchObject({ uid: staff.openId, admin: false });
  });
  it('requires a unique same-app in-service fingerprint for a regular account missing its open ID', async () => {
    const { sign, source, cookie } = fixture({ ...feishu, role: 'editor', openId: undefined });
    const header = cookie();
    const signed = (await sign(header))!;
    expect(JSON.parse(Buffer.from(signed.identity, 'base64url').toString())).toMatchObject({ uid: staff.openId, admin: false });
    for (const employees of [[], [{ ...staff, inactive: true }], [staff, staff], [{ ...staff, openId: 'ou_other' }]]) {
      source.employees = employees;
      expect(await sign(header)).toBeUndefined();
    }
    Object.assign(source, { employees: [staff], appId: 'cli_other' });
    expect(await sign(header)).toBeUndefined();
    Object.assign(source, { appId, personnelComplete: false });
    expect(await sign(header)).toBeUndefined();
    Object.assign(source, { personnelComplete: true, snapshotAt: Date.now() - 310_000 });
    expect(await sign(header)).toBeUndefined();
  });
  it('revalidates the portal after awaiting the personnel lookup', async () => {
    const { sign, cookie, directory, source, accounts } = fixture({ ...feishu, role: 'editor', openId: undefined });
    const header = cookie();
    directory.read.mockImplementationOnce(async () => { accounts[feishu.id].enabled = false; return source; });
    expect(await sign(header)).toBeUndefined();
  });
  it('checks the bound personal account without inheriting the role of its alias', async () => {
    const employee = { ...local, name: '员工', id: 'personnel-fixture', role: 'editor', loginMethod: 'personnel-password',
      personnelAppId: appId, personnelActive: true } as const;
    const { sign, cookie, accounts } = fixture(employee, { ...feishu, siteMember: true, personnelIdentity: employee.id });
    const header = cookie();
    const signed = (await sign(header))!;
    expect(JSON.parse(Buffer.from(signed.identity, 'base64url').toString())).toMatchObject({ uid: staff.openId, admin: false });
    accounts[feishu.id].personnelIdentity = 'other';
    expect(await sign(header)).toBeUndefined();
  });
  it('rejects a shared non-admin account, even with a matching name', async () => {
    const { sign, cookie } = fixture({ ...local, id: 'local-editor-all', name: staff.name, role: 'editor' }, feishu);
    expect(await sign(cookie())).toBeUndefined();
  });
  it('uses the current account per request when the browser switches between a local admin and a Feishu employee', async () => {
    const { sign, cookie } = fixture(local, { ...feishu, role: 'editor' });
    const first = cookie(local.id), second = cookie(feishu.id);
    for (const [header, admin] of [[first, true], [second, false], [first, true]] as const) {
      const signed = (await sign(header + '; training_gateway=previous'))!;
      const user = JSON.parse(Buffer.from(signed.identity, 'base64url').toString());
      expect(user.admin).toBe(admin);
      expect(user.uid === staff.openId).toBe(!admin);
    }
  });
  it('does not sign a foreign or mismatched fingerprint, even for a global administrator', async () => {
    const { sign, cookie, accounts } = fixture({ ...feishu, openId: undefined });
    const header = cookie();
    accounts[feishu.id].identityHash = feishuIdentityFingerprint('cli_other', staff.openId);
    expect(await sign(header)).toBeUndefined();
  });
  it('never signs conflicting, revoked, invalid, impersonated, or expired sessions', async () => {
    const { sign, cookie, accounts, access } = fixture(feishu);
    const header = cookie();
    for (const bad of ['', 'vnet_access_session=%ZZ', header + 'x', header + '; ' + header, '__Host-' + header + 'x; ' + header]) {
      expect(await sign(bad)).toBeUndefined();
    }
    const valid = access.readSession(header.split('=')[1]);
    const mock = jest.spyOn(access, 'readSession');
    for (const change of [{ impersonation: {} }, { requiresPasswordChange: true }, { role: 'guest' }]) {
      mock.mockReturnValueOnce({ ...valid, principal: { ...valid.principal, ...change } } as never);
      expect(await sign(header)).toBeUndefined();
    }
    mock.mockReturnValueOnce({ ...valid, expiresAt: Date.now() - 1 });
    expect(await sign(header)).toBeUndefined();
    for (const change of [{ permissionsRevoked: true }, { version: 2 }, { openId: 'ou_other' }, { appId: 'cli_other' },
      { personnelActive: false }, { deleted: true }, { reactivationRequired: true }, { enabled: false }]) {
      accounts[feishu.id] = { ...feishu, ...change };
      expect(await sign(header)).toBeUndefined();
    }
  });
});

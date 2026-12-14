import { BadRequestException, ForbiddenException, type INestApplication, type NestInterceptor } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import * as stores from '../../server/common/access/access-configuration.store';
import * as defaultsModule from '../../server/common/access/access-configuration.defaults';
import { AccessConfigurationDirectory } from '../../server/common/access/access-configuration.directory';
import { AccessConfigurationService } from '../../server/common/access/access-configuration.service';
import { UnifiedAccessModule } from '../../server/common/access/unified-access.module';
import { UnifiedAccessService, hashAccessPassword } from '../../server/common/access/unified-access.service';
import { feishuIdentityFingerprint } from '../../server/common/access/feishu-access-approved-grants';
import { migrateAuthorizationState } from '../../server/common/access/authorization-profile.configuration';
import { matchesAccessPassword } from '../../server/common/access/access-password';
import type { AccountMutation } from '../../shared/access-configuration.interface';
import type { AuthorizationBinding, AuthorizationOverrides, AuthorizationPolicy } from '../../shared/authorization-profile';
import { decideBusinessPermission } from '../../shared/business-permissions';
import { authorizationModuleState, editAuthorizationScope } from '../../client/src/pages/SystemConfiguration/authorization-editing';
import { InventoryRecordEditController } from '../../server/modules/inventory-management/inventory-record-edit.controller';
import { InventoryRecordEditService } from '../../server/modules/inventory-management/inventory-record-edit.service';
import { canEditInventoryLedger } from '../../shared/inventory-record-edit-access';
import type { AccessPrincipal } from '../../shared/access-control.interface';

describe('V2 account preview and save through the actual UnifiedAccessModule HTTP middleware', () => {
  const appId = 'cli_account_save_synthetic', openId = 'ou_account_save_synthetic';
  const accountId = `feishu-${feishuIdentityFingerprint(appId, openId)}`;
  let app: INestApplication | undefined, directory: string, owner: string, url: string, cookie: string;
  let store: stores.AccessConfigurationStore, native: Record<string, stores.StoredAccount>, savedEnvironment: NodeJS.ProcessEnv;
  const captured: { url: string; body: Record<string, unknown>; keys: string[]; json: string }[] = [];
  const overrides = (): AuthorizationOverrides => ({ rules: [{ id: 'personal-no-export', module: 'inventory', effect: 'deny', actions: ['export'], buildings: ['B楼'], specialties: null }], allowPages: [], denyPages: [] });
  const policy = (): AuthorizationPolicy => ({ nativeRole: null, pages: [], rules: [{ id: 'inventory-B', module: 'inventory', effect: 'allow', actions: ['read', 'update'], buildings: ['B楼'], specialties: ['电气'] }] });
  const independent = (): AuthorizationBinding => ({ mode: 'independent', policy: policy() });
  const payload = (extra: Partial<AccountMutation> = {}): AccountMutation => ({ clientMutationId: `synthetic-account-${randomUUID()}`, expectedRevision: store.read().revision,
    id: accountId, kind: 'feishu', name: '合成权限人员', openId, role: 'guest', building: null, enabled: true, deleted: false,
    authorizationBinding: independent(), authorizationOverrides: overrides(), ...extra });
  const bytes = () => readFileSync(store.filePath);
  const ledgerFixture: Record<string, { building: string; specialty: string }> = {
    recSyntheticAElectric: { building: 'A楼', specialty: '电气' },
    recSyntheticAHvac: { building: 'A楼', specialty: '暖通' },
    recSyntheticBElectric: { building: 'B楼', specialty: '电气' },
    recSyntheticBHvac: { building: 'B楼', specialty: '暖通' },
    recSyntheticCElectric: { building: 'C楼', specialty: '电气' },
  };

  async function openApplication() {
    const module = await Test.createTestingModule({ imports: [UnifiedAccessModule], controllers: [InventoryRecordEditController], providers: [{
      provide: InventoryRecordEditService, useValue: { getForm: (principal: AccessPrincipal, kind: string, recordId: string) => {
        const fixture = ledgerFixture[recordId];
        if (kind !== 'ledger' || !fixture || !canEditInventoryLedger(principal, fixture)) throw new ForbiddenException();
        return fixture;
      } },
    }] })
      .overrideProvider(AccessConfigurationDirectory).useValue({
        read: async () => ({ appId, people: [{ name: '合成权限人员', openId }], snapshotAt: Date.now(), personnelComplete: true, employees: [] }),
        assertKnown: async (ids: string[]) => { if (ids.some(id => id !== openId)) throw new BadRequestException('合成目录不认识此身份'); },
      }).compile();
    app = module.createNestApplication({ logger: false });
    const capture: NestInterceptor = { intercept(context, next) {
      const request = context.switchToHttp().getRequest();
      if (request.url.startsWith('/api/access/configuration/accounts')) captured.push({ url: request.url, body: request.body, keys: Object.keys(request.body), json: JSON.stringify(request.body) });
      return next.handle();
    } };
    app.useGlobalInterceptors(capture);
    await app.listen(0, '127.0.0.1'); url = await app.getUrl(); process.env.PUBLIC_BASE_URL = url;
    const access = app.get(UnifiedAccessService), configuration = app.get(AccessConfigurationService);
    const admin = configuration.localTargets().find(item => item.principal.role === 'admin')!;
    cookie = `${access.cookieName}=${access.issueTrustedSession(admin.principal).token}`;
  }
  async function post(endpoint: string, body: object, options: { cookie?: string; origin?: string } = {}) {
    const response = await fetch(url + '/api/access/configuration' + endpoint, { method: 'POST', headers: {
      cookie: options.cookie ?? cookie, origin: options.origin ?? url, 'content-type': 'application/json',
    }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  const save = (body: AccountMutation, options?: { cookie?: string; origin?: string }) => post('/accounts', body, options);
  const preview = (body: AccountMutation) => post('/permissions/preview', { accountId: body.id, expectedRevision: body.expectedRevision,
    binding: body.authorizationBinding, overrides: body.authorizationOverrides, building: body.building });

  beforeEach(async () => {
    savedEnvironment = { ...process.env }; captured.length = 0;
    directory = mkdtempSync(join(realpathSync(tmpdir()), 'nt-account-v2-http-')); owner = randomUUID(); writeFileSync(join(directory, '.owner'), owner, { flag: 'wx' });
    process.env.ACCESS_CONFIGURATION_FILE = join(directory, 'configuration.json');
    process.env.LOCAL_ACCESS_SESSION_SECRET = randomBytes(32).toString('base64'); process.env.LOCAL_ACCESS_CONTROL_ENABLED = 'true';
    process.env.FEISHU_APP_ID = appId; process.env.FEISHU_APP_SECRET = ''; process.env.FEISHU_ACCESS_APPROVED_GRANTS_ENABLED = 'false';
    native = {
      'local-admin-all': { id: 'local-admin-all', kind: 'local', name: '合成管理员', role: 'admin', building: null, enabled: true, deleted: false, version: 1, source: 'default', passwordHash: hashAccessPassword('synthetic-admin-password') },
      'local-editor-all': { id: 'local-editor-all', kind: 'local', name: '合成共享入口', role: 'editor', building: null, enabled: true, deleted: false, version: 1, source: 'default', passwordHash: hashAccessPassword('synthetic-editor-password') },
      [accountId]: { id: accountId, kind: 'feishu', name: '合成权限人员', role: 'editor', building: null, enabled: true, deleted: false, version: 1, source: 'configuration',
        appId, openId, identityHash: feishuIdentityFingerprint(appId, openId), permissionSource: 'manual' },
    };
    store = new stores.AccessConfigurationStore(process.env.ACCESS_CONFIGURATION_FILE);
    jest.spyOn(stores, 'getAccessConfigurationStore').mockImplementation(() => store);
    jest.spyOn(defaultsModule, 'defaultAccessAccounts').mockImplementation(() => structuredClone(native));
    await store.mutate(0, `synthetic-seed-${randomUUID()}`, 'fixture-only', state => { state.accounts = structuredClone(native); migrateAuthorizationState(state, native); });
    await openApplication();
  });
  afterEach(async () => {
    await app?.close(); app = undefined; jest.restoreAllMocks(); process.env = savedEnvironment;
    if (dirname(resolve(directory)).toLowerCase() !== realpathSync(tmpdir()).toLowerCase() || !basename(directory).startsWith('nt-account-v2-http-') || readFileSync(join(directory, '.owner'), 'utf8') !== owner) throw new Error('Synthetic fixture ownership mismatch');
    rmSync(directory, { recursive: true, force: false });
  });

  it.each(['independent', 'follow'] as const)('core preview then save retains %s authorization through real middleware and restart', async mode => {
    let binding = independent();
    if (mode === 'follow') {
      const created = await post('/roles', { clientMutationId: `synthetic-role-${randomUUID()}`, expectedRevision: store.read().revision, name: '合成跟随角色', description: '', enabled: true, policy: policy() });
      expect(created.status).toBe(201);
      binding = { mode: 'follow', templateId: created.body.authorizationTemplates.find((item: { name: string }) => item.name === '合成跟随角色').id };
    }
    const body = payload({ authorizationBinding: binding }), before = bytes(), originalVersion = store.read().accounts[accountId].version;
    const checked = await preview(body); expect(checked.status).toBe(201); expect(bytes()).toEqual(before);
    const result = await save(body);
    expect({ status: result.status, message: result.body.message }).toEqual({ status: 201, message: undefined });
    const saved = result.body.accounts.find((item: { id: string }) => item.id === accountId);
    expect(saved).toMatchObject({ role: 'guest', version: originalVersion + 1, authorizationBinding: binding, authorizationOverrides: body.authorizationOverrides });
    expect(saved.effectiveAuthorization).toEqual(checked.body.after); expect(result.body.revision).toBe(body.expectedRevision + 1);
    const observed = captured.at(-1)!; expect(observed.body.openId).toBe(openId); expect(observed.keys).not.toContain('openId'); expect(observed.json).not.toContain(openId);
    expect(observed.keys).toEqual(expect.arrayContaining(['authorizationBinding', 'authorizationOverrides'])); expect(observed.body).not.toHaveProperty('invalidFields');
    const persisted = bytes(); await app!.close(); app = undefined; store = new stores.AccessConfigurationStore(join(directory, 'configuration.json')); await openApplication();
    const reread = await fetch(url + '/api/access/configuration', { headers: { cookie } }); expect(reread.status).toBe(200);
    const restored = (await reread.json()).accounts.find((item: { id: string }) => item.id === accountId);
    expect(restored.authorizationBinding).toEqual(binding); expect(restored.authorizationOverrides).toEqual(body.authorizationOverrides); expect(restored.effectiveAuthorization).toEqual(checked.body.after);
    expect(bytes()).toEqual(persisted);
  });
  it('grants multiple functions to multiple people atomically after preview, including verification in an existing session', async () => {
    const initial = await save(payload({role:'inventory_admin',building:'A楼',buildings:['A楼'],
      authorizationBinding:{mode:'follow',templateId:'builtin-inventory_admin'},authorizationOverrides:overrides()}));
    expect(initial.status).toBe(201);
    const second = 'ou_batch_synthetic_second', identityHash = feishuIdentityFingerprint(appId,second);
    const secondId = 'feishu-'+identityHash;
    await store.mutate(store.read().revision,'seed-second-'+randomUUID(),'fixture-only-2',state=>{
      state.accounts[secondId] = {...structuredClone(state.accounts[accountId]), id:secondId,openId:second,
        name:'批量合成人员乙',identityHash};
    });
    const service = app!.get(UnifiedAccessService), config = app!.get(AccessConfigurationService);
    const current = config.currentPrincipal(accountId,store.read().accounts[accountId].version)!;
    if (current.role === 'guest') throw new Error('invalid fixture');
    const member = service.cookieName+'='+service.issueTrustedSession(current).token;
    const edit = async (id:string) => (await fetch(url+'/api/inventory-management/records/ledger/'+id+'/edit',
      {headers:{cookie:member}})).status;
    expect(await edit('recSyntheticBElectric')).toBe(403);
    const endpoint = '/permissions/features';
    const req = {clientMutationId:'feature-'+randomUUID(),expectedRevision:store.read().revision,accountIds:[accountId,secondId],
      grants:[{module:'inventory',actions:['update'],buildings:['B楼'],specialties:['电气']},
        {module:'knowledge',actions:['read'],buildings:null,specialties:null}]};
    const before = bytes();
    const preview = await post(endpoint+'/preview',req);
    expect({status:preview.status,message:preview.body.message}).toEqual({status:201,message:undefined});
    expect(preview.body.accounts).toHaveLength(2);
    expect(preview.body.accounts.every((a:any)=>a.detached && a.changed)).toBe(true);
    expect(await post(endpoint+'/preview',req,{cookie:member})).toMatchObject({status:403});
    expect((await post(endpoint+'/preview',req,{origin:'https://example.invalid'})).status).toBe(403);
    const confirmed = {...req,confirmation:preview.body.confirmation};
    expect([400,409]).toContain((await post(endpoint,{...confirmed,accountIds:[secondId]})).status);
    expect((await post(endpoint,req)).status).toBe(400);
    expect((await post(endpoint+'/preview',{...req,accountIds:[accountId,'missing']})).status).toBe(400);
    expect((await post(endpoint+'/preview',{...req,grants:[{...req.grants[0],actions:['export']}]})).status).toBe(400);
    expect(bytes()).toEqual(before);
    const result = await post(endpoint,confirmed);
    expect({status:result.status,message:result.body.message}).toEqual({status:201,message:undefined});
    const saved = store.read();
    expect(saved.revision).toBe(req.expectedRevision+1);
    expect(saved.audit.filter(item=>item.action==='按功能授权')).toHaveLength(2);
    for (const id of req.accountIds) {
      expect(saved.accounts[id].authorizationBinding?.mode).toBe('independent');
      expect(saved.accounts[id].authorizationOverrides?.rules).toEqual(expect.arrayContaining([
        expect.objectContaining({module:'knowledge',effect:'allow',actions:expect.arrayContaining(['read'])}),
        expect.objectContaining({id:'personal-no-export',effect:'deny'}),
      ]));
    }
    expect(await edit('recSyntheticBElectric')).toBe(200);
    expect(await edit('recSyntheticBHvac')).toBe(403);
    expect(await edit('recSyntheticAHvac')).toBe(200);
    const after = bytes();
    expect((await post(endpoint,confirmed)).status).toBe(201);
    expect((await post(endpoint,{...confirmed,clientMutationId:'stale-'+randomUUID()})).status).toBe(409);
    const duplicate = await post(endpoint+'/preview',{...req,expectedRevision:saved.revision,clientMutationId:'again-'+randomUUID()});
    expect(duplicate.body.accounts.every((item:any)=>!item.changed)).toBe(true);
    expect(bytes()).toEqual(after);
  });

  it('shows both verified logins, skips a namesake, and blocks the entire grant if one login is restricted', async () => {
    const initial = await save(payload({role:'inventory_admin',building:'A楼',buildings:['A楼'],
      authorizationBinding:{mode:'follow',templateId:'builtin-inventory_admin'},
      authorizationOverrides:{rules:[],allowPages:[],denyPages:[]}}));
    expect(initial.status).toBe(201);
    const staff = 'local-external-'+'a'.repeat(64), other = 'ou_another_synthetic';
    const another = feishuIdentityFingerprint(appId,other);
    await store.mutate(store.read().revision,'seed-linked-'+randomUUID(),'fixture-only-linked',state=>{
      const a=state.accounts[accountId];
      state.accounts['feishu-'+another] = {...structuredClone(a),id:'feishu-'+another,openId:other,identityHash:another};
      a.personnelIdentity=staff; a.siteMember=true;
      const linked:stores.StoredAccount = {...structuredClone(a), id:staff, kind:'local',loginMethod:'personnel-password',
        personnelAppId:appId, personnelActive:true, passwordHash:hashAccessPassword('synthetic-linked-only')};
      delete linked.appId; delete linked.openId; delete linked.identityHash;
      state.accounts[staff]=linked;
    });
    const endpoint = '/permissions/features';
    const draft = {clientMutationId:'feature-'+randomUUID(),expectedRevision:store.read().revision,accountIds:[accountId],
      grants:[{module:'inventory',actions:['update'],buildings:['B楼'],specialties:['电气']}]};
    const preview = await post(endpoint+'/preview',draft);
    expect({status:preview.status,message:preview.body.message}).toEqual({status:201,message:undefined});
    expect(preview.body.accounts).toHaveLength(2);
    expect(preview.body.accounts).toContainEqual(expect.objectContaining({id:staff,linked:true,detached:true}));
    const before = store.read();
    const result = await post(endpoint,{...draft,confirmation:preview.body.confirmation});
    expect(result.status).toBe(201);
    const saved=store.read();
    expect(saved.accounts['feishu-'+another]).toEqual(before.accounts['feishu-'+another]);
    expect(saved.accounts[staff].authorizationOverrides).toEqual(saved.accounts[accountId].authorizationOverrides);
    expect(saved.accounts[staff].authorizationBinding?.mode).toBe('independent');
    await store.mutate(saved.revision,'disable-fixture-'+randomUUID(),'disabled',state=>{state.accounts[staff].enabled=false;});
    const blocked = bytes();
    const invalid = await post(endpoint+'/preview',{...draft,expectedRevision:store.read().revision,clientMutationId:'blocked-'+randomUUID()});
    expect(invalid.status).toBe(400);
    expect(bytes()).toEqual(blocked);
  });

  it('previews and saves a personal grant as a detached snapshot in the original browser session without mutating the template', async () => {
    const templateId = 'builtin-inventory_admin';
    const templatePolicy = store.read().authorizationTemplates![templateId].policy;
    const binding = { mode: 'follow', templateId } as const;
    const empty = { rules: [], allowPages: [], denyPages: [] };
    const draft = { role: 'inventory_admin', building: 'A楼', buildings: ['A楼'], authorizationBinding: binding } as const;
    const initial = await save(payload({ ...draft, buildings: ['A楼'], authorizationOverrides: empty }));
    expect({ status: initial.status, message: initial.body.message }).toEqual({ status: 201, message: undefined });
    const issue = () => {
      const service = app!.get(UnifiedAccessService), config = app!.get(AccessConfigurationService);
      const current = config.currentPrincipal(accountId, store.read().accounts[accountId].version)!;
      return `${service.cookieName}=${service.issueTrustedSession(current).token}`;
    };
    const session = (member: string) => fetch(`${url}/api/access/session`, { headers: { cookie: member } });
    const edit = async (member: string, record: string) => (await fetch(`${url}/api/inventory-management/records/ledger/${record}/edit`, { headers: { cookie: member } })).status;
    const original = issue();
    const originalSession = await (await session(original)).json();
    expect(await edit(original, 'recSyntheticAHvac')).toBe(200);
    expect(await edit(original, 'recSyntheticBElectric')).toBe(403);
    const personal: AuthorizationOverrides = { ...empty, rules: [
      { id: 'personal-B-electric-edit', effect: 'allow', module: 'inventory', actions: ['update'], buildings: ['B楼'], specialties: ['电气'] },
      { id: 'personal-A-hvac-deny', effect: 'deny', module: 'inventory', actions: ['update'], buildings: ['A楼'], specialties: ['暖通'] },
    ] };
    const body = payload({ ...draft, buildings: ['A楼'], authorizationOverrides: personal });
    const before = bytes(), checked = await preview(body);
    expect(checked.status).toBe(201);
    expect(checked.body.after).toEqual({ mode: 'independent', baseline: templatePolicy, overrides: personal });
    expect(bytes()).toEqual(before);
    expect((await save(body)).status).toBe(201);
    expect(store.read().accounts[accountId].effectiveAuthorization).toEqual(checked.body.after);
    const silentlyRefreshed = await session(original);
    expect(silentlyRefreshed.headers.get('X-Access-Session-Cookie')).toBe('valid');
    expect(silentlyRefreshed.headers.get('set-cookie') || '').not.toMatch(/vnet_access_session=/);
    expect(await silentlyRefreshed.json()).toMatchObject({ accountId,
      authorizationVersion: originalSession.authorizationVersion + 1, expiresAt: originalSession.expiresAt,
      principalFingerprint: originalSession.principalFingerprint });
    expect(await edit(original, 'recSyntheticAElectric')).toBe(200);
    expect(await edit(original, 'recSyntheticAHvac')).toBe(403);
    expect(await edit(original, 'recSyntheticBElectric')).toBe(200);
    await app!.close(); app = undefined;
    store = new stores.AccessConfigurationStore(join(directory, 'configuration.json')); await openApplication();
    const currentSession = await session(original);
    expect(currentSession.headers.get('X-Access-Session-Cookie')).toBe('valid');
    expect(await currentSession.json()).toMatchObject({ accountId, pagePaths: expect.arrayContaining(['/inventory-management']),
      effectiveAuthorization: { mode: 'independent', baseline: templatePolicy, overrides: personal } });
    expect(await edit(original, 'recSyntheticAElectric')).toBe(200);
    expect(await edit(original, 'recSyntheticAHvac')).toBe(403);
    expect(await edit(original, 'recSyntheticBElectric')).toBe(200);
    expect(await edit(original, 'recSyntheticBHvac')).toBe(403);
    expect(await edit(original, 'recSyntheticCElectric')).toBe(403);
    expect(store.read().authorizationTemplates?.[templateId].policy).toEqual(templatePolicy);
  }, 20_000);
  it('rejects an explicitly logged-out family after a policy change and restart without signing out another family', async () => {
    const access = app!.get(UnifiedAccessService), config = app!.get(AccessConfigurationService);
    const current = config.currentPrincipal(accountId, store.read().accounts[accountId].version)!;
    const firstSession = access.issueTrustedSession(current, Date.now() - 1000);
    const first = `${access.cookieName}=${firstSession.token}`;
    const other = `${access.cookieName}=${access.issueTrustedSession(current).token}`;
    expect((await save(payload())).status).toBe(201);
    const renewed = access.renew(firstSession.token)!;
    expect(renewed.token).not.toBe(firstSession.token);
    expect(renewed.principalFingerprint).toBe(firstSession.principalFingerprint);
    const previousRevision = store.read().revision;
    const result = await fetch(url + '/api/access/logout', { method: 'POST', headers: { cookie: first, origin: url } });
    expect(result.ok).toBe(true);
    expect(await result.json()).toMatchObject({ role: 'guest', expiresAt: null });
    expect(store.read().revision).toBe(previousRevision);
    await app!.close(); app = undefined;
    store = new stores.AccessConfigurationStore(join(directory, 'configuration.json')); await openApplication();
    const session = (value: string) => fetch(`${url}/api/access/session`, { headers: { cookie: value } });
    expect((await session(first)).headers.get('X-Access-Session-Cookie')).toBe('rejected');
    expect((await session(`${access.cookieName}=${renewed.token}`)).headers.get('X-Access-Session-Cookie')).toBe('rejected');
    expect((await session(other)).headers.get('X-Access-Session-Cookie')).toBe('valid');
  }, 20_000);
  it('persists a scope-only editor change through preview, save, reread and service restart', async () => {
    const value = editAuthorizationScope({ mode: 'independent', baseline: { nativeRole: null, pages: [],
      rules: [{ id: 'all-inventory', module: 'inventory', effect: 'allow', actions: ['read', 'create'], buildings: null, specialties: null }] },
      overrides: { rules: [], allowPages: [], denyPages: [] } }, false, { module: 'inventory', buildings: ['B楼'], specialties: null });
    const body = payload({ authorizationBinding: { mode: 'independent', policy: value.baseline }, authorizationOverrides: value.overrides });
    const checked = await preview(body); expect(checked.status).toBe(201);
    const saved = await save(body); expect(saved.status).toBe(201);
    const persisted = bytes(); await app!.close(); app = undefined;
    store = new stores.AccessConfigurationStore(join(directory, 'configuration.json')); await openApplication();
    const response = await fetch(url + '/api/access/configuration', { headers: { cookie } });
    expect(response.status).toBe(200);
    const restored = (await response.json()).accounts.find((item: { id: string }) => item.id === accountId);
    expect(restored.effectiveAuthorization).toEqual(checked.body.after);
    const actor = { role: restored.role, purchaseBuilding: null, effectiveAuthorization: restored.effectiveAuthorization };
    expect(authorizationModuleState(restored.effectiveAuthorization, actor, 'inventory').scope.buildings).toEqual(['B楼']);
    expect(decideBusinessPermission(actor, { module: 'inventory', action: 'create', building: 'B楼', specialty: '电气' }).allowed).toBe(true);
    expect(decideBusinessPermission(actor, { module: 'inventory', action: 'create', building: 'A楼', specialty: '电气' }).allowed).toBe(false);
    expect(bytes()).toEqual(persisted);
  });
  it('rejects unknown top-level and nested policy fields without persisting anything', async () => {
    const before = bytes(), body = payload();
    expect((await save({ ...body, arbitrary: true } as AccountMutation)).status).toBe(400); expect(bytes()).toEqual(before);
    expect((await save({ ...body, authorizationOverrides: { ...overrides(), arbitrary: true } } as AccountMutation)).status).toBe(400); expect(bytes()).toEqual(before);
  });
  it('requires an administrator and same-origin request for the V2 payload', async () => {
    const before = bytes(), body = payload();
    expect([401, 403]).toContain((await save(body, { cookie: '' })).status);
    const access = app!.get(UnifiedAccessService), editor = app!.get(AccessConfigurationService).localTargets().find(item => item.principal.role === 'editor')!;
    const editorCookie = `${access.cookieName}=${access.issueTrustedSession(editor.principal).token}`;
    expect([401, 403]).toContain((await save(body, { cookie: editorCookie })).status);
    expect((await save(body, { origin: 'https://outside.synthetic.invalid' })).status).toBe(403); expect(bytes()).toEqual(before);
  });
  it('keeps mutation retries idempotent and rejects changed content and stale revisions', async () => {
    const body = payload(); expect((await save(body)).status).toBe(201); const after = bytes(), version = store.read().accounts[accountId].version;
    const retried = await save(body); expect(retried.status).toBe(201); expect(bytes()).toEqual(after); expect(store.read().accounts[accountId].version).toBe(version);
    expect((await save({ ...body, name: '合成修改姓名' })).status).toBe(409); expect(bytes()).toEqual(after);
    expect((await save({ ...body, clientMutationId: `synthetic-stale-${randomUUID()}` })).status).toBe(409); expect(bytes()).toEqual(after);
  });
  it('passes reactivation confirmation through middleware but still requires current confirmed employment', async () => {
    await store.mutate(store.read().revision, `synthetic-employment-${randomUUID()}`, 'fixture-only', state => {
      state.accounts[accountId] = { ...state.accounts[accountId], enabled: false, reactivationRequired: true, personnelSuspended: true };
      state.personnelEmployment = { appId, snapshotAt: Date.now(), inactive: { [accountId]: true }, loginBlocked: { [accountId]: true } };
    });
    let body = payload({ confirmReactivation: true }), before = bytes();
    const departed = await save(body); expect(departed.status).toBe(400); expect(departed.body.message).toContain('仍为离职'); expect(bytes()).toEqual(before);
    expect(captured.at(-1)!.body.confirmReactivation).toBe(true); expect(captured.at(-1)!.keys).toContain('confirmReactivation');
    await store.mutate(store.read().revision, `synthetic-return-${randomUUID()}`, 'fixture-only', state => { state.personnelEmployment!.inactive[accountId] = false; state.personnelEmployment!.snapshotAt = Date.now(); });
    body = payload(); before = bytes(); const unconfirmed = await save(body); expect(unconfirmed.status).toBe(400); expect(unconfirmed.body.message).toContain('明确确认'); expect(bytes()).toEqual(before);
    const confirmed = await save({ ...body, confirmReactivation: true }); expect(confirmed.status).toBe(201);
    expect(store.read().accounts[accountId]).toMatchObject({ enabled: true, reactivationRequired: false }); expect(store.read().personnelEmployment!.loginBlocked?.[accountId]).toBeUndefined();
  });
  it('does not accept stale employment evidence even when confirmation is true', async () => {
    await store.mutate(store.read().revision, `synthetic-stale-employment-${randomUUID()}`, 'fixture-only', state => {
      state.accounts[accountId] = { ...state.accounts[accountId], enabled: false, reactivationRequired: true };
      state.personnelEmployment = { appId, snapshotAt: Date.now() - 360_000, inactive: { [accountId]: false }, loginBlocked: { [accountId]: true } };
    });
    const before = bytes(), result = await save(payload({ confirmReactivation: true }));
    expect(result.status).toBe(400); expect(result.body.message).toContain('先同步并确认'); expect(bytes()).toEqual(before);
  });
  it('keeps sensitive passwords readable to the save handler but absent from JSON request logging', async () => {
    const password = 'synthetic-new-shared-password';
    const body = payload({ id: 'local-editor-all', kind: 'local', name: '合成共享入口', role: 'editor', openId: undefined, password,
      authorizationBinding: { mode: 'follow', templateId: 'builtin-editor' }, authorizationOverrides: { rules: [], allowPages: [], denyPages: [] } });
    const result = await save(body); expect(result.status).toBe(201); const observed = captured.at(-1)!;
    expect(observed.body.password).toBe(password); expect(observed.keys).not.toContain('password'); expect(observed.json).not.toContain(password); expect(JSON.stringify(result.body)).not.toContain(password);
    expect(observed.keys).toEqual(expect.arrayContaining(['authorizationBinding', 'authorizationOverrides']));
    expect(await matchesAccessPassword(password, store.read().accounts['local-editor-all'].passwordHash!)).toBe(true);
    const after = bytes(); expect((await save({ ...body, password: 'synthetic-other-shared-password' })).status).toBe(409); expect(bytes()).toEqual(after);
  });
  it('does not grant native administrator status or disable the last administrator through V2 fields', async () => {
    const before = bytes(); expect((await save(payload({ role: 'admin', authorizationBinding: { mode: 'follow', templateId: 'builtin-admin' } }))).status).toBe(400); expect(bytes()).toEqual(before);
    const body = payload({ id: 'local-admin-all', kind: 'local', openId: undefined, name: '合成管理员', role: 'admin', enabled: false,
      authorizationBinding: { mode: 'follow', templateId: 'builtin-admin' }, authorizationOverrides: { rules: [], allowPages: [], denyPages: [] } });
    const rejected = await save(body); expect(rejected.status).toBe(400); expect(rejected.body.message).toContain('至少一个可用管理员'); expect(bytes()).toEqual(before);
  });
});

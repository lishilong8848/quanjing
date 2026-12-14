import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import * as stores from '../../server/common/access/access-configuration.store';
import * as defaults from '../../server/common/access/access-configuration.defaults';
import { AccessConfigurationService } from '../../server/common/access/access-configuration.service';
import { ACCESS_SESSION_TTL_MS, UnifiedAccessService, hashAccessPassword } from '../../server/common/access/unified-access.service';
import { FeishuAccessService } from '../../server/common/access/feishu-access.service';
import { assertFeishuBusinessIdentity } from '../../server/common/access/feishu-business-identity';
import { LeaveWorkflowStore } from '../../server/modules/leave-workflow/leave-workflow.store';
import { LeaveWorkflowService } from '../../server/modules/leave-workflow/leave-workflow.service';
import { feishuIdentityFingerprint } from '../../server/common/access/feishu-access-approved-grants';
import type { AccountMutation } from '../../shared/access-configuration.interface';
import type { AuthorizationRoleMutation, AuthorizationOverrides, AuthorizationPolicy } from '../../shared/authorization-profile';
import { detachAuthorization } from '../../shared/authorization-profile';
import { SITE_MEMBER_BACKUP_ACCOUNT_ID } from '../../shared/site-member-backup';
import { permissionApplicantIdentity } from '../../server/common/access/personnel-permission-grant';

describe('authorization profiles V2 durable configuration', () => {
  const appId='cli_profiles_synthetic', openId='ou_profiles_synthetic', otherOpenId='ou_profiles_other';
  const accountId=`feishu-${feishuIdentityFingerprint(appId,openId)}`, otherId=`feishu-${feishuIdentityFingerprint(appId,otherOpenId)}`;
  let root:string, owner:string, store:stores.AccessConfigurationStore, service:AccessConfigurationService, access:UnifiedAccessService;
  let saved:Record<string,string|undefined>, actor:ReturnType<AccessConfigurationService['localTargets']>[number]['principal'];
  const overrides=():AuthorizationOverrides=>({rules:[],allowPages:[],denyPages:[]});
  const policy=():AuthorizationPolicy=>({nativeRole:null,pages:['/operations-kb'],rules:[{id:'role-read',module:'knowledge',actions:['read'],effect:'allow',buildings:null,specialties:null}]});
  const roleRequest=(extra:Partial<AuthorizationRoleMutation>={}):AuthorizationRoleMutation=>({clientMutationId:`synthetic-role-${randomUUID()}`,expectedRevision:store.read().revision,name:'合成只读角色',description:'隔离验收',enabled:true,policy:policy(),...extra});
  const accountRequest=(id=accountId,extra:Partial<AccountMutation>={}):AccountMutation=>{
    const account=service.snapshot().accounts.find(item=>item.id===id)!;
    return {clientMutationId:`synthetic-account-${randomUUID()}`,expectedRevision:store.read().revision,id,kind:account.kind,name:account.name,role:account.role,building:account.building,enabled:account.enabled,...extra};
  };
  beforeEach(()=>{
    saved=Object.fromEntries(['FEISHU_APP_ID','FEISHU_APP_SECRET','LOCAL_ACCESS_SESSION_SECRET','LOCAL_ACCESS_CONTROL_ENABLED','LEAVE_WORKFLOW_PROGRAM_ENABLED'].map(key=>[key,process.env[key]]));
    process.env.FEISHU_APP_ID=appId;process.env.FEISHU_APP_SECRET='synthetic-only';process.env.LOCAL_ACCESS_SESSION_SECRET=randomBytes(32).toString('base64');process.env.LOCAL_ACCESS_CONTROL_ENABLED='true';
    process.env.LEAVE_WORKFLOW_PROGRAM_ENABLED='true';
    root=mkdtempSync(join(realpathSync(tmpdir()),'nt-profile-v2-'));owner=randomUUID();writeFileSync(join(root,'.owner'),owner,{flag:'wx'});
    store=new stores.AccessConfigurationStore(join(root,'configuration.json'));jest.spyOn(stores,'getAccessConfigurationStore').mockReturnValue(store);
    const native:Record<string,stores.StoredAccount>={
      'local-admin-all':{id:'local-admin-all',kind:'local',name:'合成管理员',role:'admin',building:null,enabled:true,deleted:false,version:1,source:'default',passwordHash:hashAccessPassword('synthetic-profile-admin')},
    };
    for(const [id,oid] of [[accountId,openId],[otherId,otherOpenId]]) native[id]={id,kind:'feishu',name:id===accountId?'合成人员甲':'合成人员乙',role:'editor',building:null,enabled:true,deleted:false,version:1,source:'default',appId,openId:oid,identityHash:feishuIdentityFingerprint(appId,oid),permissionSource:'manual'};
    jest.spyOn(defaults,'defaultAccessAccounts').mockReturnValue(native);
    service=new AccessConfigurationService();access=new UnifiedAccessService(service);actor=service.localTargets()[0].principal;
  });
  afterEach(()=>{
    jest.restoreAllMocks();for(const [key,value] of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
    if(resolve(dirname(root)).toLowerCase()!==resolve(realpathSync(tmpdir())).toLowerCase() || readFileSync(join(root,'.owner'),'utf8')!==owner)throw new Error('fixture ownership mismatch');
    rmSync(root,{recursive:true,force:false});
  });
  async function createRole(){const request=roleRequest();await service.saveAuthorizationRole(request,actor);return service.authorizationRoles().roles.find(item=>!item.builtin)!;}
  async function follow(templateId:string,id=accountId,personal=overrides()){
    return service.saveAccount(accountRequest(id,{authorizationBinding:{mode:'follow',templateId},authorizationOverrides:personal}),actor);
  }
  it('applies explicit personal fields sent alongside a follow binding to the same signed session',async()=>{
    const role=await createRole();
    const binding = {mode:'follow' as const, templateId:role.id};
    const denyPages=['/operations-tools-management'];
    await follow(role.id,accountId,{...overrides(),denyPages});
    const token=access.issueTrustedSession(service.feishuPrincipal(openId,appId)!);
    const personalRules: AuthorizationOverrides['rules'] = [
      {id:'personal-apply',module:'purchase',actions:['create'],effect:'allow',buildings:['A楼'],specialties:null},
    ];
    const pagePaths=['/operations-architecture'];
    const edit=accountRequest(accountId,{authorizationBinding:binding,personalRules,pagePaths});
    await service.saveAccount(edit,actor);
    const stored=store.read().accounts[accountId];
    expect(stored.authorizationBinding).toEqual({mode:'independent',policy:role.policy});
    expect(stored.authorizationOverrides).toEqual({rules:personalRules,allowPages:pagePaths,denyPages});
    expect(access.readSessionIdentity(token.token)?.principal.effectiveAuthorization?.overrides).toEqual(stored.authorizationOverrides);
    await service.saveAccount(accountRequest(accountId,{authorizationBinding:binding,personalRules:[]}),actor);
    expect(access.readSessionIdentity(token.token)?.principal.effectiveAuthorization?.overrides).toEqual({rules:[],allowPages:pagePaths,denyPages});
    await service.saveAccount(accountRequest(accountId,{authorizationBinding:binding,pagePaths:[]}),actor);
    expect(access.readSessionIdentity(token.token)?.principal.effectiveAuthorization?.overrides).toEqual({rules:[],allowPages:[],denyPages});
  });
  it('rejects legacy personal grants on the fixed backup login but permits disabling it', async () => {
    const id = SITE_MEMBER_BACKUP_ACCOUNT_ID;
    const native = jest.mocked(defaults.defaultAccessAccounts).mock.results[0].value as Record<string, stores.StoredAccount>;
    native[id] = { id, kind: 'local', name: '合成备用', role: 'site_member', building: null, enabled: true,
      deleted: false, version: 1, source: 'default', passwordHash: hashAccessPassword('synthetic-backup-password') };
    await createRole();
    const before = readFileSync(store.filePath);
    await expect(service.saveAccount(accountRequest(id, { pagePaths: ['/operations-kb'] }), actor)).rejects.toThrow('固定备用入口');
    await expect(service.saveAccount(accountRequest(id, { personalRules: policy().rules }), actor)).rejects.toThrow('固定备用入口');
    expect(readFileSync(store.filePath)).toEqual(before);
    await service.saveAccount(accountRequest(id, { enabled: false }), actor);
    expect(store.read().accounts[id]).toMatchObject({ enabled: false, authorizationBinding: { mode: 'follow', templateId: 'builtin-site_member' } });
  });
  it('applies additional grants to a newly assigned account without creating a new role', async () => {
    const role = await createRole();
    const count = service.authorizationRoles().roles.length;
    await service.saveAccount({ clientMutationId: randomUUID(), expectedRevision: store.read().revision,
      kind: 'feishu', openId: 'ou_new_synthetic', role: 'guest', building: null, name: '合成新增员工', enabled: true,
      authorizationBinding: { mode: 'follow', templateId: role.id },
      authorizationOverrides: { ...overrides(), allowPages: ['/operations-architecture'] } }, actor);
    const id = 'feishu-' + feishuIdentityFingerprint(appId, 'ou_new_synthetic');
    expect(store.read().accounts[id]).toMatchObject({ authorizationBinding: { mode: 'independent', policy: role.policy },
      authorizationOverrides: { allowPages: ['/operations-architecture'] }, permissionSource: 'manual' });
    expect(service.authorizationRoles().roles).toHaveLength(count);
  });
  it('honors legacy rule-only edits and prevents later role changes from leaking into the snapshot', async () => {
    const role = await createRole();
    await follow(role.id);
    const personalRules: AuthorizationOverrides['rules'] = [
      { id: 'personal-update', module: 'knowledge', actions: ['update'], effect: 'allow', buildings: null, specialties: null },
    ];
    await service.saveAccount(accountRequest(accountId, { personalRules }), actor);
    const captured = store.read().accounts[accountId];
    expect(captured.authorizationBinding).toEqual({ mode: 'independent', policy: role.policy });
    expect(captured.authorizationOverrides).toEqual({ ...overrides(), rules: personalRules });
    await service.saveAuthorizationRole(roleRequest({ id: role.id, policy: { ...policy(), pages: [], rules: [] } }), actor);
    expect(store.read().accounts[accountId]).toEqual(captured);
  });
  it('preserves the full native professional scope and rejects template changes between preview and save', async () => {
    await createRole();
    const binding = { mode: 'follow' as const, templateId: 'builtin-professional_engineer' };
    const scope = { role: 'professional_engineer' as const, building: 'A楼' as const,
      buildings: ['A楼', 'B楼'] as ['A楼', 'B楼'], specialties: ['电气', '暖通'] as ['电气', '暖通'] };
    await service.saveAccount(accountRequest(accountId, { ...scope, authorizationBinding: binding, authorizationOverrides: overrides() }), actor);
    const extra: AuthorizationOverrides = { ...overrides(), rules: [
      { id: 'outside', module: 'inventory', actions: ['update'], effect: 'allow', buildings: ['C楼'], specialties: ['电气'] },
    ] };
    const draft = { ...scope, authorizationBinding: binding, authorizationOverrides: extra };
    const request = accountRequest(accountId, draft);
    const preview = service.previewAuthorization({ accountId, expectedRevision: request.expectedRevision, binding, overrides: extra });
    expect(preview.after.mode).toBe('independent');
    const template = store.read().authorizationTemplates![binding.templateId];
    await service.saveAuthorizationRole(roleRequest({ id: template.id, name: template.name, policy: {
      ...template.policy, pages: template.policy.pages.includes('/operations-kb')
        ? template.policy.pages.filter(page => page !== '/operations-kb') : [...template.policy.pages, '/operations-kb'],
    } }), actor);
    const newer = readFileSync(store.filePath);
    await expect(service.saveAccount(request, actor)).rejects.toThrow();
    expect(readFileSync(store.filePath)).toEqual(newer);
    await service.saveAccount(accountRequest(accountId, draft), actor);
    const saved = store.read().accounts[accountId];
    expect(saved).toMatchObject({ ...scope, authorizationBinding: { mode: 'independent',
      policy: store.read().authorizationTemplates![binding.templateId].policy }, authorizationOverrides: extra });
  });
  it('GET and previews never persist; first mutation backs up exact V1 and materializes defaults',async()=>{
    expect(service.snapshot().schemaVersion).toBe(1);service.authorizationRoles();service.effectiveAuthorization(accountId);service.previewAuthorizationRole(roleRequest());
    expect(existsSync(store.filePath)).toBe(false);
    const before=JSON.stringify(store.read());await createRole();const state=store.read();
    expect(state.schemaVersion).toBe(2);expect(Object.keys(state.accounts)).toHaveLength(3);
    expect(readFileSync(state.authorizationMigration!.backupFile,'utf8')).toBe(before);
    expect(createHash('sha256').update(before).digest('hex')).toBe(state.authorizationMigration!.backupSha256);
    expect(store.inspectAuthorizationRollback().allowed).toBe(false);
  });
  it('startup keeps V1 intact; an explicit unchanged migration alone may be rolled back',async()=>{
    await service.onModuleInit();expect(store.read().schemaVersion).toBe(1);expect(existsSync(store.filePath)).toBe(false);
    expect(service.previewAuthorizationMigration()).toMatchObject({requiresMigration:true,accountCount:3});
    const request={clientMutationId:'synthetic-explicit-migration',expectedRevision:0};
    await service.migrateAuthorizationConfiguration(request,actor);const first=store.read();expect(first.schemaVersion).toBe(2);
    expect(store.inspectAuthorizationRollback().allowed).toBe(true);
    await service.migrateAuthorizationConfiguration(request,actor);await service.onModuleInit();expect(store.read()).toEqual(first);
    await createRole();expect(store.inspectAuthorizationRollback()).toMatchObject({allowed:false});
  });
  it('default password rotation preserves V2 policy, revokes old sessions, and never re-enables a missing credential',async()=>{
    await createRole();const old=access.issueTrustedSession(service.localTargets()[0].principal);
    const current=jest.mocked(defaults.defaultAccessAccounts).mock.results[0].value as Record<string,stores.StoredAccount>;
    const originalPolicy=store.read().accounts['local-admin-all'].effectiveAuthorization;
    current['local-admin-all'].passwordHash=hashAccessPassword('synthetic-rotated-password');
    const rotated=new AccessConfigurationService(),rotatedAccess=new UnifiedAccessService(rotated);
    await rotated.onModuleInit();expect(rotatedAccess.renew(old.token)).toBeNull();
    expect(rotated.localTargets()[0].hash).toBe(current['local-admin-all'].passwordHash);
    expect(store.read().accounts['local-admin-all'].effectiveAuthorization).toEqual(originalPolicy);
    current['local-admin-all'].enabled=false;current['local-admin-all'].passwordHash='';await new AccessConfigurationService().onModuleInit();
    expect(store.read().accounts['local-admin-all'].enabled).toBe(false);
    current['local-admin-all'].enabled=true;current['local-admin-all'].passwordHash=hashAccessPassword('synthetic-restored-password');
    const restored=new AccessConfigurationService();await restored.onModuleInit();expect(restored.localTargets()).toEqual([]);
  });
  it('a shared password account keeps its original entry while an empty independent policy stays guest',async()=>{
    const current=jest.mocked(defaults.defaultAccessAccounts).mock.results[0].value as Record<string,stores.StoredAccount>;
    current['local-editor-all']={id:'local-editor-all',kind:'local',name:'合成共享入口',role:'editor',building:null,enabled:true,deleted:false,version:1,source:'default',passwordHash:hashAccessPassword('synthetic-editor-login')};
    await createRole();await service.saveAccount(accountRequest('local-editor-all',{authorizationBinding:{mode:'independent',policy:{nativeRole:null,pages:[],rules:[]}},authorizationOverrides:overrides()}),actor);
    const target=service.localTargets().find(item=>item.principal.accountId==='local-editor-all')!;
    expect(target).toMatchObject({credentialRole:'editor',credentialBuilding:null,principal:{role:'guest',accountId:'local-editor-all'}});
    const login=await access.login({password:'synthetic-editor-login',accountType:'editor'},'synthetic-shared');
    expect(login.principal.role).toBe('guest');expect(access.renew(login.token)?.principal.role).toBe('guest');
    expect(login.principal.effectiveAuthorization?.baseline).toEqual({nativeRole:null,pages:[],rules:[]});
  });
  it('explicitly following a role with existing exceptions keeps later updates in the same session and leaves independent accounts alone',async()=>{
    const role=await createRole();const personal={...overrides(),rules:[{id:'personal-update',module:'knowledge' as const,actions:['update' as const],effect:'allow' as const,buildings:null,specialties:null}]};
    await service.saveAccount(accountRequest(accountId,{authorizationBinding:{mode:'independent',policy:role.policy},authorizationOverrides:personal}),actor);
    await follow(role.id,accountId,personal);await follow(role.id,otherId);
    expect(store.read().accounts[accountId].authorizationBinding).toEqual({mode:'follow',templateId:role.id});
    const independent=detachAuthorization(service.effectiveAuthorization(otherId).after);
    await service.saveAccount(accountRequest(otherId,independent),actor);
    const token=access.issueTrustedSession(service.feishuPrincipal(openId,appId)!);const before=store.read();
    const request=roleRequest({id:role.id,policy:{...policy(),pages:[],rules:[]}});await service.saveAuthorizationRole(request,actor);
    const after=store.read();expect(after.accounts[accountId].version).toBe(before.accounts[accountId].version+1);
    expect(after.accounts[accountId].authorizationOverrides).toEqual(personal);expect(after.accounts[otherId]).toEqual(before.accounts[otherId]);
    expect(access.readSessionIdentity(token.token)).toMatchObject({ principalFingerprint: token.principalFingerprint, expiresAt: token.expiresAt,
      principal: { accountId, authorizationVersion: after.accounts[accountId].version, effectiveAuthorization: { baseline: { pages: [], rules: [] }, overrides: personal } } });
    expect(access.renew(token.token)?.principalFingerprint).toBe(token.principalFingerprint);
    await service.saveAuthorizationRole(request,actor);expect(store.read()).toEqual(after);
  });
  it('later permissions cannot restore a pre-password-change token, an expired token or a token with an invalid signature', async () => {
    const native = jest.mocked(defaults.defaultAccessAccounts).mock.results[0].value as Record<string, stores.StoredAccount>;
    const id = 'local-editor-all';
    native[id] = { id, kind: 'local', name: '合成共享入口', role: 'editor', building: null, enabled: true,
      deleted: false, version: 1, source: 'default', passwordHash: hashAccessPassword('synthetic-first-password') };
    const role = await createRole();
    const issue = (at = Date.now()) => access.issueTrustedSession(service.localTargets().find(item => item.principal.accountId === id)!.principal, at);
    const first = issue();
    await follow(role.id, id);
    expect(access.readSessionIdentity(first.token).principal.role).toBe('guest');
    const prePasswordChange = issue();
    await service.saveAccount(accountRequest(id, { password: 'synthetic-replacement-password' }), actor);
    const newToken = issue();
    await service.saveAuthorizationRole(roleRequest({ id: role.id, policy: { nativeRole: null, pages: [], rules: [] } }), actor);
    expect(access.renew(first.token)).toBeNull();
    expect(access.renew(prePasswordChange.token)).toBeNull();
    expect(access.readSessionIdentity(newToken.token).principal.accountId).toBe(id);
    const expired = issue(Date.now() - ACCESS_SESSION_TTL_MS - 1000);
    expect(access.renew(expired.token)).toBeNull();
    const [data, signature] = newToken.token.split('.');
    expect(access.renew(`${data}.${signature[0] === 'a' ? 'b' : 'a'}${signature.slice(1)}`)).toBeNull();
  });
  it('never reconnects an old session across account disable and enable, even after another permission edit', async () => {
    const role = await createRole();
    await follow(role.id);
    const prior = access.issueTrustedSession(service.feishuPrincipal(openId, appId)!);
    await service.saveAccount(accountRequest(accountId, { enabled: false }), actor);
    expect(access.renew(prior.token)).toBeNull();
    await service.saveAccount(accountRequest(accountId, { enabled: true }), actor);
    const fresh = access.issueTrustedSession(service.feishuPrincipal(openId, appId)!);
    await service.saveAuthorizationRole(roleRequest({ id: role.id, policy: { nativeRole: null, pages: [], rules: [] } }), actor);
    expect(access.renew(prior.token)).toBeNull();
    expect(access.renew(fresh.token)?.principal.accountId).toBe(accountId);
  });
  it('applies an approved permission exception to the same login and opens no cross-account session', async () => {
    const role = await createRole();
    await follow(role.id);
    const login = access.issueTrustedSession(service.feishuPrincipal(openId, appId)!);
    const applicant = store.read().accounts[accountId];
    const rule = { kind: 'action' as const, module: 'inventory' as const, action: 'create' as const, buildings: ['B楼' as const], specialties: ['电气' as const] };
    await service.grantPersonnelPermissionRequest({ id: randomUUID(), version: 1, accountId, applicantIdentity: permissionApplicantIdentity(applicant, appId), permissions: [rule] },
      actor, { clientMutationId: randomUUID(), comment: '' });
    const updated = access.readSessionIdentity(login.token);
    expect(updated).toMatchObject({ expiresAt: login.expiresAt, principalFingerprint: login.principalFingerprint, principal: { accountId,
      authorizationVersion: applicant.version + 1, effectiveAuthorization: { mode: 'independent', baseline: role.policy, overrides: {
        rules: [expect.objectContaining({ effect: 'allow', module: 'inventory', actions: ['create'], buildings: ['B楼'], specialties: ['电气'] })] } } } });
    expect(store.read().accounts[otherId].policySessionRefresh).toBeUndefined();
  });
  it('role rename refreshes display metadata without changing follower authorization versions',async()=>{
    const role=await createRole();await follow(role.id);const before=store.read().accounts[accountId];
    await service.saveAuthorizationRole(roleRequest({id:role.id,name:'合成新名称'}),actor);
    const after=store.read().accounts[accountId];expect(after.version).toBe(before.version);
    expect(after.effectiveAuthorization!.templateVersion).toBeGreaterThan(before.effectiveAuthorization!.templateVersion!);
    expect(after.effectiveAuthorization!.baseline).toEqual(before.effectiveAuthorization!.baseline);
  });
  it('stop-assignment does not remove followers; referenced and built-in roles cannot be deleted',async()=>{
    const role=await createRole();await follow(role.id);
    await service.saveAuthorizationRole(roleRequest({id:role.id,enabled:false}),actor);
    await expect(follow(role.id,otherId)).rejects.toThrow('停止新增分配');
    await expect(follow(role.id)).resolves.toBeDefined();
    await expect(service.saveAuthorizationRole(roleRequest({id:role.id,enabled:false,deleted:true}),actor)).rejects.toThrow('仍被账号引用');
    const builtin=service.authorizationRoles().roles.find(item=>item.id==='builtin-editor')!;
    await expect(service.saveAuthorizationRole(roleRequest({id:builtin.id,name:builtin.name,description:builtin.description,policy:builtin.policy,deleted:true}),actor)).rejects.toThrow('内置角色不能删除');
  });
  it('deletes a followed login without changing the linked login, then releases its role while retaining the old policy', async () => {
    const role = await createRole();
    const personnelId = 'local-external-' + 'b'.repeat(64);
    const members = { appId, snapshotAt: Date.now(), people: [], employees: [], personnelComplete: true,
      activeMembers: [{ name: '合成人员甲', openId, passwordAccountId: personnelId }],
      externalEmployees: [{ id: personnelId, name: '合成人员甲', active: true, passwordHash: hashAccessPassword('synthetic-linked-name') }] };
    await service.synchronizePersonnel(members);
    await follow(role.id);
    const before = store.read(), prior = service.feishuPrincipal(openId, appId)!;
    const token = access.issueTrustedSession(prior);
    const remove = accountRequest(accountId, { deleted: true, enabled: false, authorizationBinding: before.accounts[accountId].authorizationBinding,
      authorizationOverrides: before.accounts[accountId].authorizationOverrides });
    await service.saveAccount(remove, actor);
    await service.saveAccount(remove, actor);
    expect(store.read().accounts[personnelId]).toEqual(before.accounts[personnelId]);
    expect(store.read().accounts[accountId]).toMatchObject({ enabled: false, deleted: true, version: prior.authorizationVersion! + 1,
      authorizationBinding: { mode: 'independent', policy: before.accounts[accountId].effectiveAuthorization!.baseline } });
    expect(access.renew(token.token)).toBeNull();
    await expect(service.saveAccount(accountRequest(accountId, { enabled: true }), actor)).rejects.toThrow('不能通过编辑恢复');
    expect(service.authorizationRoles().roles.find(item => item.id === role.id)?.followerCount).toBe(1);
    await service.saveAccount(accountRequest(personnelId, detachAuthorization(service.effectiveAuthorization(personnelId).after)), actor);
    await service.saveAuthorizationRole(roleRequest({ id: role.id, deleted: true }), actor);
    expect(store.read().accounts[accountId].effectiveAuthorization!.baseline).toEqual(before.accounts[accountId].effectiveAuthorization!.baseline);
  });
  it('blocks both direct and automatic new assignments to a stopped builtin role, then assigns on the next enabled sync', async () => {
    await createRole();
    const siteMember = service.authorizationRoles().roles.find(item => item.id === 'builtin-site_member')!;
    const change = ({ id, name, description, policy }: typeof siteMember, enabled: boolean) => roleRequest({ id, name, description, policy, enabled });
    const newOpenId = 'ou_synthetic_unassigned', newId = 'feishu-' + feishuIdentityFingerprint(appId, newOpenId);
    const directory = { appId, snapshotAt: Date.now(), people: [], employees: [], personnelComplete: true, activeMembers: [
      { name: '合成新增人员', openId: newOpenId, passwordAccountId: 'local-external-' + 'a'.repeat(64) }] };
    await service.saveAuthorizationRole(change(siteMember, false), actor);
    await service.synchronizePersonnel(directory);
    expect(store.read().accounts[newId]).toBeUndefined();
    await expect(service.saveAccount(accountRequest(accountId, { role: 'purchase_admin' }), actor)).resolves.toBeDefined();
    const stopped = service.authorizationRoles().roles.find(item => item.id === 'builtin-editor')!;
    await service.saveAuthorizationRole(change(stopped, false), actor);
    await expect(service.saveAccount(accountRequest(accountId, { role: 'editor' }), actor)).rejects.toThrow('停止新增分配');
    await service.saveAuthorizationRole(change(siteMember, true), actor);
    await service.synchronizePersonnel(directory);
    expect(service.feishuPrincipal(newOpenId, appId)?.role).toBe('site_member');
  });
  it('does not retain engineer privileges after a verified demotion even while assignment of the lower role is stopped', async () => {
    const memberOpenId = 'ou_synthetic_demoted', id = 'feishu-' + feishuIdentityFingerprint(appId, memberOpenId);
    const member = { name: '合成转岗人员', openId: memberOpenId, passwordAccountId: 'local-external-' + 'a'.repeat(64) };
    const sync = (activeMembers: typeof member[]) => service.synchronizePersonnel({ appId, snapshotAt: Date.now(), people: [], employees: [], personnelComplete: true, activeMembers });
    const engineer = { ...member, engineerScope: { buildings: ['A楼' as const], specialties: ['暖通' as const] } };
    await sync([engineer]);
    expect(service.feishuPrincipal(memberOpenId, appId)?.role).toBe('professional_engineer');
    const { id: templateId, name, description, policy } = service.authorizationRoles().roles.find(item => item.id === 'builtin-site_member')!;
    await service.saveAuthorizationRole(roleRequest({ id: templateId, name, description, policy, enabled: false }), actor);
    await sync([member]);
    expect(store.read().accounts[id]).toMatchObject({ role: 'guest', authorizationBinding: { mode: 'independent', policy: { nativeRole: null, pages: [], rules: [] } } });
    await service.saveAuthorizationRole(roleRequest({ id: templateId, name, description, policy, enabled: true }), actor);
    await sync([member]);
    expect(service.feishuPrincipal(memberOpenId, appId)?.role).toBe('site_member');
  });
  it('rejects duplicate and width/case-equivalent role labels', async () => {
    const role = await createRole();
    await expect(service.saveAuthorizationRole(roleRequest({ name: role.name }), actor)).rejects.toThrow('同名权限角色');
    await service.saveAuthorizationRole(roleRequest({ id: role.id, name: 'Ops' }), actor);
    await expect(service.saveAuthorizationRole(roleRequest({ name: 'ＯＰＳ' }), actor)).rejects.toThrow('同名权限角色');
  });
  it('only suggests unique usable name-login accounts and removes a name immediately after administrative disablement', async () => {
    const hash = hashAccessPassword('synthetic-directory-login');
    const [valid, ineligible, duplicateA, duplicateB] = ['a', 'b', 'c', 'd'].map(letter => 'local-external-' + letter.repeat(64));
    const rows = [{ id: valid, name: '合成可用', active: true, passwordHash: hash },
      { id: ineligible, name: '合成飞书入口', active: false },
      { id: duplicateA, name: '合成同名', active: true, passwordHash: hash },
      { id: duplicateB, name: '合成同名', active: true, passwordHash: hash }];
    expect(service.personnelLoginNames()).toEqual({ names: [], snapshotAt: null });
    await service.synchronizePersonnel({ appId, snapshotAt: Date.now(), people: [], employees: [], personnelComplete: true, externalEmployees: rows });
    expect(service.personnelLoginNames()).toEqual({ names: ['合成可用'], snapshotAt: expect.any(Number) });
    await service.saveAccount(accountRequest(valid, { enabled: false }), actor);
    expect(service.personnelLoginNames().names).toEqual([]);
  });
  it('custom templates cannot import an implicit native administrator identity',async()=>{
    await expect(service.saveAuthorizationRole(roleRequest({policy:{...policy(),nativeRole:'admin'}}),actor)).rejects.toThrow();
    expect(existsSync(store.filePath)).toBe(false);
  });
  it('stale saves fail without partial role or account updates',async()=>{
    const role=await createRole();const stale=roleRequest({id:role.id});await follow(role.id);const before=readFileSync(store.filePath);
    await expect(service.saveAuthorizationRole(stale,actor)).rejects.toThrow('配置已更新');expect(readFileSync(store.filePath)).toEqual(before);
  });
  it('departure blocks old and fresh identities; confirmed return still needs administrator reactivation',async()=>{
    await createRole();const old=access.issueTrustedSession(service.feishuPrincipal(openId,appId)!);
    const snapshot=(inactive:boolean)=>({appId,people:[],snapshotAt:Date.now(),personnelComplete:true,employees:[{openId,name:'合成人员甲',position:'设施主管',specialties:'电气',inactive}]});
    await service.synchronizePersonnel(snapshot(true));expect(service.feishuPrincipal(openId,appId)).toBeNull();
    expect(service.canUseFeishuGuestIdentity(accountId,appId)).toBe(false);expect(service.canUseFeishuBusinessIdentity(accountId,appId)).toBe(false);expect(access.renew(old.token)).toBeNull();
    await service.synchronizePersonnel(snapshot(false));expect(service.feishuPrincipal(openId,appId)).toBeNull();
    await expect(service.saveAccount(accountRequest(accountId,{enabled:true}),actor)).rejects.toThrow('管理员明确确认');
    await service.saveAccount(accountRequest(accountId,{enabled:true,confirmReactivation:true}),actor);
    expect(service.feishuPrincipal(openId,appId)?.role).toBe('editor');expect(service.canUseFeishuGuestIdentity(accountId,appId)).toBe(true);
  });
  it('unconfigured identities cannot return through legacy OAuth guest fallback after departure',async()=>{
    const unknown='ou_profiles_unknown',id=`feishu-${feishuIdentityFingerprint(appId,unknown)}`;
    const old=access.issueTrustedSession({role:'guest',purchaseBuilding:null,feishuAppId:appId,accountId:id,displayName:'合成未知人员'});
    const values:Record<string,string>={FEISHU_APP_ID:appId,FEISHU_APP_SECRET:'synthetic-only',FEISHU_ACCESS_APPROVED_GRANTS_ENABLED:'false',PUBLIC_BASE_URL:'https://fixture.example.test'};
    const http={axiosRef:{post:jest.fn().mockResolvedValue({data:{code:0,access_token:'synthetic-token'}}),get:jest.fn().mockResolvedValue({data:{code:0,data:{open_id:unknown,name:'合成未知人员'}}})}};
    const oauth=new FeishuAccessService({get:(key:string)=>values[key]} as never,http as never,service);
    await expect(oauth.exchangeAuthorizationCode('synthetic-before')).resolves.toMatchObject({role:'guest',accountId:id});
    const snapshot=(inactive:boolean)=>({appId,people:[],snapshotAt:Date.now(),personnelComplete:true,employees:[{openId:unknown,name:'合成未知人员',position:'',specialties:'',inactive}]});
    await service.synchronizePersonnel(snapshot(true));expect(service.canUseFeishuGuestIdentity(id,appId)).toBe(false);
    expect(access.renew(old.token)).toBeNull();await expect(oauth.exchangeAuthorizationCode('synthetic-retired')).rejects.toMatchObject({code:'identity_inactive'});
    await service.synchronizePersonnel(snapshot(false));expect(service.canUseFeishuGuestIdentity(id,appId)).toBe(false);
    await expect(oauth.exchangeAuthorizationCode('synthetic-returned')).rejects.toMatchObject({code:'identity_inactive'});
  });
  it('name-password and mapped Feishu logins both fail after departure and require explicit reactivation',async()=>{
    const personnelId=`local-external-${'a'.repeat(64)}`,passwordHash=hashAccessPassword('synthetic-person-password');
    const snapshot=(inactive:boolean)=>({appId,people:[],snapshotAt:Date.now(),personnelComplete:true,employees:[{openId,name:'合成人员甲',position:'设施主管',specialties:'电气',inactive}],
      externalEmployees:[{id:personnelId,name:'合成人员甲',passwordHash,active:true}],activeMembers:inactive?[]:[{name:'合成人员甲',openId,passwordAccountId:personnelId}],
      employmentState:{complete:true,entries:[{personnelIdentity:personnelId,openId,inactive}]}});
    await service.synchronizePersonnel(snapshot(false));const old=await access.login({employeeName:'合成人员甲',password:'synthetic-person-password'},'synthetic-person-before');
    const values:Record<string,string>={FEISHU_APP_ID:appId,FEISHU_APP_SECRET:'synthetic-only',FEISHU_ACCESS_APPROVED_GRANTS_ENABLED:'false',PUBLIC_BASE_URL:'https://fixture.example.test'};
    const oauth=new FeishuAccessService({get:(key:string)=>values[key]} as never,{axiosRef:{post:jest.fn().mockResolvedValue({data:{code:0,access_token:'synthetic-token'}}),get:jest.fn().mockResolvedValue({data:{code:0,data:{open_id:openId,name:'合成人员甲'}}})}} as never,service);
    await service.synchronizePersonnel(snapshot(true));expect(access.renew(old.token)).toBeNull();
    await expect(access.login({employeeName:'合成人员甲',password:'synthetic-person-password'},'synthetic-person-retired')).rejects.toThrow();
    await expect(oauth.exchangeAuthorizationCode('synthetic-mapped-retired')).rejects.toMatchObject({code:'identity_inactive'});
    await service.synchronizePersonnel(snapshot(false));await expect(access.login({employeeName:'合成人员甲',password:'synthetic-person-password'},'synthetic-person-returned')).rejects.toThrow();
    await service.saveAccount(accountRequest(accountId,{enabled:true,confirmReactivation:true}),actor);
    await expect(access.login({employeeName:'合成人员甲',password:'synthetic-person-password'},'synthetic-person-confirmed')).resolves.toMatchObject({principal:{accountId:personnelId}});
    await expect(oauth.exchangeAuthorizationCode('synthetic-mapped-confirmed')).resolves.toMatchObject({accountId});
  });
  it('departure blocks the actual callback entry before any new approval or external write',async()=>{
    await service.synchronizePersonnel({appId,people:[],snapshotAt:Date.now(),personnelComplete:true,employees:[{openId,name:'合成人员甲',position:'设施主管',specialties:'电气',inactive:true}]});
    expect(()=>assertFeishuBusinessIdentity(service,openId)).toThrow('当前人员不可办理');
    const path=join(root,'leave-ledger.json'),leaveStore=new LeaveWorkflowStore(path,path);
    await leaveStore.acceptApplication({clientMutationId:'synthetic-retirement-callback',recordId:'recRetirementCallback',snapshot:{applicantName:'合成申请人',applicantOpenId:'ou_synthetic_applicant',applicantPersonRecordId:'recSyntheticApplicant',applicantNotificationOpenIds:['ou_synthetic_applicant'],building:'C楼',position:'运维值班员',leaveType:'年假',startAt:'2026-10-28T09:00:00+08:00',endAt:'2026-10-28T18:00:00+08:00',leaveHours:8,approvalDayCount:1,reason:'合成验证'}});
    const before=readFileSync(path),gateway={updateLeaveRecord:jest.fn()};
    const workflow=new LeaveWorkflowService(leaveStore,gateway as never,{} as never,undefined,service);
    await expect(workflow.acceptApprovalAction({eventId:'synthetic-blocked-event',recordId:'recRetirementCallback',stageKey:'supervisor',stageVersion:1,actorOpenId:openId,actorName:'合成人员甲',messageId:'om_synthetic_retired',action:'reject',rejectionReason:'合成验证'})).rejects.toThrow('当前人员不可办理');
    expect(readFileSync(path)).toEqual(before);expect(gateway.updateLeaveRecord).not.toHaveBeenCalled();
  });
  it('manual template assignments survive personnel role synchronization',async()=>{
    const role=await createRole();await follow(role.id);
    await service.synchronizePersonnel({appId,people:[],snapshotAt:Date.now(),personnelComplete:true,employees:[{openId,name:'合成人员甲',position:'电气工程师',specialties:'电气',inactive:false}],activeMembers:[{name:'合成人员甲',openId,passwordAccountId:`local-external-${'a'.repeat(64)}`,engineerScope:{buildings:['B楼'],specialties:['电气']}}]});
    expect(store.read().accounts[accountId]).toMatchObject({role:'guest',authorizationBinding:{mode:'follow',templateId:role.id},permissionSource:'manual'});
  });
  it('editing exceptions alone marks an existing personnel-derived role as manual',async()=>{
    const current=jest.mocked(defaults.defaultAccessAccounts).mock.results[0].value as Record<string,stores.StoredAccount>;
    current[accountId].permissionSource='personnel';
    await createRole();
    const personal={...overrides(),rules:[{id:'personal-deny',module:'knowledge' as const,actions:['read' as const],effect:'deny' as const,buildings:null,specialties:null}]};
    await follow('builtin-editor',accountId,personal);
    expect(store.read().accounts[accountId]).toMatchObject({role:'editor',permissionSource:'manual',authorizationOverrides:personal});
    await service.synchronizePersonnel({appId,people:[],snapshotAt:Date.now(),personnelComplete:true,employees:[{openId,name:'合成人员甲',position:'电气工程师',specialties:'电气',inactive:false}],activeMembers:[{name:'合成人员甲',openId,passwordAccountId:`local-external-${'a'.repeat(64)}`,engineerScope:{buildings:['B楼'],specialties:['电气']}}]});
    expect(store.read().accounts[accountId]).toMatchObject({role:'editor',permissionSource:'manual',authorizationOverrides:personal});
  });
});

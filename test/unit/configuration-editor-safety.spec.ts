import type { ReactElement, ReactNode } from 'react';
import type { AccessConfigurationResponse, ManagedAccount } from '../../shared/access-configuration.interface';
import type { AuthorizationRoleList, EffectiveAuthorization } from '../../shared/authorization-profile';
import type { PersonnelOverview, PersonnelReadOnlyPreview } from '../../shared/personnel-preview.interface';
import { BUILDING_ADMIN_BUILDINGS } from '../../shared/access-control.interface';
import { canPerformBusinessAction } from '../../shared/business-permissions';
import { editAuthorizationAction } from '../../client/src/pages/SystemConfiguration/authorization-editing';

// Exercise the real component callbacks and retained state; browser focus/paint is a separate acceptance check.
const mockSlots: unknown[] = [];
let mockCursor = 0;
let mockEffectsEnabled = false;
const mockPendingEffects = new Map<number, () => void>();
const mockFrames = new Map<number, FrameRequestCallback>();
let mockFrameId = 0;
const originalFrame = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
const originalCancelFrame = Object.getOwnPropertyDescriptor(globalThis, 'cancelAnimationFrame');
jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useState: (initial: unknown) => {
    const slot = mockCursor++;
    if (!(slot in mockSlots)) mockSlots[slot] = typeof initial === 'function' ? initial() : initial;
    return [mockSlots[slot], (next: any) => { mockSlots[slot] = typeof next === 'function' ? next(mockSlots[slot]) : next; }];
  },
  useRef: (initial: unknown) => { const slot = mockCursor++; if (!(slot in mockSlots)) mockSlots[slot] = { current: initial }; return mockSlots[slot]; },
  useMemo: (factory: () => unknown, dependencies: unknown[]) => {
    const slot = mockCursor++, previous = mockSlots[slot] as { value: unknown; dependencies: unknown[] } | undefined;
    if (!previous || dependencies.some((value, index) => !Object.is(value, previous.dependencies[index]))) mockSlots[slot] = { value: factory(), dependencies };
    return (mockSlots[slot] as { value: unknown }).value;
  },
  useDeferredValue: (value: unknown) => value,
  useEffect: (factory: () => void | (() => void), dependencies: unknown[]) => {
    const slot = mockCursor++, previous = mockSlots[slot] as { dependencies: unknown[]; cleanup?: () => void } | undefined;
    if (!previous || dependencies.some((value, index) => !Object.is(value, previous.dependencies[index]))) {
      const state = { dependencies, cleanup: previous?.cleanup }; mockSlots[slot] = state;
      if (mockEffectsEnabled) mockPendingEffects.set(slot, () => { state.cleanup?.(); state.cleanup = factory() || undefined; });
    }
  },
}));
jest.mock('../../shared/permission-matrix', () => { const actual = jest.requireActual('../../shared/permission-matrix'); return { ...actual, buildPermissionMatrix: jest.fn(actual.buildPermissionMatrix) }; });
jest.mock('../../client/src/pages/SystemConfiguration/api', () => ({ loadAccountAuthorization: jest.fn(), previewAccountAuthorization: jest.fn(), saveAccount: jest.fn(), loadPersonnelPreview: jest.fn() }));
jest.mock('../../client/src/pages/SystemConfiguration/permission-matrix.css', () => ({}));

import { isValidElement } from 'react';
import { DiscardPermissionDraft } from '../../client/src/pages/SystemConfiguration/DiscardPermissionDraft';
import { AccountEditor } from '../../client/src/pages/SystemConfiguration/AccountEditor';
import { PersonPicker } from '../../client/src/pages/SystemConfiguration/PersonPicker';
import { PermissionEditor } from '../../client/src/pages/SystemConfiguration/PermissionEditor';
import { PermissionMatrixPanel } from '../../client/src/pages/SystemConfiguration/PermissionMatrixPanel';
import { PermissionComparison, PersonnelPreviewPanel, permissionTemplateSummary } from '../../client/src/pages/SystemConfiguration/PersonnelPreviewPanel';
import { PersonnelRecordSelect } from '../../client/src/pages/SystemConfiguration/PersonnelRecordSelect';
import { loadPersonnelPreview, previewAccountAuthorization, saveAccount } from '../../client/src/pages/SystemConfiguration/api';
import { buildPermissionMatrix } from '../../shared/permission-matrix';
import { accountAssignmentLabel, accountDirectoryUnconfirmed, isExternalFeishuAccount } from '../../client/src/pages/SystemConfiguration/configuration-helpers';

function nodes(node: ReactNode): ReactElement<any>[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!isValidElement<any>(node)) return [];
  return [node, ...nodes(node.props.children)];
}
function words(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(words).join('');
  return isValidElement<any>(node) ? words(node.props.children) : '';
}
const button = (tree: ReactNode, label: string) => nodes(tree).find(node => typeof node.props.onClick === 'function' && words(node.props.children) === label)!;
const field = (tree: ReactNode, label: string) => nodes(tree).find(node => node.props['aria-label'] === label)!;
const editor = (tree: ReactNode) => nodes(tree).find(node => node.type === PermissionEditor && node.props.label === undefined)!;
const render = <T,>(factory: () => T): T => { mockCursor = 0; return factory(); };
const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
function enableMatrixEffects() {
  mockEffectsEnabled = true; jest.useFakeTimers();
  Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: jest.fn((callback: FrameRequestCallback) => { const id = ++mockFrameId; mockFrames.set(id, callback); return id; }) });
  Object.defineProperty(globalThis, 'cancelAnimationFrame', { configurable: true, value: jest.fn((id: number) => { mockFrames.delete(id); }) });
}
function effects() { const pending = [...mockPendingEffects.values()]; mockPendingEffects.clear(); for (const effect of pending) effect(); }
function frames() { const pending = [...mockFrames.values()]; mockFrames.clear(); for (const callback of pending) callback(0); }
function completeMatrix(draw: () => ReactElement<any>) { render(draw); effects(); frames(); jest.runAllTimers(); return render(draw); }
const empty = () => ({ rules: [], allowPages: [], denyPages: [] });
const original = (): EffectiveAuthorization => ({
  mode: 'follow', templateId: 'synthetic-role-a', templateVersion: 2,
  baseline: { nativeRole: null, pages: ['/nantong-base'], rules: [], grantSnapshots: [{
    baseline: { nativeRole: 'professional_engineer', pages: ['/inventory-management'], rules: [] },
    overrides: empty(), overrideLayers: [{ ...empty(), denyPages: ['/operations-kb'] }],
    scope: { building: 'A楼', buildings: ['A楼'], specialties: ['电气'] },
  }] },
  overrides: { ...empty(), denyPages: ['/meeting-management'] },
});
function fixture() {
  const authorization = original();
  const account: ManagedAccount = { id: 'synthetic-account', name: '合成人员', kind: 'feishu', openId: 'ou_synthetic', role: 'guest', building: null, enabled: true, deleted: false, version: 3, source: 'configuration', effectiveAuthorization: authorization };
  const data: AccessConfigurationResponse = { revision: 7, appId: 'cli_synthetic', accounts: [account], cardRules: [], audit: [] };
  const roles: AuthorizationRoleList = { revision: 7, roles: [
    { id: 'synthetic-role-a', name: '合成角色甲', description: '', enabled: true, builtin: false, version: 2, followerCount: 1, policy: authorization.baseline },
    { id: 'synthetic-role-b', name: '合成角色乙', description: '', enabled: true, builtin: false, version: 1, followerCount: 0, policy: { nativeRole: null, pages: ['/architecture'], rules: [] } },
  ] };
  return { account, data, roles, people: [], onClose: jest.fn(), onSaved: jest.fn() };
}

describe('unified configuration editor safety boundaries', () => {
  beforeEach(() => { mockSlots.length = 0; mockCursor = 0; mockEffectsEnabled = false; mockPendingEffects.clear(); mockFrames.clear(); jest.clearAllMocks(); (buildPermissionMatrix as jest.Mock).mockImplementation(jest.requireActual('../../shared/permission-matrix').buildPermissionMatrix); });
  afterEach(() => {
    for (const slot of mockSlots) if (slot && typeof slot === 'object' && 'cleanup' in slot) (slot as { cleanup?: () => void }).cleanup?.();
    jest.useRealTimers();
    if (originalFrame) Object.defineProperty(globalThis, 'requestAnimationFrame', originalFrame); else Reflect.deleteProperty(globalThis, 'requestAnimationFrame');
    if (originalCancelFrame) Object.defineProperty(globalThis, 'cancelAnimationFrame', originalCancelFrame); else Reflect.deleteProperty(globalThis, 'cancelAnimationFrame');
  });
  it('keeps the feature selected on edit and protects an unsaved personal grant on cancel or close', () => {
    const props = fixture();
    const draw = () => AccountEditor({ ...props, initialPage: '/inventory-management', initialModule: 'inventory' });
    const prompt = (tree: ReactNode) => nodes(tree).find(node => node.type === DiscardPermissionDraft)!.props;
    const start = editor(render(draw));
    expect(start.props).toMatchObject({ initialPage: '/inventory-management', initialModule: 'inventory' });
    const previous = props.account.effectiveAuthorization!;
    const overrides = { ...previous.overrides, allowPages: ['/architecture'] };
    start.props.onChange({ ...previous, overrides });
    button(render(draw), '取消').props.onClick();
    const warning = prompt(render(draw));
    expect(warning.open).toBe(true);
    expect(props.onClose).not.toHaveBeenCalled();
    warning.onResume();
    const resumed = render(draw);
    expect(prompt(resumed).open).toBe(false);
    expect(editor(resumed).props.value.overrides).toEqual(overrides);
    field(resumed, '关闭').props.onClick();
    const final = prompt(render(draw));
    expect(final.open).toBe(true);
    final.onDiscard();
    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(saveAccount).not.toHaveBeenCalled();
  });
  it('separates the permitted building from the rest of the scope in the personal editor', () => {
    const tree = render(() => PermissionEditor({
      initialPage: '/inventory-management',
      principal: { role: 'inventory_admin', purchaseBuilding: 'A楼', buildings: ['A楼'] },
      value: { mode: 'follow', baseline: { nativeRole: 'inventory_admin', pages: ['/inventory-management'], rules: [] }, overrides: empty() },
    }));
    const inventory = nodes(tree).find(item => item.props.module?.id === 'inventory')!;
    mockSlots.length = 0;
    const detail = words(render(() => (inventory.type as (props: any) => ReactNode)(inventory.props)));
    expect(detail).toContain('来自角色 · 其余未授权');
    expect(detail).toContain('A楼 · 全部专业');
  });
  it('previews scoped inventory access on a role before a specific person is chosen', () => {
    const tree = render(() => PermissionEditor({
      template: true, initialPage: '/inventory-management',
      principal: { role: 'inventory_admin', purchaseBuilding: null },
      value: { mode: 'independent', baseline: { nativeRole: 'inventory_admin', pages: ['/inventory-management'], rules: [] }, overrides: empty() },
    }));
    expect(words(tree)).toContain('按任职范围开放');
    expect(words(tree)).not.toContain('不可进入');
  });
  it('shows automatic customization before saving and can restore the unedited role and original restrictions', () => {
    const props = fixture(), draw = () => AccountEditor(props);
    const previous = props.account.effectiveAuthorization!;
    editor(render(draw)).props.onChange({...previous,overrides:{...previous.overrides,
      rules:[{id:'extra-test',module:'training',actions:['read'],buildings:null,specialties:null,effect:'allow'}]}});
    const draft=render(draw);
    expect(button(draft,'自定义（保存后生效）').props.disabled).toBe(true);
    button(draft,'跟随角色').props.onClick();
    expect(editor(render(draw)).props.value).toEqual(previous);
    expect(saveAccount).not.toHaveBeenCalled();
  });
  it('detaches the complete baseline, layered grants, scopes and personal exceptions without a live template link', () => {
    const props = fixture(), tree = render(() => AccountEditor(props));
    button(tree, '转为自定义').props.onClick();
    const value = editor(render(() => AccountEditor(props))).props.value as EffectiveAuthorization;
    expect(value).toEqual({ mode: 'independent', baseline: props.account.effectiveAuthorization!.baseline, overrides: props.account.effectiveAuthorization!.overrides });
    expect(value.baseline).not.toBe(props.account.effectiveAuthorization!.baseline);
    expect(value.baseline.grantSnapshots![0].scope).not.toBe(props.account.effectiveAuthorization!.baseline.grantSnapshots![0].scope);
    expect(value.overrides).not.toBe(props.account.effectiveAuthorization!.overrides);
    props.roles = { ...props.roles, roles: props.roles.roles.map(role => ({ ...role, version: role.version + 1, policy: { nativeRole: null, pages: [], rules: [] } })) };
    expect(editor(render(() => AccountEditor(props))).props.value).toEqual(value);
  });
  it('explicitly switching templates keeps personal exceptions and replaces, rather than unions, the old baseline', () => {
    const props = fixture(), tree = render(() => AccountEditor(props));
    field(tree, '选择角色模板').props.onChange({ target: { value: 'synthetic-role-b' } });
    const value = editor(render(() => AccountEditor(props))).props.value as EffectiveAuthorization;
    expect(value).toMatchObject({ mode: 'follow', templateId: 'synthetic-role-b', templateVersion: 1 });
    expect(value.baseline).toEqual(props.roles.roles[1].policy);
    expect(value.baseline).not.toHaveProperty('grantSnapshots');
    expect(value.overrides).toEqual(props.account.effectiveAuthorization!.overrides);
    expect(saveAccount).not.toHaveBeenCalled();
  });
  it('personal allow is additive; restricting inherited all-building read requires denying the other buildings', () => {
    const base: EffectiveAuthorization = { mode: 'follow', templateId: 'synthetic-all-buildings', templateVersion: 1,
      baseline: { nativeRole: null, pages: [], rules: [{ id: 'all-read', module: 'inventory', effect: 'allow', actions: ['read'], buildings: null, specialties: null }] }, overrides: empty() };
    const allowA = editAuthorizationAction(base, false, { module: 'inventory', buildings: ['A楼'], specialties: null }, 'read', 'allow', () => 'allow-a');
    const canRead = (value: EffectiveAuthorization, building: string) => canPerformBusinessAction({ role: 'guest', effectiveAuthorization: value }, { module: 'inventory', action: 'read', building, specialty: '电气' });
    expect(canRead(allowA, 'A楼')).toBe(true); expect(canRead(allowA, 'B楼')).toBe(true);
    const onlyA = editAuthorizationAction(base, false, { module: 'inventory', buildings: BUILDING_ADMIN_BUILDINGS.filter(building => building !== 'A楼'), specialties: null }, 'read', 'deny', () => 'deny-others');
    for (const building of BUILDING_ADMIN_BUILDINGS) expect(canRead(onlyA, building)).toBe(building === 'A楼');
    expect(onlyA.baseline).toBe(base.baseline); expect(base.overrides.rules).toEqual([]);
  });
  it('retains the draft but blocks save when the account changes during a configuration refresh', () => {
    const props = fixture(), tree = render(() => AccountEditor(props));
    const draft = { ...editor(tree).props.value, overrides: { ...empty(), denyPages: ['/meeting-management', '/operations-kb'] } };
    editor(tree).props.onChange(draft);
    props.data = { ...props.data, revision: 8, accounts: [{ ...props.account, version: 4 }] };
    const updated = render(() => AccountEditor(props));
    expect(editor(updated).props.value).toBe(draft);
    expect(words(updated)).toContain('该账号已发生变化');
    expect(nodes(updated).find(node => node.props.type === 'submit')!.props.disabled).toBe(true);
    expect(saveAccount).not.toHaveBeenCalled();
  });
  it('shows the new account version conflict instead of repeating an obsolete refresh prompt', async () => {
    const props = fixture(), tree = render(() => AccountEditor(props));
    (saveAccount as jest.Mock).mockRejectedValueOnce(Object.assign(new Error('请刷新配置'), {status: 409}));
    nodes(tree).find(node => node.type === 'form')!.props.onSubmit({ preventDefault: jest.fn() }); await flush();
    expect(words(render(() => AccountEditor(props)))).toContain('请刷新配置');
    props.data = { ...props.data, revision: 8, accounts: [{ ...props.account, version: 4 }] };
    const updated = render(() => AccountEditor(props));
    expect(words(updated)).toContain('请关闭并重新打开后编辑');
    expect(words(updated)).not.toContain('请刷新配置');
    expect(nodes(updated).find(node => node.props.type === 'submit')!.props.disabled).toBe(true);
  });
  it('cannot replace an existing authorization with empty overrides while its effective profile is unavailable', () => {
    const props = fixture();
    props.account.effectiveAuthorization = undefined;
    const tree = render(() => AccountEditor(props));
    expect(field(tree, '选择角色模板').props.disabled).toBe(true);
    expect(button(tree, '自定义').props.disabled).toBe(true);
    expect(nodes(tree).find(node => node.props.type === 'submit')!.props.disabled).toBe(true);
  });
  it.each([
    [400, '请求包含服务端不支持的字段，请确认页面与服务端版本一致后重试'],
    [409, '配置版本已变化'],
  ])('preserves name, scope, permissions and mutation identity after HTTP %i without closing', async (status, message) => {
    const props = { ...fixture(), external: true };
    const authorization = original(); authorization.templateId = 'builtin-professional_engineer'; authorization.baseline.nativeRole = 'professional_engineer';
    props.account = { ...props.account, external: true, role: 'professional_engineer', building: 'A楼', buildings: ['A楼'], specialties: ['电气'], effectiveAuthorization: authorization };
    props.data = { ...props.data, accounts: [props.account] };
    props.roles = { ...props.roles, roles: props.roles.roles.map((role, index) => index === 0 ? { ...role, id: authorization.templateId!, builtin: true, policy: authorization.baseline } : role) };
    let tree = render(() => AccountEditor(props));
    nodes(tree).find(node => node.props.id === 'config-account-name')!.props.onChange({ target: { value: '合成草稿姓名' } });
    const selectScope = (title: string, option: string) => {
      const scope = nodes(tree).find(node => node.type === 'fieldset' && words(node.props.children).startsWith(title))!;
      const label = nodes(scope).find(node => node.type === 'label' && words(node.props.children) === option)!;
      nodes(label).find(node => node.type === 'input')!.props.onChange({ target: { checked: true } });
    };
    selectScope('任职楼栋', 'B楼'); selectScope('任职专业', '暖通');
    const draft: EffectiveAuthorization = { ...editor(tree).props.value, overrides: { ...empty(), denyPages: ['/meeting-management'], rules: [{ id: 'synthetic-draft-permission', module: 'inventory', actions: ['update'], effect: 'deny', buildings: ['B楼'], specialties: ['暖通'] }] } };
    editor(tree).props.onChange(draft);
    (saveAccount as jest.Mock).mockRejectedValue(Object.assign(new Error(message), { status }));
    tree = render(() => AccountEditor(props));
    expect(words(tree)).not.toContain('核对权限');
    expect(nodes(tree).find(node => node.props.type === 'submit')!.props.disabled).toBe(false);
    nodes(tree).find(node => node.type === 'form')!.props.onSubmit({ preventDefault: jest.fn() }); await flush();
    tree = render(() => AccountEditor(props));
    expect(words(tree)).toContain(message);
    expect(editor(tree).props.value).toEqual(draft);
    expect(editor(tree).props.principal).toMatchObject({ purchaseBuilding: 'A楼', buildings: ['A楼', 'B楼'], specialties: ['电气', '暖通'] });
    expect(nodes(tree).find(node => node.props.id === 'config-account-name')!.props.value).toBe('合成草稿姓名');
    expect(tree.props.open).toBe(true);
    expect(props.onClose).not.toHaveBeenCalled(); expect(props.onSaved).not.toHaveBeenCalled();
    const first = (saveAccount as jest.Mock).mock.calls[0][0];
    expect(first).toMatchObject({ name: '合成草稿姓名', building: 'A楼', buildings: ['A楼', 'B楼'], specialties: ['电气', '暖通'], authorizationBinding: { mode: 'follow', templateId: authorization.templateId }, authorizationOverrides: draft.overrides });
    for (const readOnlyField of ['preview', 'fingerprint', 'effectiveAuthorization', 'source', 'version', 'passwordConfigured']) expect(first).not.toHaveProperty(readOnlyField);
    nodes(tree).find(node => node.type === 'form')!.props.onSubmit({ preventDefault: jest.fn() }); await flush();
    expect(saveAccount).toHaveBeenCalledTimes(2);
    expect(previewAccountAuthorization).not.toHaveBeenCalled();
    expect((saveAccount as jest.Mock).mock.calls[1][0]).toEqual(first);
    expect((saveAccount as jest.Mock).mock.calls[1][0].clientMutationId).toBe(first.clientMutationId);
    expect(props.onClose).not.toHaveBeenCalled(); expect(props.onSaved).not.toHaveBeenCalled();
    expect(props.account.name).toBe('合成人员'); expect(props.account.buildings).toEqual(['A楼']);
  });
  it('does not convert an existing account missing from the directory to external on save', async () => {
    const props = { ...fixture(), external: true };
    expect(isExternalFeishuAccount(props.account)).toBe(false);
    expect(accountDirectoryUnconfirmed(props.account, new Set())).toBe(true);
    expect(accountDirectoryUnconfirmed(props.account, new Set([props.account.openId!]))).toBe(false);
    expect(accountAssignmentLabel(props.account)).toBe('按功能授权');
    const tree = render(() => AccountEditor(props));
    expect(editor(tree).props.principal.accountId).toBe(props.account.id);
    expect(words(tree)).not.toContain('Open ID 必须来自当前飞书应用');
    nodes(tree).find(node => node.type === 'form')!.props.onSubmit({ preventDefault: jest.fn() }); await flush();
    expect(saveAccount).toHaveBeenCalledTimes(1);
    expect((saveAccount as jest.Mock).mock.calls[0][0]).not.toHaveProperty('external');
  });
  it('keeps the stable account locked while delayed personnel data fills its identity, preserving the draft', async () => {
    const props = fixture();
    props.account.appId = props.data.appId;
    const account = { ...props.account, openId: undefined };
    const tree = render(() => AccountEditor({ ...props, account, data: { ...props.data, accounts: [account] } }));
    expect(nodes(tree).find(node => node.type === PersonPicker)!.props.locked).toBe(true);
    const draft = { ...original(), overrides: { ...empty(), allowPages: ['/operations-architecture'] } };
    editor(tree).props.onChange(draft);
    const people = [{ openId: props.account.openId!, name: '目录姓名' }];
    const enriched = render(() => AccountEditor({ ...props, account, people }));
    expect(nodes(enriched).find(node => node.type === PersonPicker)!.props.name).toBe('目录姓名');
    expect(editor(enriched).props.value).toEqual(draft);
    nodes(enriched).find(node => node.type === 'form')!.props.onSubmit({ preventDefault: jest.fn() }); await flush();
    expect((saveAccount as jest.Mock).mock.calls[0][0]).toMatchObject({
      id: account.id, name: '目录姓名', openId: people[0].openId, authorizationOverrides: draft.overrides,
    });
  });
  it('prevents assigning an administrator template to a non-administrator through the editor', () => {
    const props = fixture();
    props.roles.roles.push({ ...props.roles.roles[1], id: 'admin', policy: { nativeRole: 'admin', pages: [], rules: [] } });
    const tree = render(() => AccountEditor(props));
    expect(nodes(tree).find(node => node.type === 'option' && node.props.value === 'admin')!.props.disabled).toBe(true);
    field(tree, '选择角色模板').props.onChange({ target: { value: 'admin' } });
    expect(editor(render(() => AccountEditor(props))).props.value.templateId).toBe('synthetic-role-a');
  });
  it.each([
    ['inventory', '/inventory-management', 'update', '操作已允许，但主页面未开放'],
    ['purchase', '/purchase-inventory-management', 'create', '可从独立申请入口提交本人申请'],
  ] as const)('distinguishes operation allowed without a main entry for %s', (module, path, action, expected) => {
    const profile: EffectiveAuthorization = { mode: 'follow', templateId: 'synthetic-role-no-read', templateVersion: 1,
      baseline: { nativeRole: null, pages: [], rules: [] }, overrides: { ...empty(), rules: [
        { id: 'synthetic-action-only', effect: 'allow', module, actions: [action], buildings: ['B楼'], specialties: ['电气'] },
      ] } };
    const tree = render(() => PermissionEditor({ value: profile, principal: { role: 'guest', purchaseBuilding: null, accountId: 'synthetic-account' }, initialPage: path }));
    const node = nodes(tree).find(item => item.props.module?.id === module)!;
    mockSlots.length = 0;
    expect(words(render(() => (node.type as (props: any) => ReactNode)(node.props)))).toContain(expected);
  });
  it('requires an explicit choice for several roles of the same type and labels duplicate names', () => {
    const props = fixture();
    props.roles.roles[1].name = props.roles.roles[0].name;
    let tree = render(() => AccountEditor(props));
    button(tree, '转为自定义').props.onClick();
    tree = render(() => AccountEditor(props));
    button(tree, '跟随角色').props.onClick();
    tree = render(() => AccountEditor(props));
    expect(editor(tree).props.value.mode).toBe('independent');
    expect(words(tree)).toContain('同类型有多个角色');
    expect(words(field(tree, '选择角色模板'))).toContain('synthetic-role-a');
    expect(words(field(tree, '选择角色模板'))).toContain('synthetic-role-b');
  });
  it.each([
    ['/immersive-sandbox', '实境沙盘', '默认可浏览与运行仿真'],
    ['/attendance-corrections', '考勤补卡', '默认可办本人补卡'],
  ])('distinguishes the default signed-in entry from an explicit restriction for %s', (path, label, note) => {
    const value: EffectiveAuthorization = { mode: 'independent', baseline: { nativeRole: null, pages: [], rules: [] }, overrides: empty() };
    const onChange = jest.fn();
    const tree = render(() => PermissionEditor({ value, principal: { role: 'guest', purchaseBuilding: null }, initialPage: path, onChange }));
    expect(words(tree)).toContain(note);
    expect(words(tree)).toContain('未单独配置');
    const policy = nodes(tree).find(node => node.props.label === `${label}读取权限`)!;
    expect(policy.props.value).toBe('inherit');
    policy.props.onChange('deny');
    expect(onChange).toHaveBeenCalledWith({ ...value, overrides: { ...value.overrides, denyPages: [path] } });
  });
  it('deletes only the saved account and never sends an unsaved identity or permission edit', async () => {
    const props = fixture();
    props.account.external = true;
    let tree = render(() => AccountEditor(props));
    nodes(tree).find(node => node.props.id === 'config-account-name')!.props.onChange({ target: { value: '' } });
    editor(tree).props.onChange({ ...props.account.effectiveAuthorization, overrides: { ...empty(), denyPages: ['/operations-kb'] } });
    tree = render(() => AccountEditor(props));
    button(tree, '确认删除').props.onClick(); await flush();
    expect((saveAccount as jest.Mock).mock.calls[0][0]).toMatchObject({ id: props.account.id, name: props.account.name, deleted: true, enabled: false });
    expect((saveAccount as jest.Mock).mock.calls[0][0]).not.toHaveProperty('authorizationOverrides');
  });
  it('saves directly once, without a permission preview or a second manual confirmation', async () => {
    const props = fixture();
    let finish!: (value: typeof props.data) => void;
    (saveAccount as jest.Mock).mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const tree = render(() => AccountEditor(props));
    const form = nodes(tree).find(node => node.type === 'form')!;
    form.props.onSubmit({ preventDefault: jest.fn() });
    form.props.onSubmit({ preventDefault: jest.fn() });
    expect(saveAccount).toHaveBeenCalledTimes(1);
    expect(previewAccountAuthorization).not.toHaveBeenCalled();
    expect(props.onSaved).not.toHaveBeenCalled();
    finish(props.data); await flush();
    expect(props.onSaved).toHaveBeenCalledWith(props.data, props.account.id);
  });
  it('does not restore a deleted authorization when an old record is opened', async () => {
    const props = fixture();
    props.account = { ...props.account, deleted: true, enabled: false };
    props.data = { ...props.data, accounts: [props.account] };
    const tree = render(() => AccountEditor(props));
    expect(nodes(tree).find(node => node.props.type === 'submit')!.props.disabled).toBe(true);
    nodes(tree).find(node => node.type === 'form')!.props.onSubmit({ preventDefault: jest.fn() }); await flush();
    expect(saveAccount).not.toHaveBeenCalled();
  });
  it('matrix detail switching and closing leave filters and the underlying rows intact without a write', () => {
    enableMatrixEffects();
    const props = fixture(), onEditAccount = jest.fn();
    const draw = () => PermissionMatrixPanel({ data: props.data, templates: props.roles.roles, onEditAccount });
    field(render(draw), '搜索矩阵人员或角色').props.onChange({ target: { value: '合成人员' } });
    let tree = completeMatrix(draw), cells = nodes(tree).filter(node => node.props['data-matrix-cell']);
    const trigger = { getBoundingClientRect: () => ({}), isConnected: true, focus: jest.fn() };
    cells[0].props.onClick({ currentTarget: trigger }); tree = render(draw);
    expect(tree.props.open).toBe(true);
    cells = nodes(tree).filter(node => node.props['data-matrix-cell']);
    cells[1].props.onClick({ currentTarget: trigger }); tree = render(draw);
    expect(field(tree, '搜索矩阵人员或角色').props.value).toBe('合成人员');
    expect(nodes(tree).filter(node => node.props['data-matrix-cell'])[1].props['aria-expanded']).toBe(true);
    tree.props.onOpenChange(false); tree = render(draw);
    expect(tree.props.open).toBe(false); expect(field(tree, '搜索矩阵人员或角色').props.value).toBe('合成人员');
    expect(onEditAccount).not.toHaveBeenCalled(); expect(saveAccount).not.toHaveBeenCalled();
  });
  it('handover preview returns to the same selected people and back to the cached preview without another request', async () => {
    const overview = { directoryVersion: 'synthetic-1', configurationRevision: 7, people: [
      { person: { id: 'from', name: '合成前任', active: true } }, { person: { id: 'to', name: '合成接任', active: true } },
    ], duties: [] } as unknown as PersonnelOverview;
    const result = { from: overview.people[0].person, to: overview.people[1].person, conflicts: [], warnings: [], permissions: [], pending: [], excluded: [], checks: [] } as unknown as PersonnelReadOnlyPreview;
    (loadPersonnelPreview as jest.Mock).mockResolvedValue(result);
    const draw = () => PersonnelPreviewPanel({ overview, initialFrom: 'from', revision: 7, onRefresh: jest.fn(), onBack: jest.fn() });
    let tree = render(draw);
    nodes(tree).find(node => node.type === PersonnelRecordSelect && node.props.label === '接任人员')!.props.onChange('to');
    button(render(draw), '生成预览').props.onClick(); await flush(); tree = render(draw);
    button(tree, '返回人员选择').props.onClick(); tree = render(draw);
    expect(nodes(tree).filter(node => node.type === PersonnelRecordSelect).map(node => node.props.value)).toEqual(['from', 'to']);
    button(tree, '返回预览').props.onClick(); tree = render(draw);
    expect(button(tree, '返回人员选择')).toBeDefined(); expect(loadPersonnelPreview).toHaveBeenCalledTimes(1);
    expect(saveAccount).not.toHaveBeenCalled();
  });
  it('describes V2 snapshots instead of the guest transport role or an invented all-campus scope', () => {
    const template = { role: 'guest' as const, building: null, sourceVersion: 3, pagePaths: [], effectiveAuthorization: { ...original(), mode: 'independent' as const } };
    expect(permissionTemplateSummary(template)).toEqual({ label: '独立权限（无默认角色）', scope: '规则范围见逐项权限' });
    expect(permissionTemplateSummary({ ...template, effectiveAuthorization: original() }).label).toBe('角色权限快照（无默认角色）');
    expect(permissionTemplateSummary({ role: 'professional_engineer', building: 'B楼', specialties: ['电气'], sourceVersion: 1, pagePaths: [] }).scope).toBe('B楼 · 电气');
    const comparison = PermissionComparison({ value: { sourceAccountId: 'source', targetAccountId: 'target', source: template, before: template, after: template } as PersonnelReadOnlyPreview['permissions'][number] });
    expect(words(comparison)).toContain('独立权限（无默认角色）');
    expect(words(comparison)).toContain('当前单据的申请归属、办理职责和状态要求');
  });
  it('matrix popover and handover comparison expose each independent read module without duplicating single-module reads', () => {
    enableMatrixEffects();
    const props = fixture();
    const effective: EffectiveAuthorization = { mode: 'independent', baseline: { nativeRole: null, pages: [], rules: [{ id: 'schedule-only', module: 'monthly_schedule', effect: 'allow', actions: ['read'], buildings: null, specialties: null }] }, overrides: empty() };
    props.data = { ...props.data, accounts: [{ ...props.account, effectiveAuthorization: effective }] };
    const draw = () => PermissionMatrixPanel({ data: props.data });
    let tree = completeMatrix(draw);
    field(tree, '合成人员 · 人员保障权限详情').props.onClick({ currentTarget: { getBoundingClientRect: () => ({}) } });
    tree = render(draw);
    const detail = nodes(tree).find(node => node.props.row && node.props.column && node.props.onCloseFocus)!;
    const detailTree = (detail.type as (props: any) => ReactNode)(detail.props);
    expect(words(detailTree)).toContain('排班总览 · 查看');
    expect(words(detailTree)).toContain('考勤与工时 · 查看');
    expect(words(detailTree)).toContain('人员排班明细 · 查看');
    expect(words(detailTree)).toContain('排班人员详细资料 · 查看');
    expect(words(detailTree)).toContain('变更记录附件 · 查看');
    expect(words(detailTree)).toContain('未授权查看');
    const template = { role: 'guest' as const, building: null, sourceVersion: 1, pagePaths: ['/monthly-schedule'], effectiveAuthorization: effective };
    const comparison = PermissionComparison({ value: { sourceAccountId: 'source', targetAccountId: 'target', source: template, before: template, after: template } as PersonnelReadOnlyPreview['permissions'][number] });
    expect(words(comparison)).toContain('排班总览 · 查看'); expect(words(comparison)).toContain('考勤与工时 · 查看');
    expect(words(comparison)).toContain('未授权查看'); expect(words(comparison)).not.toContain('运维知识库 · 查看');
  });
  it('paints a pending state before computing and publishes only the complete visible-page batch', () => {
    enableMatrixEffects(); (buildPermissionMatrix as jest.Mock).mockReturnValue([]);
    const props = fixture(); props.data = { ...props.data, accounts: Array.from({ length: 25 }, (_, index) => ({ ...props.account, id: `synthetic-${index}`, name: `合成人员${String(index).padStart(2, '0')}` })) };
    const draw = () => PermissionMatrixPanel({ data: props.data });
    let tree = render(draw);
    expect(words(tree)).toContain('正在计算权限'); expect(buildPermissionMatrix).not.toHaveBeenCalled();
    effects(); expect(buildPermissionMatrix).not.toHaveBeenCalled();
    frames(); expect(buildPermissionMatrix).not.toHaveBeenCalled();
    jest.runOnlyPendingTimers(); tree = render(draw);
    expect(buildPermissionMatrix).toHaveBeenCalledTimes(1); expect(nodes(tree).some(node => node.props['data-matrix-cell'])).toBe(false);
    jest.runAllTimers(); tree = render(draw);
    expect(buildPermissionMatrix).toHaveBeenCalledTimes(20); expect(words(tree)).not.toContain('正在计算权限');
    expect(nodes(tree).some(node => node.props['data-matrix-cell'])).toBe(true);
    effects(); frames(); jest.runAllTimers(); expect(buildPermissionMatrix).toHaveBeenCalledTimes(20);
  });
  it('cancels an old partial calculation on filter change and refuses a delayed callback even before effect cleanup', () => {
    enableMatrixEffects(); (buildPermissionMatrix as jest.Mock).mockReturnValue([]);
    const timeout = jest.spyOn(globalThis, 'setTimeout');
    const props = fixture(); props.data = { ...props.data, accounts: ['甲', '乙', '丙'].map(name => ({ ...props.account, id: `synthetic-${name}`, name: `合成${name}` })) };
    const draw = () => PermissionMatrixPanel({ data: props.data });
    render(draw); effects(); frames(); jest.runOnlyPendingTimers();
    const late = timeout.mock.calls[timeout.mock.calls.length - 1][0] as () => void;
    let tree = render(draw); field(tree, '搜索矩阵人员或角色').props.onChange({ target: { value: '合成乙' } }); tree = render(draw);
    const count = (buildPermissionMatrix as jest.Mock).mock.calls.length; late(); expect(buildPermissionMatrix).toHaveBeenCalledTimes(count);
    tree = completeMatrix(draw); expect(words(tree)).toContain('合成乙');
    const names = nodes(tree).filter(node => node.props['data-matrix-cell']).map(node => node.props['aria-label']);
    expect(names.length).toBeGreaterThan(0);
    expect(names.every(name => name.startsWith('合成乙'))).toBe(true);
    late(); expect(buildPermissionMatrix).toHaveBeenCalledTimes(count + 1); timeout.mockRestore();
  });
  it('resets the role filter between people and template views and only offers matching role types', () => {
    const props = fixture();
    props.data.accounts = [{ ...props.account, authorizationBinding: { mode: 'independent', policy: props.account.effectiveAuthorization!.baseline } }];
    const draw = () => PermissionMatrixPanel({ data: props.data, templates: props.roles.roles });
    let tree = render(draw);
    expect(nodes(field(tree, '矩阵角色筛选')).filter(node => node.type === 'option').map(node => node.props.value)).toEqual(['all', 'independent']);
    field(tree, '矩阵角色筛选').props.onChange({ target: { value: 'independent' } });
    tree = render(draw); expect(field(tree, '矩阵角色筛选').props.value).toBe('independent');
    button(tree, '角色').props.onClick();
    tree = render(draw); expect(field(tree, '矩阵角色筛选').props.value).toBe('all');
    expect(nodes(field(tree, '矩阵角色筛选')).filter(node => node.type === 'option').map(node => node.props.value)).toEqual(['all', 'template:synthetic-role-a', 'template:synthetic-role-b']);
  });
  it('invalidates completed rows on revision change and lets only the new account snapshot become visible', () => {
    enableMatrixEffects(); (buildPermissionMatrix as jest.Mock).mockReturnValue([]);
    const props = fixture(), draw = () => PermissionMatrixPanel({ data: props.data });
    let tree = completeMatrix(draw); expect(nodes(tree).some(node => node.props['data-matrix-cell'])).toBe(true);
    props.data = { ...props.data, revision: 8, accounts: [{ ...props.account, version: 4, name: '新版合成人员' }] };
    tree = render(draw); expect(words(tree)).toContain('正在计算权限'); expect(nodes(tree).some(node => node.props['data-matrix-cell'])).toBe(false);
    tree = completeMatrix(draw); expect(buildPermissionMatrix).toHaveBeenCalledTimes(2);
    const cell = nodes(tree).find(node => node.props['data-matrix-cell'])!; expect(cell.props['aria-label']).toContain('新版合成人员');
    cell.props.onClick({ currentTarget: { getBoundingClientRect: () => ({}) } }); tree = render(draw);
    expect(nodes(tree).find(node => node.props.row && node.props.column)!.props.row.subject.account.version).toBe(4);
  });
});

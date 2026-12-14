import type { AccessConfigurationResponse, ManagedAccount } from '@shared/access-configuration.interface';
import { BUILDING_ADMIN_BUILDINGS } from '@shared/access-control.interface';
import {
  businessModuleDefinition, configurableBusinessActions, createBusinessPermissionEvaluator,
  hasPersonalCrossInspectionPage, isSignedInBusinessPrincipal, personalPermissionPagePaths, validEffectiveAuthorization, validPersonalRules,
  type BusinessAction, type BusinessModule,
} from '@shared/business-permissions';
import { canReadPage, CROSS_INSPECTION_PAGE, effectiveAccountPagePaths, validPersonalPagePaths } from '@shared/page-access';
import { ATTENDANCE_CORRECTION_SELF_SERVICE_PAGE, canUseDefaultSandboxPage, canUseOwnAttendanceCorrection } from '@shared/staff-self-service-access';
import { canUseAliDrillReview } from '@shared/ali-drill-review-access';
import { ALI_DRILL_REVIEW_PAGE, ALI_DRILL_REVIEW_TITLE } from '@shared/ali-drill-review.interface';
import { IMMERSIVE_SANDBOX_PAGE } from '@shared/immersive-sandbox';
import { matrixAccountSubject, type MatrixTarget } from '@shared/permission-matrix';
import { PROFESSIONAL_SPECIALTIES } from '@shared/professional-access';
import { createOnlyApplicationPath } from '../../access/create-only-applications';
import { linkedAccountKey } from './configuration-helpers';

const targets = BUILDING_ADMIN_BUILDINGS.flatMap(building => PROFESSIONAL_SPECIALTIES.map(specialty => ({ building, specialty })));
export const accessStates = { active: '已授权', conditional: '有条件', hidden: '入口未开', none: '无权限', disabled: '停用', unknown: '待核实' } as const;
export const entryStates = { active: '入口已开', none: '入口未开', disabled: '停用', unknown: '待核实' } as const;
export const standalonePages = {
  [ATTENDANCE_CORRECTION_SELF_SERVICE_PAGE]: '考勤补卡',
  [IMMERSIVE_SANDBOX_PAGE]: '实境沙盘',
  [ALI_DRILL_REVIEW_PAGE]: ALI_DRILL_REVIEW_TITLE,
  [CROSS_INSPECTION_PAGE]: '交叉互查互纠',
} as const;
type StandalonePage = keyof typeof standalonePages;
export type FeatureSelection = BusinessModule | StandalonePage;
export function isStandalonePage(module: FeatureSelection): module is StandalonePage {
  return Object.prototype.hasOwnProperty.call(standalonePages, module);
}
export type AccessState = keyof typeof accessStates;
interface ActionScope { actions: BusinessAction[]; source: string; scope: string; }
interface FeatureAccount {
  account: ManagedAccount;
  key: string;
  state: AccessState;
  entry: boolean;
  direct?: boolean;
  grants: ActionScope[];
  restrictions: ActionScope[];
  notificationWarning?: string;
  condition?: string;
}

// A building can be combined with another one only if the exact set of specialties matches.
function scopeLabel(points: MatrixTarget[]) {
  if (!points.length) return '不分楼栋和专业';
  if (points.length === targets.length) return '全部楼栋 · 全部专业';
  const groups = new Map<string, string[]>();
  for (const building of BUILDING_ADMIN_BUILDINGS) {
    const specialties = points.filter(point => point.building === building).map(point => point.specialty);
    if (!specialties.length) continue;
    const label = specialties.length === PROFESSIONAL_SPECIALTIES.length ? '全部专业' : specialties.join('、');
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label)!.push(building);
  }
  return [...groups].map(([specialties, buildings]) =>
    (buildings.length === BUILDING_ADMIN_BUILDINGS.length ? '全部楼栋' : buildings.join('、')) + ' · ' + specialties
  ).join(' / ');
}

function addScope(list: ActionScope[], action: BusinessAction, source: string, points: MatrixTarget[]) {
  const scope = scopeLabel(points);
  const group = list.find(line => line.source === source && line.scope === scope);
  if (group) group.actions.push(action);
  else list.push({ actions: [action], source, scope });
}

export function prepareFeatureAccounts(data: AccessConfigurationResponse) {
  return data.accounts.map(account => {
    const { principal, enabled } = matrixAccountSubject(account);
    const key = linkedAccountKey(account, data.appId);
    const profile = principal.effectiveAuthorization;
    const loginIssue = account.reactivationRequired ? '需要重新启用'
      : account.kind === 'local' && account.passwordConfigured === false ? '未配置登录密码'
      : (account.kind === 'feishu' && account.appId !== data.appId ||
         account.loginMethod === 'personnel-password' && account.personnelAppId !== data.appId) ? '非当前应用账号' : undefined;
    const disabled = !enabled || !account.enabled || account.personnelActive === false || !!loginIssue;
    // Never fall back to a broad native role when a bound account lacks its server snapshot.
    const unknown = !disabled && !account.permissionsRevoked && (
      (!!account.authorizationBinding && !profile) ||
      (!!profile && !validEffectiveAuthorization(profile, principal.role === 'admin')) ||
      (principal.personalRules !== undefined && !validPersonalRules(principal.personalRules)) ||
      (!profile && account.pagePaths !== undefined && !validPersonalPagePaths(principal.role, account.pagePaths))
    );
    const paths = disabled || unknown ? [] : personalPermissionPagePaths(principal, profile ? [] :
      effectiveAccountPagePaths(principal.role, data.rolePageRules, account.permissionsRevoked ? undefined : account.pagePaths));
    return { account, key, disabled, loginIssue, unknown, paths, principal };
  });
}

type Accounts = ReturnType<typeof prepareFeatureAccounts>;

function standaloneAccess({ account, key, disabled, loginIssue, unknown, paths, principal }: Accounts[number], page: StandalonePage): FeatureAccount {
  const row: FeatureAccount = { account, key, entry: false, grants: [], restrictions: [],
    state: disabled ? 'disabled' : unknown ? 'unknown' : 'none', condition: loginIssue };
  if (disabled || unknown) return row;
  const denied = principal.effectiveAuthorization?.overrides.denyPages.includes(page);
  if (denied) {
    row.condition = '个人设置已明确限制此入口。';
    return row;
  }
  switch (page) {
    case ATTENDANCE_CORRECTION_SELF_SERVICE_PAGE:
      row.entry = canUseOwnAttendanceCorrection(principal);
      row.condition = row.entry ? '按登录身份开放。本人补卡需绑定考勤账号，审批仅限对应单据的审批人。' : '当前身份不符合本人补卡入口条件。';
      break;
    case IMMERSIVE_SANDBOX_PAGE: {
      const byIdentity = canUseDefaultSandboxPage(principal);
      row.entry = byIdentity || (isSignedInBusinessPrincipal(principal) && canReadPage(principal.role, page, paths));
      row.condition = row.entry ? (byIdentity ? '按登录身份开放。' : '按页面授权开放。') + '上传和删除仿真场景仅限管理员。' : '当前身份无可用的沙盘入口。';
      break;
    }
    case ALI_DRILL_REVIEW_PAGE:
      row.entry = canUseAliDrillReview(principal);
      row.condition = row.entry ? '非访客登录后默认可查看演练复盘。' : '访客不能进入演练复盘。';
      break;
    case CROSS_INSPECTION_PAGE: {
      const member = principal.role === 'site_member';
      row.entry = member ? hasPersonalCrossInspectionPage(principal) : canReadPage(principal.role, page, paths);
      row.condition = !row.entry ? '当前身份未开放交叉互查入口。' : member
        ? '基地成员专属入口。仅限本人在职楼栋，查看和编辑需核对人员及记录范围。'
        : '按页面授权开放。查看和编辑仍受风险排查的动作、楼栋和专业范围限制。';
      break;
    }
  }
  row.state = row.entry ? 'active' : 'none';
  return row;
}

export function featureAccessRows(accounts: Accounts, module: FeatureSelection): FeatureAccount[] {
  if (isStandalonePage(module)) return accounts.map(account => standaloneAccess(account, module));
  const definition = businessModuleDefinition(module);
  const actions = configurableBusinessActions(module);
  return accounts.map(({ account, key, disabled, loginIssue, unknown, paths, principal }) => {
    const entry = !disabled && !unknown && canReadPage(principal.role, definition.page, paths);
    const row: FeatureAccount = { account, key, entry, grants: [], restrictions: [],
      state: disabled ? 'disabled' : unknown ? 'unknown' : 'none' };
    if (disabled || unknown || !isSignedInBusinessPrincipal(principal)) return { ...row, condition: loginIssue };
    const decide = createBusinessPermissionEvaluator(principal);
    const profile = principal.effectiveAuthorization;
    const direct = !!profile && !!createOnlyApplicationPath(module);
    let withoutRead = false;
    const readable = new Set<MatrixTarget | undefined>();
    const inherited = profile?.baseline.grantSnapshots?.length;
    const labels = {
      role: inherited ? '基础授权含交接' : profile?.mode === 'independent' ? '自定义' : profile ? '角色模板' : '角色默认',
      allow: inherited ? '增补规则含交接' : '个人增补',
      deny: '明确限制',
    };
    // Evaluate this feature alone. Several features can share an entry, notably the schedule center.
    for (const action of actions) {
      const scopes = new Map<keyof typeof labels, MatrixTarget[]>();
      const globalNotify = action === 'notify' && ['purchase', 'inventory', 'contracts'].includes(module);
      for (const target of definition.scoped ? targets : [undefined]) {
        const { source, allowed } = decide({ module, action, ...target });
        if (source === 'none' || (!allowed && source !== 'deny')) continue;
        if (allowed) {
          if (action === 'read') readable.add(target);
          else if (action === 'create' && direct) row.direct = true;
          else if (!globalNotify && actions.includes('read') && !readable.has(target)) withoutRead = true;
        }
        if (!scopes.has(source)) scopes.set(source, []);
        if (target) scopes.get(source)!.push(target);
      }
      // Match assertGlobalBusinessOperation: each target must be allowed, across all sources combined.
      if (globalNotify) {
        const allowed = (scopes.get('allow')?.length ?? 0) + (scopes.get('role')?.length ?? 0);
        if (allowed > 0 && allowed < targets.length) {
          row.notificationWarning = '通知权限仅覆盖 ' + allowed + '/' + targets.length + ' 个楼栋与专业组合，无法发送全基地通知。';
          scopes.delete('role');
          scopes.delete('allow');
        }
      }
      for (const [source, points] of scopes) {
        addScope(source === 'deny' ? row.restrictions : row.grants, action, labels[source], points);
      }
    }
    // The member route has independent entry and rechecks the live employment directory at request time.
    if (module === 'risk' && !entry && hasPersonalCrossInspectionPage(principal)) {
      const mayEdit = targets.some(target => decide({ module, action: 'update', ...target }).source !== 'deny');
      row.state = 'conditional';
      row.grants = [{ actions: mayEdit ? ['read', 'update'] : ['read'], source: '交叉互查独立入口', scope: '仅本人在职楼栋' }];
      row.restrictions = row.restrictions.filter(line => line.actions.includes('update')).map(line => ({ ...line, actions: ['update'] }));
      row.condition = '进入互查时核对在职身份和所属楼栋，编辑还需符合记录限制。';
      return row;
    }
    if (!row.grants.length) return row;
    row.state = entry || row.direct ? 'active' : 'hidden';
    const granted = row.grants.flatMap(group => group.actions);
    if (!entry && row.direct) row.condition = '可从独立申请入口提交，主页面未开放。';
    else if (!entry) row.condition = '已有动作授权，请核对页面入口。';
    else if (withoutRead) row.condition = '部分操作没有同范围的查看权限，可能无法从列表找到数据。';
    else if (granted.some(action => !['read', 'refresh', 'export', 'notify'].includes(action))) {
      if (module === 'leave_requests' || module === 'overtime_requests') row.condition = '仅限本人申请。';
      else if (['purchase', 'inventory', 'contracts', 'system_reports', 'construction', 'file_publication'].includes(module)) {
        row.condition = '办理还需符合单据状态及本人职责。';
      } else if (!profile && principal.role !== 'admin') row.condition = '办理时还需核对原业务角色条件。';
    }
    return row;
  });
}

export function featureAccessCount(groups: FeatureAccount[][]) {
  let people = 0, shared = 0;
  for (const group of groups) {
    const active = group.find(row => row.state === 'active');
    if (!active) continue;
    if (active.account.kind === 'local' && !active.account.loginMethod) shared++;
    else people++;
  }
  return { people, shared };
}

export function featureAccessGroups(rows: FeatureAccount[], search: string, action: BusinessAction | '', state: AccessState | '') {
  const keyword = search.trim().toLowerCase();
  const groups = new Map<string, FeatureAccount[]>();
  for (const row of rows) {
    if (state && row.state !== state || action && !row.grants.some(line => line.actions.includes(action))) continue;
    if (!groups.has(row.key)) groups.set(row.key, []);
    groups.get(row.key)!.push(row);
  }
  const order = Object.keys(accessStates);
  return [...groups.values()]
    .filter(group => group.some(({ account }) => account.name.toLowerCase().includes(keyword)))
    .map(group => group.sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state)))
    .sort(([a], [b]) => order.indexOf(a.state) - order.indexOf(b.state) || a.account.name.localeCompare(b.account.name, 'zh-CN'));
}

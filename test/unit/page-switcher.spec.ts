import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { createPermissionCatalog } from '../../shared/permission-catalog';
import type { AccessPrincipal } from '../../shared/access-control.interface';
import { CREATE_ONLY_APPLICATIONS } from '../../client/src/access/create-only-applications';
import { canReadPage, PAGE_ACCESS_ROLES } from '../../shared/page-access';
import { IMMERSIVE_SCENE_CSP, UPS_BYPASS_SCENE } from '../../shared/immersive-sandbox';
import { canAccessSessionPage, hasSignedInSelfServiceIdentity } from '../../client/src/access/access-policy';

import {
  NAVIGATION_DOMAINS,
  PAGE_REGISTRY,
  findNavigationPage,
  getAccessibleNavigationDomains,
  getAccessibleSwitcherPages,
  getNavigationBrowserTitle,
} from '../../client/src/navigation/page-switcher';

const EXPECTED_DOMAIN_LABELS = [
  '平台门户',
  '运营指挥',
  '人员保障',
  '运维质量',
  '设备运维',
  '采‑供‑存',
  '知识交付',
] as const;

it.each(CREATE_ONLY_APPLICATIONS)('exposes the exact $module application across both menus without granting the list', ({module,path}) => {
  const actor: AccessPrincipal = {role:'guest',purchaseBuilding:null,accountId:'fixture',effectiveAuthorization:{
    mode:'independent',baseline:{nativeRole:null,pages:[],rules:[]},
    overrides:{allowPages:[],denyPages:[],rules:[{id:'allow',effect:'allow',module,actions:['create'],buildings:null,specialties:null}]},
  }};
  const parent=path.split('/apply/')[0];
  const menu=(signedIn:boolean, pages:string[]=[])=>getAccessibleSwitcherPages(actor.role,pages,signedIn,actor).map(row=>row.path);
  expect(menu(true)).toEqual([path]);
  expect(getAccessibleNavigationDomains(actor.role,[],true,actor).flatMap(domain=>domain.pages.map(row=>row.path))).toEqual([path]);
  expect(menu(false)).toEqual([]);
  expect(canReadPage(actor.role,parent,[])).toBe(false);
  expect(menu(true,[parent])).toEqual([parent]);
  actor.effectiveAuthorization!.overrides.denyPages=[parent];
  expect(menu(true)).toEqual([]);
});

it('registers the training sandbox as a separately grantable knowledge-delivery page', () => {
  const path = '/immersive-sandbox';
  const scenePath = path + '/ups-maintenance-bypass';
  expect(findNavigationPage(path)).toMatchObject({ label: '实境沙盘', domainKey: 'knowledge' });
  expect(getNavigationBrowserTitle(path)).toContain('知识交付 · 实境沙盘');
  expect(findNavigationPage(scenePath)?.path).toBe(path);
  expect(getNavigationBrowserTitle(scenePath)).toBe(getNavigationBrowserTitle(path));
  expect(createPermissionCatalog().pages.find((page) => page.path === path)).toMatchObject({
    label: '实境沙盘', kind: 'static', modules: [],
  });
  for (const role of PAGE_ACCESS_ROLES) {
    expect(canReadPage(role, path)).toBe(canReadPage(role, '/operations-kb'));
    expect(canReadPage(role, scenePath)).toBe(canReadPage(role, path));
  }
  expect(canReadPage('site_member', scenePath, [path])).toBe(true);
  expect(canReadPage('site_member', scenePath, ['/operations-kb'])).toBe(false);
  expect(getAccessibleSwitcherPages('site_member', [path]).map((page) => page.path)).toContain(path);
  expect(getAccessibleSwitcherPages('site_member', ['/operations-kb']).map((page) => page.path)).not.toContain(path);
  const router = readFileSync(resolve(process.cwd(), 'client/src/app.tsx'), 'utf8');
  expect(router).toContain('path="/immersive-sandbox" element={<ImmersiveSandboxPage />}');
  expect(router).toContain('path="/immersive-sandbox/:sceneId" element={<ImmersiveSandboxPage />}');
});

it('ships the byte-identical UPS simulation as an isolated static resource', () => {
  const asset = readFileSync(resolve(process.cwd(), 'client/public', UPS_BYPASS_SCENE));
  expect(createHash('sha256').update(asset).digest('hex')).toBe('133f1d8f819f203623e3e1def00503cd163e78f50f926c089267b0df69a27af9');
  expect(IMMERSIVE_SCENE_CSP).toContain('sandbox allow-scripts');
  expect(IMMERSIVE_SCENE_CSP).not.toContain('allow-same-origin');
  expect(IMMERSIVE_SCENE_CSP).toContain('connect-src data: blob:');
});

const EXPECTED_ADMIN_PATHS = [
  '/nantong-base',
  '/operations-architecture',
  '/today-focus-checklist',
  '/today-operations-panorama',
  '/monthly-operations',
  '/campus-operations-dashboard',
  '/monthly-schedule',
  '/attendance-corrections',
  '/organization',
  '/emergency-contacts',
  '/training-certification-management',
  '/construction-management',
  '/risk-inspection-dashboard/cross',
  '/risk-inspection-dashboard',
  '/ali-drill-review',
  '/quality-assessment',
  '/monthly-alarm-overview',
  'https://www.sm.sjhl.online:8787/',
  '/equipment-lifecycle-dashboard',
  '/equipment-ledger-management',
  '/threshold-management',
  '/equipment-patrol-dashboard',
  '/purchase-inventory-management',
  '/inventory-management',
  '/operations-tools-management',
  '/contract-management',
  '/operations-kb',
  '/file-publication',
  '/immersive-sandbox',
  '/meeting-management',
  '/system-monthly-report',
  '/ali-monthly-report',
] as const;

const EXPECTED_ADMIN_SWITCHER_PATHS = EXPECTED_ADMIN_PATHS.filter(
  (path) =>
    path !== '/today-focus-checklist' &&
    path !== '/emergency-contacts' &&
    path !== '/attendance-corrections' &&
    path !== '/risk-inspection-dashboard/cross' &&
    path !== '/equipment-lifecycle-dashboard',
);

function readSource(path: string): string {
  return readFileSync(resolve(__dirname, '../..', path), 'utf8');
}

describe('global page navigation directory', () => {
  it('keeps desktop domain popovers focused on application entries', () => {
    const source = readSource('client/src/components/GlobalNavigation.tsx');

    expect(source).toContain('showDomainHeader = true');
    expect(source).toContain('showDomainHeader={false}');
    expect(source).toContain('`${domain.label}应用入口`');
  });

  it('keeps the approved seven domains and registered pages in one deterministic order', () => {
    expect(NAVIGATION_DOMAINS.map((domain) => domain.label)).toEqual(
      EXPECTED_DOMAIN_LABELS,
    );
    expect(PAGE_REGISTRY).toHaveLength(EXPECTED_ADMIN_PATHS.length);
    expect(PAGE_REGISTRY.map((page) => page.path)).toEqual(
      EXPECTED_ADMIN_PATHS,
    );
    expect(new Set(PAGE_REGISTRY.map((page) => page.path)).size).toBe(
      EXPECTED_ADMIN_PATHS.length,
    );
    expect(
      PAGE_REGISTRY.every((page) =>
        NAVIGATION_DOMAINS.some((domain) => domain.key === page.domainKey),
      ),
    ).toBe(true);

    const groupedPages = getAccessibleNavigationDomains('admin');
    expect(groupedPages.map((domain) => domain.label)).toEqual(
      EXPECTED_DOMAIN_LABELS,
    );
    expect(groupedPages.map((domain) => domain.pages.length)).toEqual([
      2, 3, 3, 5, 4, 4, 6,
    ]);
    expect(
      groupedPages.flatMap((domain) => domain.pages.map((page) => page.path)),
    ).toEqual(EXPECTED_ADMIN_SWITCHER_PATHS);
  });

  it('keeps the emergency directory route registered without listing it in the app switcher', () => {
    expect(findNavigationPage('/emergency-contacts')?.path).toBe('/emergency-contacts');
    expect(getAccessibleSwitcherPages('admin').map(page => page.path)).not.toContain('/emergency-contacts');
    expect(getAccessibleSwitcherPages('guest').map(page => page.path)).not.toContain('/emergency-contacts');
  });

  it('places the twin graph first in equipment operations and opens it as a safe external link', () => {
    const equipmentPages = getAccessibleNavigationDomains('admin').find(
      (domain) => domain.key === 'equipment',
    )?.pages;
    const navigationSource = readSource(
      'client/src/components/GlobalNavigation.tsx',
    );

    expect(
      equipmentPages?.map((page) => ({
        label: page.label,
        path: page.path,
        external: Reflect.get(page, 'external') === true,
      })),
    ).toEqual([
      {
        label: '孪生图谱',
        path: 'https://www.sm.sjhl.online:8787/',
        external: true,
      },
      {
        label: '设备台账管理',
        path: '/equipment-ledger-management',
        external: false,
      },
      {
        label: '阈值管理',
        path: '/threshold-management',
        external: false,
      },
      {
        label: '设备轮巡',
        path: '/equipment-patrol-dashboard',
        external: false,
      },
    ]);
    expect(navigationSource).toContain('target="_blank"');
    expect(navigationSource).toContain('rel="noopener noreferrer"');
  });

  it('shows guest pages in domain order while keeping restricted pages hidden', () => {
    const pages = getAccessibleSwitcherPages('guest');

    expect(pages.map((page) => page.path)).toEqual([
      '/nantong-base',
      '/monthly-schedule',
    ]);
    expect(
      getAccessibleNavigationDomains('guest').map((domain) => domain.label),
    ).toEqual(['平台门户', '人员保障']);
    expect(
      getAccessibleSwitcherPages('site_member').find((page) => page.path === '/today-operations-panorama')?.label,
    ).toBe('今日航图');
    expect(getAccessibleSwitcherPages('site_member').map((page) => page.path)).toContain('/risk-inspection-dashboard/cross');
    expect(getAccessibleSwitcherPages('site_member', ['/attendance-corrections']).map((page) => page.path)).toContain('/attendance-corrections');
    expect(getAccessibleSwitcherPages('site_member', ['/monthly-schedule']).map((page) => page.path)).not.toContain('/attendance-corrections');
    expect(getAccessibleSwitcherPages('site_member', ['/monthly-schedule', '/attendance-corrections']).map((page) => page.path)).toEqual(['/monthly-schedule']);
    expect(findNavigationPage('/attendance-corrections?requestId=fixture')?.label).toBe('考勤补卡');
    expect(getAccessibleSwitcherPages('site_member').map((page) => page.path)).not.toContain('/risk-inspection-dashboard');
    expect(findNavigationPage('/risk-inspection-dashboard/cross')?.label).toBe('交叉互查互纠');
    expect(
      pages.some((page) => page.path === '/campus-operations-dashboard'),
    ).toBe(false);
    expect(pages.some((page) => page.path === '/duty-staff-repair')).toBe(
      false,
    );
  });

  it('displays the server-authorized self-service entries for approved accounts without a built-in role', () => {
    const paths = ['/nantong-base', '/attendance-corrections', '/immersive-sandbox'];
    const approved = { role: 'guest' as const, principalFingerprint: 'synthetic-approved', expiresAt: Date.now() + 60_000 };
    const signedIn = hasSignedInSelfServiceIdentity(approved);
    expect(signedIn).toBe(true);
    expect(getAccessibleSwitcherPages(approved.role, paths, signedIn).map(page => page.path)).toEqual(paths);
    expect(getAccessibleNavigationDomains(approved.role, paths, signedIn).map(domain => domain.key)).toEqual(['platform', 'people', 'knowledge']);
    expect(canAccessSessionPage(approved.role, '/immersive-sandbox/ups-maintenance-bypass', paths, signedIn)).toBe(true);
    expect(canAccessSessionPage(approved.role, '/attendance-corrections?requestId=synthetic', paths, signedIn)).toBe(true);
    expect(getAccessibleSwitcherPages(approved.role, paths, false).map(page => page.path)).toEqual(['/nantong-base']);
    expect(canAccessSessionPage('guest', '/immersive-sandbox/ups-maintenance-bypass', paths, false)).toBe(false);
    expect(canAccessSessionPage('guest', '/attendance-corrections', paths, false)).toBe(false);
    expect(canAccessSessionPage('guest', '/ATTENDANCE-CORRECTIONS/?requestId=synthetic', paths, false)).toBe(false);
    expect(hasSignedInSelfServiceIdentity({ ...approved, expiresAt: null })).toBe(false);
    expect(hasSignedInSelfServiceIdentity({ ...approved, expiresAt: Date.now() - 1 })).toBe(false);
    expect(hasSignedInSelfServiceIdentity({ ...approved, requiresPasswordChange: true })).toBe(false);
    expect(getAccessibleSwitcherPages(approved.role, ['/nantong-base'], signedIn).map(page => page.path)).toEqual(['/nantong-base']);
  });

  it('keeps purchase administrators inside the same domain ordering', () => {
    expect(
      getAccessibleSwitcherPages('purchase_admin').map((page) => page.path),
    ).toEqual([
      '/nantong-base',
      '/today-operations-panorama',
      '/monthly-operations',
      '/monthly-schedule',
      '/construction-management',
      '/ali-drill-review',
      '/purchase-inventory-management',
      '/contract-management',
      '/system-monthly-report',
    ]);
    expect(
      getAccessibleNavigationDomains('purchase_admin').map(
        (domain) => domain.label,
      ),
    ).toEqual([
      '平台门户',
      '运营指挥',
      '人员保障',
      '运维质量',
      '采‑供‑存',
      '知识交付',
    ]);
  });

  it('matches known child routes to their single global entry', () => {
    expect(
      findNavigationPage('/meeting-management/nantong-weekly')?.label,
    ).toBe('议事航迹');
    expect(
      getAccessibleSwitcherPages('guest').some(
        (page) => page.path === '/meeting-management',
      ),
    ).toBe(false);
    expect(
      getNavigationBrowserTitle('/meeting-management/nantong-weekly'),
    ).toBe('南通全景运维平台 · 知识交付 · 议事航迹');
    expect(findNavigationPage('/today-focus-checklist')?.path).toBe(
      '/today-focus-checklist',
    );
    expect(findNavigationPage('/schedule-calendar')?.path).toBe(
      '/today-focus-checklist',
    );
    expect(findNavigationPage('/contract-management/frameworks')?.path).toBe(
      '/contract-management',
    );
    expect(findNavigationPage('/operations-kb/results')?.path).toBe(
      '/operations-kb',
    );
    expect(findNavigationPage('/operations-kb/records/record-123')?.path).toBe(
      '/operations-kb',
    );
    expect(findNavigationPage('/duty-staff-repair')).toBeUndefined();
    expect(findNavigationPage('/contract-management-other')).toBeUndefined();
  });

  it('derives browser titles from the same domain and page registry', () => {
    expect(getNavigationBrowserTitle('/purchase-inventory-management')).toBe(
      '南通全景运维平台 · 采‑供‑存 · 采购管理',
    );
    expect(getNavigationBrowserTitle('/contract-management/frameworks')).toBe(
      '南通全景运维平台 · 采‑供‑存 · 合同管理',
    );
    expect(getNavigationBrowserTitle('/today-focus-checklist')).toBe(
      '南通全景运维平台 · 运营指挥 · 今日重点',
    );
    expect(getNavigationBrowserTitle('/schedule-calendar')).toBe(
      '南通全景运维平台 · 运营指挥 · 今日重点',
    );
    expect(getNavigationBrowserTitle('/not-registered')).toBeUndefined();
  });
});

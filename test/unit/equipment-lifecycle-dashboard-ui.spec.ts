import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';

import { canAccessPage } from '../../client/src/access/access-policy';
import {
  getAccessibleNavigationDomains,
  getAccessibleSwitcherPages,
} from '../../client/src/navigation/page-switcher';
import type { AccessRole } from '../../shared/access-control.interface';

function readSource(relativePath: string): string {
  const path = join(process.cwd(), relativePath);
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

type RouteNode = ts.JsxElement | ts.JsxSelfClosingElement;

function getStandaloneDashboardRoute(appSource: string) {
  const sourceFile = ts.createSourceFile(
    'app.tsx',
    appSource,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const isRouteNode = (node: ts.Node): node is RouteNode => {
    if (ts.isJsxElement(node)) {
      return node.openingElement.tagName.getText(sourceFile) === 'Route';
    }
    return (
      ts.isJsxSelfClosingElement(node) &&
      node.tagName.getText(sourceFile) === 'Route'
    );
  };
  const getRouteAttribute = (route: RouteNode, name: string) =>
    (ts.isJsxElement(route)
      ? route.openingElement.attributes.properties
      : route.attributes.properties
    ).find(
      (property): property is ts.JsxAttribute =>
        ts.isJsxAttribute(property) &&
        property.name.getText(sourceFile) === name,
    );
  const getElementExpressionText = (route: RouteNode) => {
    const initializer = getRouteAttribute(route, 'element')?.initializer;
    return initializer &&
      ts.isJsxExpression(initializer) &&
      initializer.expression
      ? initializer.expression.getText(sourceFile)
      : null;
  };
  const getPath = (route: RouteNode) => {
    const initializer = getRouteAttribute(route, 'path')?.initializer;
    return initializer && ts.isStringLiteral(initializer)
      ? initializer.text
      : null;
  };
  const getDescendantRoutes = (root: ts.Node) => {
    const routes: RouteNode[] = [];
    const visit = (node: ts.Node) => {
      if (isRouteNode(node)) routes.push(node);
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(root, visit);
    return routes;
  };

  const guardRoute = getDescendantRoutes(sourceFile).find(
    (route): route is ts.JsxElement =>
      ts.isJsxElement(route) &&
      getElementExpressionText(route) === '<RouteAccessGuard />',
  );
  const standaloneRoute = guardRoute
    ? getDescendantRoutes(guardRoute).find(
        (route): route is ts.JsxElement =>
          ts.isJsxElement(route) &&
          getElementExpressionText(route) === '<StandaloneAccessLayout />',
      )
    : undefined;
  const dashboardRoute = standaloneRoute
    ? getDescendantRoutes(standaloneRoute).find(
        (route): route is ts.JsxSelfClosingElement =>
          ts.isJsxSelfClosingElement(route) &&
          getPath(route) === '/equipment-lifecycle-dashboard' &&
          getElementExpressionText(route) ===
            '<Navigate replace to="/equipment-ledger-management?view=lifecycle" />',
      )
    : undefined;

  return { guardRoute, standaloneRoute, dashboardRoute };
}

describe('equipment lifecycle dashboard UI', () => {
  it('registers a protected standalone route, browser title and navigation entries', () => {
    const appSource = readSource('client/src/app.tsx');
    const switcherSource = readSource('client/src/navigation/page-switcher.ts');
    const hierarchy = getStandaloneDashboardRoute(appSource);

    expect(
      readSource('client/src/pages/EquipmentLedgerManagement/index.tsx'),
    ).toContain("import('../EquipmentLifecycleDashboard')");
    expect(appSource).toContain('getNavigationBrowserTitle(location.pathname)');
    expect(appSource).not.toContain('ROUTE_BROWSER_TITLES');
    expect(hierarchy.guardRoute).toBeDefined();
    expect(hierarchy.standaloneRoute).toBeDefined();
    expect(hierarchy.dashboardRoute).toBeDefined();
    expect(switcherSource).toContain("label: '设备生命周期'");
    expect(switcherSource).toContain("path: '/equipment-lifecycle-dashboard'");
  });

  it('keeps lifecycle inside the ledger instead of duplicating application menus', () => {
    for (const role of ['admin', 'editor', 'building_admin'] as const) {
      const equipment = getAccessibleNavigationDomains(role).find(
        (domain) => domain.key === 'equipment',
      );
      expect(equipment?.pages.map((page) => page.key)).not.toContain(
        'equipment-lifecycle-dashboard',
      );
      expect(equipment?.pages.map((page) => page.key)).toContain(
        'equipment-ledger-management',
      );
      expect(
        getAccessibleSwitcherPages(role).map((page) => page.key),
      ).not.toContain('equipment-lifecycle-dashboard');
    }
  });

  it('limits the dashboard to general administrators', () => {
    const pathname = '/equipment-lifecycle-dashboard';
    const allowedRoles: AccessRole[] = ['admin', 'editor', 'building_admin'];
    const deniedRoles: AccessRole[] = [
      'guest',
      'inventory_admin',
      'purchase_admin',
      'purchase_applicant',
      'duty_editor',
      'supply_chain_admin',
      'construction_admin',
    ];

    for (const role of allowedRoles) {
      expect(canAccessPage(role, pathname)).toBe(true);
    }
    for (const role of deniedRoles) {
      expect(canAccessPage(role, pathname)).toBe(false);
    }
  });

  it('puts four risk measures before the overview, trends, and filterable ledger', () => {
    const page = readSource('client/src/pages/EquipmentLifecycleDashboard/index.tsx');
    const overview = readSource('client/src/pages/EquipmentLifecycleDashboard/LifecycleOverview.tsx');
    const hierarchy = ['已过保 / 超期合同', '三月内临期预警', '设备到期数', '待评估设备',
      'title="按楼栋 · 合同状态分布"', 'title="生命周期阶段分布"', '<h3>资产概览</h3>', 'name="关键器件预警"',
      'name="长期维护项"', 'title="设备到期时间分布"', 'title="设备数量 TOP5"'];
    const positions = hierarchy.map(label => overview.indexOf(label, overview.indexOf('aria-label="生命周期风险"')));
    expect(positions.every((value, index) => value >= 0 && (index === 0 || value > positions[index - 1]))).toBe(true);
    expect(page.indexOf('<LifecycleOverview')).toBeLessThan(page.indexOf('<AssetLedger'));
    expect(page).toContain('设备台账清单');
    expect(page).toContain('data-screenshot-target="equipment-lifecycle-dashboard"');
    expect(page).toContain('<AssetLedger');
    for (const label of ['按楼栋查询', '按专业查询', '按管理员查询', '按状态查询', '清除筛选']) {
      expect(page).toContain(label);
    }
    expect(page).toContain('aria-live="polite"');
  });

  it('keeps natural scrolling, compact month labels, and readable columns on smaller screens', () => {
    const styles = readSource('client/src/pages/EquipmentLifecycleDashboard/overview.css');
    const charts = readSource('client/src/pages/EquipmentLifecycleDashboard/charts.tsx');
    expect(styles).toMatch(/lifecycle-dashboard-stage\s*\{\s*height:\s*auto/);
    expect(styles).toContain('@media (max-width: 760px)');
    expect(styles).toContain('repeat(12, minmax(0, 1fr))');
    expect(styles).toMatch(/lifecycle-ledger-scroll\s*\{[^}]*overflow-x:\s*auto;/);
    expect(charts).toContain("'1月'");
    expect(charts).toContain("'12月'");
    expect(charts).toContain('lifecycle-heatmap-legend-levels');
    expect(charts).toContain('item.count * 100 / maximum');
  });

  it('loads real dashboard data with retry, refresh and request race protection', () => {
    const apiSource = readSource('client/src/api/index.ts');
    const pageSource = readSource(
      'client/src/pages/EquipmentLifecycleDashboard/index.tsx',
    );
    const modelSource = readSource(
      'client/src/pages/EquipmentLifecycleDashboard/model.ts',
    );

    expect(apiSource).toContain('getEquipmentLifecycleDashboard');
    expect(apiSource).toContain("url: '/api/equipment-lifecycle/dashboard'");
    expect(pageSource).toContain('getEquipmentLifecycleDashboard');
    expect(pageSource).toContain('requestSequenceRef');
    expect(pageSource).toContain('refresh: true');
    expect(pageSource).toContain("sourceStatus === 'stale'");
    expect(pageSource).toContain("sourceStatus === 'partial'");
    expect(pageSource).toContain('lifecycle-source-warning');
    expect(pageSource).toContain('data-screenshot-ready={view !== null');
    expect(pageSource).not.toContain('window.location.reload()');
    expect(pageSource).not.toContain('getEquipmentLifecycleView');
    expect(pageSource).not.toContain('LIFECYCLE_MONTHS');
    expect(pageSource).not.toContain('DEFAULT_LIFECYCLE_MONTH');
    expect(modelSource).not.toContain('SUMMARY_BY_MONTH');
    expect(modelSource).not.toContain('ASSET_TEMPLATES');
  });

  it('derives status counts from the loaded responses and preserves detail drilldowns', () => {
    const overview = readSource('client/src/pages/EquipmentLifecycleDashboard/LifecycleOverview.tsx');
    expect(overview).toContain('view.maintenanceContracts.reduce');
    expect(overview).toContain('view.assets');
    expect(overview).toContain('equipmentStatuses');
    expect(overview).toContain("status: '未填写'");
    expect(overview).toContain("contractDetails('三月预警')");
    expect(overview).toContain('view.maintenanceContractInWarrantyRate');
    expect(overview).toContain('expiryMonth: monthIndex + 1');
    expect(overview).toContain('deviceName: item.name');
    expect(overview).toContain('aria-haspopup="dialog"');
  });

  it('provides one accessible detail dialog for all dashboard drilldowns', () => {
    const pageSource = readSource(
      'client/src/pages/EquipmentLifecycleDashboard/index.tsx',
    );
    const dialogSource = readSource(
      'client/src/pages/EquipmentLifecycleDashboard/LifecycleDrilldownDialog.tsx',
    );

    expect(dialogSource).toContain('<Dialog');
    expect(dialogSource).toContain('<DialogTitle>');
    expect(dialogSource).toContain('<DialogDescription className="sr-only">');
    expect(dialogSource).toContain('showCloseButton={false}');
    expect(dialogSource).toContain('onOpenChange(false)}>关闭</Button>');
    expect(dialogSource).toContain('lifecycle-drilldown-table');
    expect(dialogSource).toContain('暂无匹配清单');
    expect(pageSource).toContain('<LifecycleDrilldownDialog');
    expect(pageSource).toContain('onOpenChange');
  });

  it('keeps the full ledger total and distinguishes maintenance expiry from contract warranty', () => {
    const page = readSource('client/src/pages/EquipmentLifecycleDashboard/index.tsx');
    const overview = readSource('client/src/pages/EquipmentLifecycleDashboard/LifecycleOverview.tsx');
    expect(page).toContain('catalogTotal={view.summary.equipmentTotal ?? view.assets.length}');
    expect(page).toContain('formatSuccessfulSyncTime(view.syncedAt)');
    expect(overview).toContain("status: warning !== undefined ? '过保' : '到期'");
    expect(overview).toContain('rows={view.longTermMaintenance}');
    expect(overview).toContain('rows={view.maintenanceContracts}');
  });
});

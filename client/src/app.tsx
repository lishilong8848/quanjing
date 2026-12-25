import React, { useEffect, useMemo } from 'react';
import { ErrorBoundary, type FallbackProps } from 'react-error-boundary';
import { Navigate, Outlet, Route, Routes, createRoutesFromElements, useLocation } from 'react-router-dom';
import { CROSS_INSPECTION_PAGE } from '@shared/page-access';
import { ALI_DRILL_REVIEW_PAGE } from '@shared/ali-drill-review.interface';

import { createEntryReads, EntryReadsContext } from './navigation/entry-reads';
import { getContractManagementDashboard, getConstructionManagement, getOperationsKbStats, getTodayOperationsKpis, getTodayOperationsOverview, getAliMonthlyQualityDataset } from './api';
import { useAccess } from './access/AccessProvider';
import { readAliDrillReview } from './api/ali-drill-review';
import RouteAccessGuard from './access/RouteAccessGuard';
import { GlobalAppShell } from './components/GlobalAppShell';
import Layout from './components/Layout';
import { RouteLoadingIndicator } from './components/RouteLoadingIndicator';
import { findNavigationPage, getNavigationBrowserTitle } from './navigation/page-switcher';
import { ATTENDANCE_CORRECTION_PATH } from './navigation/attendance-correction-route';
import { PURCHASE_APPLICATION_DIRECT_PATH } from './navigation/purchase-application-route';
import {
  loadFilePublication,
  loadImmersiveSandbox,
} from './navigation/route-page-loaders';
import { lazyRoute, preloadRouteIntent, RoutePendingContext, RouteIntentPreloadContext } from './navigation/route-intent-preload';
import NotFound from './pages/NotFound/NotFound';

const AliMonthlyReportPage = lazyRoute(
  () => import('./pages/AliMonthlyReport'),
);
const SystemMonthlyReportPage = lazyRoute(
  () => import('./pages/SystemMonthlyReport'),
);
const CampusOperationsDashboardPage = lazyRoute(
  () => import('./pages/CampusOperationsDashboard'),
);
const TodayOperationsPanoramaPage = lazyRoute(
  () => import('./pages/TodayOperationsPanorama'),
);
const MonthlyOperationsPage = lazyRoute(
  () => import('./pages/MonthlyOperations'),
);
const TrainingCertificationManagementPage = lazyRoute(
  () => import('./pages/TrainingCertificationManagement'),
);
const EquipmentLedgerManagementPage = lazyRoute(
  () => import('./pages/EquipmentLedgerManagement'),
);
const ThresholdManagementPage = lazyRoute(() => import('./pages/ThresholdManagement'));
const RiskInspectionDashboardPage = lazyRoute(
  () => import('./pages/RiskInspectionDashboard'),
);
const AliDrillReviewPage = lazyRoute(() => import('./pages/AliDrillReview'));
const MonthlyAlarmOverviewPage = lazyRoute(
  () => import('./pages/MonthlyAlarmOverview'),
);
const ConstructionManagementPage = lazyRoute(
  () => import('./pages/ConstructionManagement'),
);
const DutyStaffRepairPage = lazyRoute(() => import('./pages/DutyStaffRepair'));
const EquipmentPatrolDashboardPage = lazyRoute(
  () => import('./pages/EquipmentPatrolDashboard'),
);
const MonthlySchedule = lazyRoute(() => import('./pages/MonthlySchedule'));
const AttendanceCorrectionsPage = lazyRoute(() => import('./pages/AttendanceCorrections'));
const MbtiAssessmentFlow = lazyRoute(() => import('./pages/MbtiAssessment/MbtiAssessmentFlow'));
const OvertimeConfirmationPage = lazyRoute(
  () => import('./pages/OvertimeConfirmation'),
);
const NantongBaseHomePage = lazyRoute(() => import('./pages/NantongBaseHome'));
const OrganizationPage = lazyRoute(
  () => import('./pages/OrganizationPage/OrganizationPage'),
);
const EmergencyContactsPage = lazyRoute(() => import('./pages/EmergencyContacts'));
const OperationsArchitecturePage = lazyRoute(
  () => import('./pages/OperationsArchitecture'),
);
const OperationsKnowledgeBasePage = lazyRoute(
  () => import('./pages/OperationsKnowledgeBase'),
);
const MeetingManagementPage = lazyRoute(
  () => import('./pages/MeetingManagement'),
);
const FilePublicationPage = lazyRoute(loadFilePublication);
const ImmersiveSandboxPage = lazyRoute(loadImmersiveSandbox);
const PurchaseInventoryManagementPage = lazyRoute(
  () => import('./pages/PurchaseInventoryManagement'),
);
const InventoryManagementPage = lazyRoute(
  () => import('./pages/InventoryManagement'),
);
const OperationsToolsManagementPage = lazyRoute(
  () => import('./pages/OperationsToolsManagement'),
);
const ContractManagementPage = lazyRoute(
  () => import('./pages/ContractManagement'),
);
const loadFrameworkContractsPage = () => import('./pages/ContractManagement/FrameworkContractsPage');
const FrameworkContractsPage = lazyRoute(loadFrameworkContractsPage);
const TodayFocusChecklistPage = lazyRoute(
  () => import('./pages/TodayFocusChecklist'),
);

const APP_BROWSER_TITLE = '世纪互联-南通基地';
const SystemConfigurationPage = lazyRoute(() => import('./pages/SystemConfiguration'));
const PersonalCenterPage = lazyRoute(() => import('./pages/PersonalCenter'));
const PurchaseLifecycleAttachmentPage = lazyRoute(() => import('./pages/PurchaseLifecycleAttachment'));
const PurchaseLifecyclePaymentUploadPage = lazyRoute(() => import('./pages/PurchaseLifecyclePaymentUpload'));

const DYNAMIC_IMPORT_ERROR_PATTERNS = [
  /Loading (?:CSS )?chunk \S+ failed/i,
  /Failed to fetch dynamically imported module/i,
  /Importing a module script failed/i,
  /error loading dynamically imported module/i,
  /Unable to preload CSS for/i,
] as const;

function getStringErrorProperty(
  error: unknown,
  property: 'name' | 'message' | 'code',
) {
  if (typeof error !== 'object' || error === null) return '';
  const value = (error as Record<string, unknown>)[property];
  return typeof value === 'string' ? value : '';
}

function isDynamicImportLoadError(error: unknown) {
  const name = getStringErrorProperty(error, 'name');
  const code = getStringErrorProperty(error, 'code');
  const message =
    typeof error === 'string'
      ? error
      : getStringErrorProperty(error, 'message');

  return (
    name === 'ChunkLoadError' ||
    code === 'CSS_CHUNK_LOAD_FAILED' ||
    DYNAMIC_IMPORT_ERROR_PATTERNS.some((pattern) => pattern.test(message))
  );
}

function RouteLoadErrorFallback({ error }: FallbackProps) {
  if (!isDynamicImportLoadError(error)) {
    throw error;
  }

  return (
    <main className="flex min-h-[50vh] items-center justify-center bg-slate-50 px-4">
      <section
        className="w-full max-w-md rounded-lg border border-red-200 bg-white p-6 text-center shadow-sm"
        role="alert"
        aria-live="assertive"
        aria-atomic="true"
      >
        <h1 className="text-lg font-semibold text-slate-900">
          页面资源加载失败
        </h1>
        <p className="mt-2 text-sm leading-6 text-slate-600">
          系统可能已更新，请刷新页面以加载最新版本。
        </p>
        <button
          type="button"
          className="mt-5 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2"
          onClick={() => window.location.reload()}
        >
          刷新页面
        </button>
      </section>
    </main>
  );
}

function RouteContentErrorFallback({
  error,
  resetErrorBoundary,
}: FallbackProps) {
  if (isDynamicImportLoadError(error)) {
    return (
      <RouteLoadErrorFallback
        error={error}
        resetErrorBoundary={resetErrorBoundary}
      />
    );
  }

  return (
    <main className="flex min-h-[50vh] items-center justify-center bg-slate-50 px-4">
      <section
        className="w-full max-w-md rounded-lg border border-amber-200 bg-white p-6 text-center shadow-sm"
        role="alert"
        aria-live="assertive"
        aria-atomic="true"
      >
        <h1 className="text-lg font-semibold text-slate-900">
          当前页面暂时不可用
        </h1>
        <p className="mt-2 text-sm leading-6 text-slate-600">
          页面数据或组件加载异常，请稍后重试。
        </p>
        <button
          type="button"
          className="mt-5 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2"
          onClick={resetErrorBoundary}
        >
          重试当前页面
        </button>
      </section>
    </main>
  );
}

function useLockedDocumentTitle() {
  const location = useLocation();

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const browserTitle =
      (location.pathname === '/personal-center' ? '个人主页 · 南通基地运营平台' : getNavigationBrowserTitle(location.pathname)) || APP_BROWSER_TITLE;

    const applyTitle = () => {
      if (document.title !== browserTitle) {
        document.title = browserTitle;
      }
    };

    applyTitle();

    const titleElement =
      document.querySelector('title') ??
      document.head.appendChild(document.createElement('title'));
    const observer =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(applyTitle)
        : null;
    observer?.observe(titleElement, {
      childList: true,
      characterData: true,
      subtree: true,
    });

    const titleRefreshTimers = [100, 300, 800, 1500, 3000].map((delay) =>
      window.setTimeout(applyTitle, delay),
    );
    const titleRefreshInterval = window.setInterval(applyTitle, 2000);

    window.addEventListener('focus', applyTitle);
    document.addEventListener('visibilitychange', applyTitle);

    return () => {
      observer?.disconnect();
      titleRefreshTimers.forEach((timer) => window.clearTimeout(timer));
      window.clearInterval(titleRefreshInterval);
      window.removeEventListener('focus', applyTitle);
      document.removeEventListener('visibilitychange', applyTitle);
    };
  }, [location.pathname]);
}

function RouteContentBoundary() {
  const location = useLocation();
  const access = useAccess();
  const path = location.pathname.startsWith('/operations-kb/') ? '/operations-kb' : location.pathname;
  // RouteAccessGuard remounts this subtree whenever identity or scope changes.
  // Only overlap identical read-only requests on the selected page with its chunk.
  const reads = useMemo(() => createEntryReads(), [path]);
  useEffect(() => {
    if (access.isLoading || access.sessionError || access.isConfirmingIdentity || access.isChangingIdentity) return;
    switch (path) {
      case '/contract-management':
      case '/contract-management/frameworks': reads.start(getContractManagementDashboard); break;
      case '/construction-management': reads.start(getConstructionManagement); break;
      case ALI_DRILL_REVIEW_PAGE: reads.start(readAliDrillReview, readAliDrillReview); break;
      case '/quality-assessment': reads.start(getAliMonthlyQualityDataset); break;
      case '/operations-kb': reads.start(getOperationsKbStats); break;
      case '/today-operations-panorama':
        reads.start(getTodayOperationsKpis);
        reads.start(getTodayOperationsOverview);
        break;
    }
    return () => reads.clear();
  }, [access.isLoading, access.isChangingIdentity, access.isConfirmingIdentity, access.sessionError, path, reads]);
  const fallback = useMemo(() =>
    <RouteLoadingIndicator showMessage pageName={findNavigationPage(location.pathname)?.label} />,
    [location.pathname]);

  return (
    <ErrorBoundary
      FallbackComponent={RouteContentErrorFallback}
      resetKeys={[location.pathname, location.search, location.hash]}
    >
      <EntryReadsContext.Provider value={reads}>
        <RoutePendingContext.Provider value={fallback}>
          <React.Suspense fallback={fallback}>
            <Outlet />
          </React.Suspense>
        </RoutePendingContext.Provider>
      </EntryReadsContext.Provider>
    </ErrorBoundary>
  );
}

const RoutesComponent = () => {
  useLockedDocumentTitle();
  const location = useLocation();
  useEffect(() => {
    // Only fetch code here. Even a deep link can start loading its own chunk
    // during the session check, without eagerly importing other pages.
    warmNavigationDestination(location.pathname + location.search);
  }, [location.pathname, location.search]);

  return (
    <RouteIntentPreloadContext.Provider value={warmNavigationDestination}>
      <ErrorBoundary
        FallbackComponent={RouteLoadErrorFallback}
        resetKeys={[location.pathname]}
      >
        <Routes>{appRouteElements.props.children}</Routes>
      </ErrorBoundary>
    </RouteIntentPreloadContext.Provider>
  );
};

const appRouteElements = (
  <>
    <Route index element={<Navigate to="/nantong-base" replace />} />
    <Route element={<RouteContentBoundary />}>
      <Route
        path="/overtime-confirmation"
        element={<OvertimeConfirmationPage />}
      />
    </Route>
    <Route element={<GlobalAppShell />}>
      <Route element={<RouteContentBoundary />}>
        <Route path="/purchase-lifecycle-attachment" element={<PurchaseLifecycleAttachmentPage />} />
        <Route path="/purchase-lifecycle-payment-upload" element={<PurchaseLifecyclePaymentUploadPage />} />
      </Route>
    </Route>
    <Route element={<RouteAccessGuard />}>
      <Route element={<RouteContentBoundary />}>
        <Route path={ATTENDANCE_CORRECTION_PATH} element={<AttendanceCorrectionsPage />} />
      </Route>
      <Route element={<GlobalAppShell />}>
        <Route element={<RouteContentBoundary />}>
          <Route element={<Layout />}>
            {/* 兼容旧路由：/monthly-schedule 也指向月度值班一览 */}
            <Route path="/monthly-schedule" element={<MonthlySchedule />} />
            <Route path="/system-configuration" element={<SystemConfigurationPage />} />
            <Route path="/personal-center" element={<PersonalCenterPage />} />
            <Route path="/mbti-assessment" element={<MbtiAssessmentFlow />} />
            <Route
              path="/monthly-schedule/apply/leave"
              element={<MonthlySchedule />}
            />
            <Route
              path="/monthly-schedule/apply/overtime"
              element={<MonthlySchedule />}
            />
            {/* 南通基地官网首页模块 */}
            <Route path="/nantong-base" element={<NantongBaseHomePage />} />
            {/* 南通全景运维调度中心业务架构图 */}
            <Route
              path="/operations-architecture"
              element={<OperationsArchitecturePage />}
            />
            {/* 运维藏经阁 */}
            <Route
              path="/meeting-management"
              element={<MeetingManagementPage />}
            />
            <Route
              path="/meeting-management/nantong-weekly"
              element={<MeetingManagementPage />}
            />
            <Route
              path="/meeting-management/history"
              element={<MeetingManagementPage />}
            />
            <Route path="/meeting-management/training" element={<MeetingManagementPage />} />
            <Route path="/meeting-management/ali-meetings" element={<MeetingManagementPage />} />
            <Route
              path="/operations-kb"
              element={<OperationsKnowledgeBasePage />}
            />
            <Route
              path="/operations-kb/results"
              element={<OperationsKnowledgeBasePage />}
            />
            <Route
              path="/operations-kb/records/:recordId"
              element={<OperationsKnowledgeBasePage />}
            />
            <Route path="/file-publication" element={<FilePublicationPage />} />
            <Route path="/immersive-sandbox" element={<ImmersiveSandboxPage />} />
            <Route path="/immersive-sandbox/:sceneId" element={<ImmersiveSandboxPage />} />
            {/* 组织架构页面 */}
            <Route path="/organization" element={<OrganizationPage />} />
            <Route path="/emergency-contacts" element={<EmergencyContactsPage />} />
            {/* 值班人员修正页面 */}
            <Route
              path="/duty-staff-repair"
              element={<DutyStaffRepairPage />}
            />
            {/* 今日值班页面 */}
            <Route
              path="/today-duty"
              element={<Navigate to="/" replace />}
            />
            {/* 施工管理页面 */}
            <Route
              path="/construction-management"
              element={<ConstructionManagementPage />}
            />
            <Route
              path="/equipment-patrol-dashboard"
              element={<EquipmentPatrolDashboardPage />}
            />
            <Route
              path="/purchase-inventory-management"
              element={<PurchaseInventoryManagementPage />}
            />
            <Route
              path={PURCHASE_APPLICATION_DIRECT_PATH}
              element={<PurchaseInventoryManagementPage />}
            />
            <Route
              path="/inventory-management"
              element={<InventoryManagementPage />}
            />
            <Route
              path="/operations-tools-management"
              element={<OperationsToolsManagementPage />}
            />
            <Route
              path="/contract-management"
              element={<ContractManagementPage />}
            />
            <Route
              path="/contract-management/frameworks"
              element={<FrameworkContractsPage />}
            />
            <Route
              path="/ali-monthly-report"
              element={<AliMonthlyReportPage />}
            />
            <Route
              path="/system-monthly-report"
              element={<SystemMonthlyReportPage />}
            />
          </Route>
          <Route element={<StandaloneAccessLayout />}>
            <Route
              path="/today-focus-checklist"
              element={<TodayFocusChecklistPage />}
            />
            <Route
              path="/campus-operations-dashboard"
              element={<CampusOperationsDashboardPage />}
            />
            <Route
              path="/today-operations-panorama"
              element={<TodayOperationsPanoramaPage />}
            />
            <Route
              path="/monthly-operations"
              element={<MonthlyOperationsPage />}
            />
            <Route
              path="/training-certification-management"
              element={<TrainingCertificationManagementPage />}
            />
            <Route
              path="/campus-certificate-dashboard"
              element={
                <Navigate
                  replace
                  to="/training-certification-management?module=certificate"
                />
              }
            />
            <Route
              path="/campus-training-dashboard"
              element={
                <Navigate
                  replace
                  to="/training-certification-management?module=training"
                />
              }
            />
            <Route
              path="/equipment-lifecycle-dashboard"
              element={<Navigate replace to="/equipment-ledger-management?view=lifecycle" />}
            />
            <Route
              path="/equipment-ledger-management"
              element={<EquipmentLedgerManagementPage />}
            />
            <Route path="/threshold-management" element={<ThresholdManagementPage />} />
            <Route
              path="/risk-inspection-dashboard"
              element={
                <RiskInspectionDashboardPage key="risk-inspection-dashboard" />
              }
            />
            <Route
              path={CROSS_INSPECTION_PAGE}
              element={<RiskInspectionDashboardPage key={CROSS_INSPECTION_PAGE} standaloneCrossInspection />}
            />
            <Route path={ALI_DRILL_REVIEW_PAGE} element={<AliDrillReviewPage />} />
            <Route
              path="/quality-assessment"
              element={
                <RiskInspectionDashboardPage
                  key="quality-assessment"
                  standaloneQuality
                />
              }
            />
            <Route
              path="/monthly-alarm-overview"
              element={<MonthlyAlarmOverviewPage />}
            />
            <Route
              path="/schedule-calendar"
              element={<TodayFocusChecklistPage />}
            />
            <Route
              path="/calendar-embed"
              element={<TodayFocusChecklistPage />}
            />
          </Route>
        </Route>
      </Route>
    </Route>
    <Route path="*" element={<NotFound />} />
  </>
);

const appRoutes = createRoutesFromElements(appRouteElements.props.children);
const warmNavigationDestination = (href: string) => preloadRouteIntent(appRoutes, href);

function StandaloneAccessLayout() {
  return <Outlet />;
}

export default RoutesComponent;

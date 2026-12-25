import { IMMERSIVE_SANDBOX_PAGE, UPS_BYPASS_SCENE_ID } from '@shared/immersive-sandbox';
import { FEISHU_AUTH_QUERY_KEY } from './feishu-auth-route';

export const loadImmersiveSandbox = () => import('../pages/ImmersiveSandbox');
export const loadFilePublication = () => import('../pages/FilePublication');

const bootLoaders = new Map<string, () => Promise<unknown>>([
  [IMMERSIVE_SANDBOX_PAGE, loadImmersiveSandbox],
  [`${IMMERSIVE_SANDBOX_PAGE}/${UPS_BYPASS_SCENE_ID}`, loadImmersiveSandbox],
  ['/file-publication', loadFilePublication],
  ['/monthly-schedule', () => import('../pages/MonthlySchedule')],
  ['/inventory-management', () => import('../pages/InventoryManagement')],
  ['/purchase-inventory-management', () => import('../pages/PurchaseInventoryManagement')],
  // Deep links don't receive a pointer intent. Only download their selected
  // module, never a whole category or the data behind a restricted tab.
  ['/equipment-ledger-management', () => import('../pages/EquipmentLedgerManagement')],
  ['/equipment-patrol-dashboard', () => import('../pages/EquipmentPatrolDashboard')],
  ['/threshold-management', () => import('../pages/ThresholdManagement')],
  ['/monthly-alarm-overview', () => import('../pages/MonthlyAlarmOverview')],
  ['/campus-operations-dashboard', () => import('../pages/CampusOperationsDashboard')],
  ['/monthly-operations', () => import('../pages/MonthlyOperations')],
  ['/organization', () => import('../pages/OrganizationPage/OrganizationPage')],
  ['/emergency-contacts', () => import('../pages/EmergencyContacts')],
  ['/training-certification-management', () => import('../pages/TrainingCertificationManagement')],
  ['/operations-tools-management', () => import('../pages/OperationsToolsManagement')],
  ['/contract-management', () => import('../pages/ContractManagement')],
  ['/system-monthly-report', () => import('../pages/SystemMonthlyReport')],
  ['/ali-monthly-report', () => import('../pages/AliMonthlyReport')],
  ['/meeting-management', () => import('../pages/MeetingManagement')],
  ['/risk-inspection-dashboard', () => import('../pages/RiskInspectionDashboard')],
  ['/risk-inspection-dashboard/cross', () => import('../pages/RiskInspectionDashboard')],
]);
const uploadedSandboxRoute = /^\/immersive-sandbox\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export function preloadInitialRouteCode(pathname: string, search: string): void {
  if (new URLSearchParams(search).has(FEISHU_AUTH_QUERY_KEY)) return;
  const network = typeof navigator === 'undefined' ? undefined :
    (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  if (network?.saveData || /^(slow-)?2g$/.test(network?.effectiveType || '')) return;
  const pathnameKey = pathname.toLowerCase().replace(/\/+$/, '') || '/';
  // Only warm the selected route's static code. The access guard still owns mounting and data reads.
  const load = bootLoaders.get(pathnameKey) || (uploadedSandboxRoute.test(pathnameKey) ? loadImmersiveSandbox : undefined);
  void load?.().catch(() => undefined);
}

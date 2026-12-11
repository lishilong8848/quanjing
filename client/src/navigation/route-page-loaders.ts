import { IMMERSIVE_SANDBOX_PAGE, UPS_BYPASS_SCENE_ID } from '@shared/immersive-sandbox';
import { FEISHU_AUTH_QUERY_KEY } from './feishu-auth-route';

export const loadImmersiveSandbox = () => import('../pages/ImmersiveSandbox');
export const loadFilePublication = () => import('../pages/FilePublication');

const bootLoaders = new Map<string, () => Promise<unknown>>([
  [IMMERSIVE_SANDBOX_PAGE, loadImmersiveSandbox],
  [`${IMMERSIVE_SANDBOX_PAGE}/${UPS_BYPASS_SCENE_ID}`, loadImmersiveSandbox],
  ['/file-publication', loadFilePublication],
]);
const uploadedSandboxRoute = /^\/immersive-sandbox\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export function preloadInitialRouteCode(pathname: string, search: string): void {
  if (new URLSearchParams(search).has(FEISHU_AUTH_QUERY_KEY)) return;
  const pathnameKey = pathname.toLowerCase().replace(/\/+$/, '') || '/';
  // Only warm the selected route's static code. The access guard still owns mounting and data reads.
  const load = bootLoaders.get(pathnameKey) || (uploadedSandboxRoute.test(pathnameKey) ? loadImmersiveSandbox : undefined);
  void load?.().catch(() => undefined);
}

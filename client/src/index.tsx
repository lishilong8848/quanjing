import './polyfills';
import { Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { ErrorBoundary } from 'react-error-boundary';
import { RouteLoadingIndicator } from './components/RouteLoadingIndicator';
import { isChangeRequestDirectPath } from './navigation/change-request-route';
import { isEmployeeOnboardingDirectPath } from './navigation/employee-onboarding-route';
import { isAlarmTagAnomaliesDirectPath } from './navigation/alarm-tag-anomalies-route';
import { preloadInitialRouteCode } from './navigation/route-page-loaders';
import { beginInitialSession } from './access/initial-session';
import './index.css';

const base = String(process.env.CLIENT_BASE_PATH || '').replace(
  /^\/+|\/+$/g,
  '',
);
const pathname =
  base && window.location.pathname.startsWith(`/${base}/`)
    ? window.location.pathname.slice(base.length + 1)
    : window.location.pathname;

async function loadApplicationShell() {
  if (process.env.NODE_ENV === 'production' && !base) beginInitialSession();
  preloadInitialRouteCode(pathname, window.location.search);
  return import('./app-entry');
}

function loadEntry() {
  if (isChangeRequestDirectPath(pathname)) return import('./pages/ChangeRequestApply');
  if (isEmployeeOnboardingDirectPath(pathname)) return import('./pages/EmployeeOnboarding');
  if (isAlarmTagAnomaliesDirectPath(pathname)) return import('./pages/AlarmTagAnomalies');
  return loadApplicationShell();
}

function LoadFailure() {
  return (
    <main className="min-h-dvh bg-background p-6" role="alert">
      <p>页面加载失败，请重试。</p>
      <button className="mt-4 text-primary underline" onClick={() => window.location.reload()}>
        重新加载
      </button>
    </main>
  );
}

// Start downloading before the first React render. Mount the shell as soon as
// its module arrives, without another Suspense reveal delay ahead of auth.
const root = createRoot(document.getElementById('root')!);
const entry = loadEntry();
root.render(<RouteLoadingIndicator />);
void entry.then(({ default: Entry }) => {
  root.render(
    <ErrorBoundary FallbackComponent={LoadFailure}>
      <Suspense fallback={<RouteLoadingIndicator />}>
        <Entry />
      </Suspense>
    </ErrorBoundary>,
  );
}).catch(() => root.render(<LoadFailure />));

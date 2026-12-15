import { LoaderCircle } from 'lucide-react';

import './route-loading-indicator.css';

export function RouteLoadingIndicator({ pageName, showMessage = false }: {
  pageName?: string;
  showMessage?: boolean;
}) {
  const message = pageName ? `正在打开「${pageName}」` : '正在打开页面';
  return (
    <div className={showMessage ? 'route-loading-screen' : undefined} role="status" aria-live="polite" aria-atomic="true">
      {showMessage ? (
        <div className="route-loading-card">
          <div className="route-loading-card-body">
            <span className="route-loading-icon" aria-hidden="true">
              <LoaderCircle />
            </span>
            <div>
              <p className="route-loading-title">{message}</p>
              <p className="route-loading-hint">正在加载页面，请稍候…</p>
            </div>
          </div>
          <div className="route-loading-track" aria-hidden="true" />
        </div>
      ) : <span className="sr-only">{message}…</span>}
      <span className="route-loading-bar" aria-hidden="true" />
    </div>
  );
}

import './route-loading-indicator.css';

export function RouteLoadingIndicator({ pageName, showMessage = false }: {
  pageName?: string;
  showMessage?: boolean;
}) {
  const message = pageName ? `正在打开「${pageName}」…` : '正在打开页面…';
  return (
    <div role="status" aria-live="polite" aria-atomic="true">
      <span className={showMessage ? 'block px-4 py-3 text-sm text-slate-600' : 'sr-only'}>{message}</span>
      <span className="route-loading-bar" aria-hidden="true" />
    </div>
  );
}

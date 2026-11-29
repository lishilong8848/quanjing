import './route-loading-indicator.css';

export function RouteLoadingIndicator() {
  return (
    <div role="status">
      <span className="sr-only">正在打开页面</span>
      <span className="route-loading-bar" aria-hidden="true" />
    </div>
  );
}

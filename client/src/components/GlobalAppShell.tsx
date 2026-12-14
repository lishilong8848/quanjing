import type { CSSProperties } from 'react';
import { Outlet, useLocation, useMatch } from 'react-router-dom';
import { IMMERSIVE_SANDBOX_PAGE } from '@shared/immersive-sandbox';

import { isControlledScreenshotPageRequest } from '@/access/access-policy';
import { GlobalNavigation } from '@/components/GlobalNavigation';
import { NantongAssistantHost } from '@/components/NantongAssistantHost';
import { GLOBAL_NAVIGATION_HEIGHT_PX } from '@/navigation/global-navigation-layout';

export function shouldSuppressGlobalChrome(
  pathname: string,
  search: string,
): boolean {
  const normalizedPath = pathname.toLowerCase().replace(/\/+$/, '') || '/';

  return (
    normalizedPath === '/calendar-embed' ||
    isControlledScreenshotPageRequest(pathname, search)
  );
}

export function GlobalAppShell() {
  const location = useLocation();
  // Keep the same Outlet ancestry when promoting the catalog's preloaded frame.
  const playingScene = !!useMatch(IMMERSIVE_SANDBOX_PAGE + '/:sceneId');
  const suppressChrome = shouldSuppressGlobalChrome(
    location.pathname,
    location.search,
  );

  if (suppressChrome) {
    return (
      <NantongAssistantHost visible={false}>
        <Outlet />
      </NantongAssistantHost>
    );
  }

  return (
    <NantongAssistantHost visible={!playingScene}>
      <div
        className={playingScene ? 'global-app-shell' : 'global-app-shell min-h-dvh bg-background'}
        style={
          {
            '--global-navigation-height': playingScene ? '0px' : `${GLOBAL_NAVIGATION_HEIGHT_PX}px`,
          } as CSSProperties
        }
      >
        {!playingScene && <GlobalNavigation />}
        <div className={playingScene ? 'global-app-content' : 'global-app-content min-h-[calc(100dvh-var(--global-navigation-height))] pt-16'}>
          <Outlet />
        </div>
      </div>
    </NantongAssistantHost>
  );
}

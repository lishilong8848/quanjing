import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { useAccess } from '@/access/AccessProvider';
import { canReadPage } from '@shared/page-access';
import type { NantongAssistantContext } from '@shared/nantong-assistant.interface';
import { NantongAssistant } from './NantongAssistant';

type PageSummary = { context?: NantongAssistantContext; label: string; pathname: string };
const PageSummarySetter = createContext<(summary: PageSummary | null) => void>(
  () => undefined,
);

export function useNantongAssistantPageSummary(
  context: NantongAssistantContext | undefined,
  label: string,
) {
  const setSummary = useContext(PageSummarySetter);
  const { pathname } = useLocation();
  useEffect(() => {
    setSummary({ context, label, pathname });
    return () => setSummary(null);
  }, [context, label, pathname, setSummary]);
}

export function NantongAssistantHost({
  children,
  visible = true,
}: {
  children: ReactNode;
  visible?: boolean;
}) {
  const [summary, setSummary] = useState<PageSummary | null>(null);
  const location = useLocation();
  const access = useAccess();
  const current = summary?.pathname === location.pathname ? summary : undefined;
  const identity = JSON.stringify([
    access.role, access.accountId, access.principalFingerprint, access.authorizationVersion, access.pagePermissionsRevision,
    access.impersonation?.actorAccountId, access.pagePaths, access.buildings, access.purchaseBuilding,
    access.specialties, access.effectiveAuthorization, access.personalRules, access.requiresPasswordChange,
  ]);

  return (
    <PageSummarySetter.Provider value={setSummary}>
      {children}
      {visible && (
        <NantongAssistant
          key={identity}
          viewer={access}
          context={current?.context}
          contextLabel={current?.label || '项目业务查询'}
          conversationKey={`${location.pathname}:${current?.label || ''}`}
          pagePath={location.pathname}
          canOpenSource={path => canReadPage(access.role, path, access.pagePaths)}
        />
      )}
    </PageSummarySetter.Provider>
  );
}

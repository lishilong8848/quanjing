import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { useAccess } from '@/access/AccessProvider';
import { canReadPage } from '@shared/page-access';
import type { NantongAssistantContext } from '@shared/nantong-assistant.interface';
import { NantongAssistant } from './NantongAssistant';

type PageSummary = { context?: NantongAssistantContext; label: string };
const PageSummarySetter = createContext<(summary: PageSummary | null) => void>(
  () => undefined,
);

export function useNantongAssistantPageSummary(
  context: NantongAssistantContext | undefined,
  label: string,
) {
  const setSummary = useContext(PageSummarySetter);
  useEffect(() => {
    setSummary({ context, label });
    return () => setSummary(null);
  }, [context, label, setSummary]);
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
          context={summary?.context}
          contextLabel={summary?.label || '项目业务查询'}
          conversationKey={`${location.pathname}:${summary?.label || ''}`}
          pagePath={location.pathname}
          canOpenSource={path => canReadPage(access.role, path, access.pagePaths)}
        />
      )}
    </PageSummarySetter.Provider>
  );
}

import type { AccessSessionResponse } from '@shared/access-control.interface';
import { canPerformBusinessAction, isSignedInBusinessPrincipal } from '@shared/business-permissions';
import type { PublicationBatch, PublicationHistoryPage } from './api';

export function canStartPublicationHistory(
  session: AccessSessionResponse & { isLoading: boolean; isChangingIdentity: boolean; isConfirmingIdentity: boolean },
): boolean {
  return !session.isLoading && !session.isChangingIdentity && !session.isConfirmingIdentity &&
    !!session.principalFingerprint && (session.expiresAt === null || session.expiresAt > Date.now()) &&
    isSignedInBusinessPrincipal(session) &&
    canPerformBusinessAction(session, { module: 'file_publication', action: 'read' });
}

// Only update a pending row from the server response. Never replace a newer delivery status.
export function projectReview(
  page: PublicationHistoryPage | undefined,
  reviewed: PublicationBatch,
): PublicationHistoryPage | undefined {
  if (!page || reviewed.status === 'pending') return page;
  const index = page.batches.findIndex(row => row.id === reviewed.id && row.status === 'pending');
  if (index < 0) return page;
  const batches = page.batches.slice();
  batches[index] = reviewed;
  return { ...page, batches };
}

import { useMemo, useSyncExternalStore } from 'react';

// Use the same thresholds as Tailwind. Only mount one copy of the row
// controls, keeping the page, selection and open dialogs above the split.
export function useTableLayout(breakpoint: 'md' | 'xl'): boolean {
  const media = useMemo(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return null;
    return window.matchMedia(breakpoint === 'xl' ? '(min-width: 80rem)' : '(min-width: 48rem)');
  }, [breakpoint]);
  const subscribe = useMemo(() => (notify: () => void) => {
    media?.addEventListener('change', notify);
    return () => media?.removeEventListener('change', notify);
  }, [media]);
  return useSyncExternalStore(subscribe, () => media?.matches ?? true, () => true);
}

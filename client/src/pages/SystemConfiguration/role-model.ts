import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AuthorizationRoleList, AuthorizationTemplate } from '@shared/authorization-profile';
import { loadAuthorizationRoles } from './api';

export function useAuthorizationRoles(revision: number | undefined, templates?: AuthorizationTemplate[]) {
  // Older snapshots lack follower counts. Only those versions need the separate role directory.
  const snapshot = useMemo(() => {
    if (revision === undefined || !Array.isArray(templates) || !templates.length ||
        !templates.every((role): role is AuthorizationRoleList['roles'][number] =>
          !!role?.id && !!role.policy && 'followerCount' in role &&
          typeof role.followerCount === 'number' && Number.isSafeInteger(role.followerCount) && role.followerCount >= 0)) return;
    return { revision, roles: templates };
  }, [revision, templates]);
  const [data, setData] = useState<AuthorizationRoleList>();
  const [loading, setLoading] = useState(false), [error, setError] = useState('');
  const sequence = useRef(0), pending = useRef<{ sequence: number; revision: number | undefined; promise: Promise<void> } | undefined>(undefined);
  const refresh = useCallback((): Promise<void> => {
    if (snapshot) return Promise.resolve();
    if (pending.current?.sequence === sequence.current && pending.current.revision === revision) return pending.current.promise;
    const token = ++sequence.current;
    setLoading(true); setError('');
    const promise = (async () => {
      try { const result = await loadAuthorizationRoles(); if (!result || !Array.isArray(result.roles) || !Number.isSafeInteger(result.revision)) throw new Error('角色清单格式异常，请重新读取'); if (token === sequence.current) setData(current => !current || result.revision >= current.revision ? result : current); }
      catch (failure) { if (token === sequence.current) setError((failure as Error).message); }
      finally { if (token === sequence.current) setLoading(false); if (pending.current?.sequence === token) pending.current = undefined; }
    })();
    pending.current = { sequence: token, revision, promise };
    return promise;
  }, [revision, snapshot]);
  useEffect(() => { if (revision !== undefined) void refresh(); }, [revision, refresh]);
  useEffect(() => () => { sequence.current++; }, []);
  return snapshot ? { data: snapshot, loading: false, error: '', refresh } : { data, loading, error, refresh };
}

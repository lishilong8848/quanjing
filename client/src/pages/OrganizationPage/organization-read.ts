import type { DutyStaffByBuilding, NantongOrganization } from '@shared/api.interface';

interface OrganizationSnapshot {
  organizations: NantongOrganization[];
  dutyStaff: DutyStaffByBuilding[];
}

const TTL_MS = 10 * 60 * 1000;

// Keep only the current authorization scope, including during a route remount.
export function createOrganizationReader(load: () => Promise<OrganizationSnapshot>) {
  let active: ReturnType<typeof createScope> | undefined;
  function createScope(identity: string) {
    let cached: { data: OrganizationSnapshot; fetchedAt: number } | undefined;
    let pending: Promise<OrganizationSnapshot> | undefined;
    return {
      identity,
      snapshot: () => cached && Date.now() - cached.fetchedAt < TTL_MS ? cached.data : undefined,
      read() {
        if (pending) return pending;
        cached = undefined;
        pending = load().then(data => {
          cached = { data, fetchedAt: Date.now() };
          return data;
        }).finally(() => { pending = undefined; });
        return pending;
      },
    };
  }
  return (identity: string) => {
    if (!active || active.identity !== identity) active = createScope(identity);
    return active;
  };
}

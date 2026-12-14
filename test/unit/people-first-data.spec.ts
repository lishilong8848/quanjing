import { createOrganizationReader } from '../../client/src/pages/OrganizationPage/organization-read';
import { createTrainingDetailCache, buildParticipationDetail } from '../../client/src/pages/CampusTrainingDashboard/training-detail-model';
import type { CampusTrainingDashboardResponse } from '../../client/src/pages/CampusTrainingDashboard/model';

describe('personnel first data', () => {
  afterEach(() => jest.useRealTimers());

  it('reuses a warm organization snapshot synchronously only while its scope and TTL match', async () => {
    jest.useFakeTimers();
    const load = jest.fn(async () => ({ organizations: [], dutyStaff: [] }));
    const select = createOrganizationReader(load);
    const a = select('account:a:v1');
    const first = a.read();
    expect(select('account:a:v1').read()).toBe(first);
    const result = await first;
    expect(select('account:a:v1').snapshot()).toBe(result);
    jest.advanceTimersByTime(600_000);
    expect(a.snapshot()).toBeUndefined();
    expect(load).toHaveBeenCalledTimes(1);
    await a.read();
    expect(a.snapshot()).toBeDefined();
    expect(select('account:a:v2').snapshot()).toBeUndefined();
    expect(select('account:b:v2').snapshot()).toBeUndefined();
  });

  it('does not let a late response replace the next account, and permits retry after failure', async () => {
    const empty = { organizations: [], dutyStaff: [] };
    let finish!: (result: typeof empty) => void;
    const read = jest.fn(async () => ({ ...empty }))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockRejectedValueOnce(new Error('offline'));
    const select = createOrganizationReader(read);
    const late = select('a').read();
    const next = select('b');
    await expect(next.read()).rejects.toThrow('offline');
    const current = await next.read();
    finish(empty);
    await late;
    expect(next.snapshot()).toBe(current);
    expect(next.snapshot()).not.toBe(empty);
    const reload = next.read();
    expect(next.snapshot()).toBeUndefined();
    expect(await reload).not.toBe(current);
  });

  it('builds only opened training detail rows, memoizes them and keeps each snapshot independent', () => {
    let reads = 0;
    const details = {
      assessmentPassScore: 80, reconciliationNotes: [], activeCoursePlans: [],
      participants: [{ name: '样例人员', building: 'B楼', assessments: [
        { course: '培训测试', signedIn: true, score: 90, status: 'passed' },
      ] }],
    };
    const dashboard = { month: '2026-11', get details() { reads++; return details; } } as unknown as CampusTrainingDashboardResponse;
    const cache = createTrainingDetailCache(dashboard);
    expect(reads).toBe(0);
    const b = cache.participationDetails.get('B楼');
    expect(b).toEqual(buildParticipationDetail('B楼', dashboard));
    expect(b?.table?.rows).toHaveLength(1);
    const after = reads;
    expect(cache.participationDetails.get('B楼')).toBe(b);
    expect(reads).toBe(after);
    expect(cache.participationDetails.get('A楼')?.table?.rows).toHaveLength(0);
    const fresh = createTrainingDetailCache({ ...dashboard, details: { ...dashboard.details, participants: [] } });
    expect(fresh.participationDetails.get('B楼')?.table?.rows).toHaveLength(0);
    expect(createTrainingDetailCache(null).participationDetails.get('B楼')).toBeNull();
  });
});

const mockSlots: { value: any }[] = [];
let mockCursor = 0;
jest.mock('react', () => ({
  useState: (initial: any) => { const index = mockCursor++; mockSlots[index] ||= { value: typeof initial === 'function' ? initial() : initial }; return [mockSlots[index].value, (next: any) => { mockSlots[index].value = typeof next === 'function' ? next(mockSlots[index].value) : next; }]; },
  useRef: (initial: any) => { const index = mockCursor++; mockSlots[index] ||= { value: { current: initial } }; return mockSlots[index].value; },
  useCallback: (callback: unknown) => callback,
  useEffect: () => {},
}));
jest.mock('../../client/src/pages/SystemConfiguration/api', () => ({ loadConfiguration: jest.fn(), loadConfigurationPeople: jest.fn() }));
import { useConfiguration } from '../../client/src/pages/SystemConfiguration/model';
import { loadConfiguration, loadConfigurationPeople } from '../../client/src/pages/SystemConfiguration/api';

const render = () => { mockCursor = 0; return useConfiguration(); };
const configuration = { revision: 1, appId: 'synthetic-app', accounts: [], cardRules: [], audit: [] };
const directory = { appId: 'synthetic-app', people: [{ openId: 'ou_synthetic', name: '合成人员' }], accounts: [], snapshotAt: 1 };
describe('configuration people refresh coordination', () => {
  beforeEach(() => { mockSlots.length = 0; jest.clearAllMocks(); });
  it('joins concurrent refresh calls and publishes one successful result', async () => {
    let resolve!: (value: typeof directory) => void;
    (loadConfigurationPeople as jest.Mock).mockReturnValue(new Promise(done => { resolve = done; }));
    const state = render(), first = state.refreshPeople(), second = state.refreshPeople();
    expect(first).toBe(second); expect(loadConfigurationPeople).toHaveBeenCalledTimes(1);
    resolve(directory); await first;
    expect(render().people).toEqual(directory.people); expect(render().peopleLoading).toBe(false);
  });
  it('keeps successful configuration and people after a later read failure', async () => {
    (loadConfiguration as jest.Mock).mockResolvedValue(configuration);
    (loadConfigurationPeople as jest.Mock).mockResolvedValueOnce(directory).mockRejectedValueOnce(new Error('synthetic timeout'));
    const state = render(); await state.refresh(); await state.refreshPeople(); await render().refreshPeople();
    const current = render(); expect(current.data).toEqual(configuration); expect(current.people).toEqual(directory.people);
    expect(current.peopleError).toBe('synthetic timeout'); expect(current.peopleLoading).toBe(false);
  });
  it('shows cached people without replacing edited account versions and stops refreshing after an error', async () => {
    const saved = { ...configuration, accounts: [{ id: 'local-one', name: '已保存名称', version: 3 }] };
    (loadConfiguration as jest.Mock).mockResolvedValue(saved);
    (loadConfigurationPeople as jest.Mock).mockResolvedValueOnce({ ...directory,
      accounts: [{ id: 'local-one', name: '旧名称', version: 2 }],
      displayCache: { snapshotAt: 123, stale: true, refreshing: true, displayOnly: true },
    }).mockRejectedValueOnce(new Error('读取超时，请重试'));
    const state = render(); await state.refresh(); await state.refreshPeople();
    expect(render().people).toEqual(directory.people);
    expect(render().data?.accounts[0].name).toBe('已保存名称');
    expect(render().peopleCache).toMatchObject({ snapshotAt: 123, stale: true, refreshing: true });
    await render().refreshPeople();
    expect(render().peopleCache).toMatchObject({ snapshotAt: 123, stale: true, refreshing: false });
    expect(render().people).toEqual(directory.people);
  });
  it('retains a verified internal identity through a permission edit without overwriting newer names', async () => {
    const account = { id: 'member', version: 1, kind: 'feishu' as const, appId: configuration.appId,
      identityHash: 'synthetic-identity', role: 'guest' as const, source: 'configuration' as const,
      enabled: true, deleted: false, building: null, name: '新姓名' };
    (loadConfigurationPeople as jest.Mock).mockResolvedValue({ ...directory,
      accounts: [{ ...account, ...directory.people[0] }] });
    const state = render();
    await state.refreshPeople();
    state.commit({ ...configuration, revision: 2, accounts: [{ ...account, version: 2 }] });
    expect(render().data?.accounts[0]).toMatchObject({ openId: directory.people[0].openId, name: '新姓名', version: 2 });
    state.commit({ ...configuration, revision: 3, accounts: [{ ...account, external: true }] });
    expect(render().data?.accounts[0].openId).toBeUndefined();
    state.commit({ ...configuration, revision: 4, accounts: [{ ...account, identityHash: 'different' }] });
    expect(render().data?.accounts[0].openId).toBeUndefined();
    state.commit({ ...configuration, revision: 5, appId: 'different', accounts: [account] });
    expect(render().data?.accounts[0].openId).toBeUndefined();
    expect(render().people).toEqual([]);
  });
  it('ignores a slower configuration reload from an older revision', async () => {
    const state = render();
    state.commit({ ...configuration, revision: 8 });
    (loadConfiguration as jest.Mock).mockResolvedValue(configuration);
    await state.refresh();
    expect(render().data?.revision).toBe(8);
  });
});

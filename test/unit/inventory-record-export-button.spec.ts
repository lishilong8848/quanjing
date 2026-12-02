import { InventoryRecordExportButton } from '../../client/src/pages/InventoryManagement/InventoryRecordExportButton';
import { prepareInventoryRecordExport } from '../../client/src/pages/InventoryManagement/inventory-record.export';

let mockAccess: Record<string, unknown>;
let mockRefs: Array<{ current: unknown }>;
let mockCursor: number;
let mockCleanup: (() => void) | undefined;
let mockKey: string | undefined;
jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useRef: (value: unknown) => {
    const slot = mockCursor++;
    return mockRefs[slot] ?? (mockRefs[slot] = { current: value });
  },
  useState: () => [false, jest.fn()],
  useEffect: (setup: () => () => void, [key]: string[]) => {
    if (mockKey !== key) {
      mockCleanup?.();
      mockCleanup = setup();
      mockKey = key;
    }
  },
}));
jest.mock('@/access/AccessProvider', () => ({ useAccess: () => mockAccess }), { virtual: true });
jest.mock('@/components/ui/button', () => ({ Button: 'button' }), { virtual: true });
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock('../../client/src/pages/InventoryManagement/inventory-record.export', () => ({ prepareInventoryRecordExport: jest.fn() }));

const render = () => {
  mockCursor = 0;
  return InventoryRecordExportButton({ query: { type: 'borrow', status: '已归还' } });
};

beforeEach(() => {
  mockAccess = { role: 'admin', principalFingerprint: 'admin-A', purchaseBuilding: null, expiresAt: null };
  mockRefs = [];
  mockKey = undefined;
  mockCleanup = undefined;
  (prepareInventoryRecordExport as jest.Mock).mockReset();
});

it('does not load any export records on render or expose the action to a read-only allow list', () => {
  expect(render()).not.toBeNull();
  const rule = { id: 'synthetic-inventory', module: 'inventory', actions: ['read'], effect: 'allow', buildings: null, specialties: null };
  mockAccess = { ...mockAccess, role: 'guest', effectiveAuthorization: {
    mode: 'independent', baseline: { nativeRole: null, pages: ['/inventory-management'], rules: [rule] },
    overrides: { rules: [], allowPages: [], denyPages: [] },
  } };
  expect(render()).toBeNull();
  rule.actions.push('export');
  expect(render()).not.toBeNull();
  expect(prepareInventoryRecordExport).not.toHaveBeenCalled();
});

it('coalesces double clicks and suppresses the stale download when the identity changes mid-request', async () => {
  let release!: () => void;
  (prepareInventoryRecordExport as jest.Mock).mockImplementation(() => new Promise(resolve => {
    release = () => resolve({ bytes: Uint8Array.of(1), filename: 'test.xlsx', count: 1 });
  }));
  const download = jest.spyOn(URL, 'createObjectURL');
  try {
    const button = render()!;
    button.props.onClick();
    button.props.onClick();
    await new Promise(resolve => setImmediate(resolve));
    expect(prepareInventoryRecordExport).toHaveBeenCalledTimes(1);
    const signal = (prepareInventoryRecordExport as jest.Mock).mock.calls[0][1] as AbortSignal;
    mockAccess = { ...mockAccess, principalFingerprint: 'admin-B' };
    render();
    expect(signal.aborted).toBe(true);
    release();
    await new Promise(resolve => setImmediate(resolve));
    expect(download).not.toHaveBeenCalled();
  } finally {
    download.mockRestore();
  }
});

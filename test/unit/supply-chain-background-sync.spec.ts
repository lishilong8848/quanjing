import { ContractManagementService } from '../../server/modules/contract-management/contract-management.service';
import { InventoryManagementService } from '../../server/modules/inventory-management/inventory-management.service';
import { PurchaseInventoryService } from '../../server/modules/purchase-inventory/purchase-inventory.service';

interface RefreshLifecycle {
  onModuleDestroy?: () => void;
  onModuleInit?: () => void;
}

describe('supply chain dashboard background sync', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it.each([
    ['purchase', () => new PurchaseInventoryService({ axiosRef: {} } as never)],
    [
      'inventory',
      () => new InventoryManagementService({ axiosRef: {} } as never),
    ],
    [
      'contract',
      () =>
        new ContractManagementService(
          { axiosRef: {} } as never,
          { enrichAndSchedule: jest.fn() } as never,
        ),
    ],
  ])('warms the %s dashboard after module startup', async (_name, create) => {
    const service = create();
    const lifecycle = service as unknown as RefreshLifecycle;
    expect(lifecycle.onModuleInit).toBeDefined();
    expect(lifecycle.onModuleDestroy).toBeDefined();
    const dashboardReader = service instanceof PurchaseInventoryService ? service['orders'] : service;
    const getDashboard = jest
      .spyOn(dashboardReader, 'getDashboard')
      .mockResolvedValue({} as never);

    try {
      lifecycle.onModuleInit!();
      await jest.advanceTimersByTimeAsync(0);

      expect(getDashboard).toHaveBeenCalledTimes(1);
      if (_name === 'inventory') expect(getDashboard).toHaveBeenCalledWith(false, undefined, true);
      else expect(getDashboard).toHaveBeenCalledWith(false);
    } finally {
      lifecycle.onModuleDestroy?.();
    }
  });

  it('warms the shared outbound page cache once and only after the inventory overview', async () => {
    const prior = process.env.FEISHU_WAREHOUSE_OUTBOUND_TABLE_ID;
    process.env.FEISHU_WAREHOUSE_OUTBOUND_TABLE_ID = 'fixture-outbound';
    const service = new InventoryManagementService({ axiosRef: {} } as never);
    const overview = jest.spyOn(service, 'getDashboard').mockResolvedValue({} as never);
    const outbound = jest.spyOn(service, 'getMovements').mockResolvedValue({} as never);
    try {
      service.onModuleInit();
      await jest.advanceTimersByTimeAsync(2);
      expect(outbound).toHaveBeenCalledTimes(1);
      expect(outbound).toHaveBeenCalledWith({ type: 'outbound', page: 1, pageSize: 20 });
      expect(overview.mock.invocationCallOrder[0]).toBeLessThan(outbound.mock.invocationCallOrder[0]);
    } finally {
      service.onModuleDestroy();
      if (prior === undefined) delete process.env.FEISHU_WAREHOUSE_OUTBOUND_TABLE_ID;
      else process.env.FEISHU_WAREHOUSE_OUTBOUND_TABLE_ID = prior;
    }
  });
});

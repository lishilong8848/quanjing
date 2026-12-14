import type { ContractManagementItem, ContractPaymentItem } from '../../shared/contract-management.interface';
import type { PurchaseOnlineApprovalTaskStatusResponse } from '../../shared/purchase-inventory.interface';
import { buildPaymentFollowUpTarget, indexContractPayments } from '../../client/src/pages/ContractManagement/logic';
import { monitorAcceptedPurchaseApproval } from '../../client/src/pages/PurchaseInventoryManagement/purchase-approval-task-monitor';
import { deriveTools, deriveToolsMonth } from '../../client/src/pages/OperationsToolsManagement/model';
import type { OperationsTool } from '../../shared/operations-tools.interface';

describe('supply first-data calculations', () => {
  it('keeps each contract’s original payments, including duplicates and plans in different statuses', () => {
    const payments = Array.from({ length: 600 }, (_, i) => ({
      recordId: 'payment-' + i,
      contractRecordId: 'contract-' + (i % 30),
      risk: i % 7 ? 'normal' : 'completed',
      status: i % 11 ? '计划中' : '已付款',
      plannedAmount: 100 + i, actualAmount: i % 4 ? 5 : 0,
    } as ContractPaymentItem));
    payments.push(payments[0]);
    const byContract = indexContractPayments(payments);
    for (let i = 0; i <= 30; i++) {
      const item = { recordId: 'contract-' + i } as ContractManagementItem;
      expect(buildPaymentFollowUpTarget(item, byContract.get(item.recordId) ?? []))
        .toEqual(buildPaymentFollowUpTarget(item, payments));
    }
  });

  it('retains the ledger priority order when only sorting tools in the selected month', () => {
    const tools = Array.from({ length: 120 }, (_, i) => ({
      id: String(i), name: '工具' + (120 - i), building: 'A楼', checks: {},
      issues: i % 2 ? ['缺陷'] : [], conclusion: i % 5 ? '合格' : '不合格',
      maintenanceDue: i % 3 ? '2026-12-12' : '2027-01-04',
    } as OperationsTool));
    const snapshot = { tools, flows: [] };
    const ordered = deriveTools(snapshot, 'A楼', '', '2026-12-13').concerns;
    const monthly = deriveToolsMonth(snapshot, 'A楼', '', '2026-12-13', '2026-12');
    expect(monthly.groups.total).toEqual(ordered.filter(item => item.maintenanceDue?.startsWith('2026-12')));
  });
});

describe('bounded status checks for accepted supply requests', () => {
  function task(status: 'running' | 'completed'): PurchaseOnlineApprovalTaskStatusResponse {
    return { success: true, task: {
      id: 'task-A', recordId: 'record-A', status, createdAt: '2026-12-13T00:00:00.000Z',
      decision: 'approved', message: status,
    } };
  }

  afterEach(() => { jest.restoreAllMocks(); });

  it('includes status read latency in the early checks and waits for an authoritative completion', async () => {
    let elapsed = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => elapsed);
    const read = jest.fn(async () => {
      elapsed += 80;
      return task(elapsed >= 750 ? 'completed' : 'running');
    });
    const wait = jest.fn(async (ms: number) => { elapsed += ms; });
    const result = await monitorAcceptedPurchaseApproval({
      taskId: 'task-A', recordId: 'record-A', current: () => true, read, wait,
    });
    expect(result.state).toBe('completed');
    expect(elapsed).toBe(930);
    expect(wait.mock.calls).toEqual([[270], [420]]);
    expect(read.mock.calls).toEqual([['task-A'], ['task-A'], ['task-A']]);
  });

  it('preserves the normal retry delay on read failures without treating the write as completed', async () => {
    const read = jest.fn().mockRejectedValue(new Error('simulated offline'));
    const wait = jest.fn().mockResolvedValue(undefined);
    const result = await monitorAcceptedPurchaseApproval({
      taskId: 'task-A', recordId: 'record-A', current: () => true, read, wait, attempts: 2,
    });
    expect(result.state).toBe('pending');
    expect(wait.mock.calls).toEqual([[2_000]]);
    expect(read).toHaveBeenCalledTimes(2);
  });
});

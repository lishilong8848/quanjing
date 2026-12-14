import type { AccessPrincipal } from '../../../shared/access-control.interface';
import { canPerformBusinessAction } from '../../../shared/business-permissions';
import type { AuthorityDutyKind } from '../../../shared/personnel-authority.interface';
import type { PurchaseWorkflowRecord } from '../../../shared/purchase-workflow.interface';
import type { AccessConfigurationService } from '../../common/access/access-configuration.service';
import { assertPurchaseInboundExecutionScope } from '../inventory-management/inventory-access-policy';
import { isPurchaseManagerApprovalEnabled } from '../purchase-inventory/purchase-manager-approval.config';
import { purchaseAuthorityTarget } from '../purchase-inventory/purchase-authority-target';
import { purchaseCurrentDutyMembers } from '../purchase-inventory/purchase-duty-members';
import { resolvePurchaseLifecycleStage } from '../purchase-inventory/purchase-lifecycle-projection';
import type { PurchaseWorkflowStore } from '../purchase-inventory/purchase-workflow.store';
import { building, type Task } from './personal-tasks';

type Assignments = Awaited<ReturnType<PurchaseWorkflowStore['todoAssignments']>>;

export function purchaseTasks(records: PurchaseWorkflowRecord[], assignments: Assignments,
  access: AccessConfigurationService, principal: AccessPrincipal, appId:string, openId:string, scopes:string[],
  purchasePage:boolean, inventoryPage:boolean): Task[] {
  const batches = new Map<string, Assignments['batches'][number] | null>();
  for (const item of assignments.batches) batches.set(item.id, batches.has(item.id) ? null : item);
  const result:Task[] = [];
  const duties = new Map<string,boolean>();
  for (const record of records) {
    const stage = resolvePurchaseLifecycleStage(record.status);
    if (!record.recordId || !['application','ordering','receipt','inbound'].includes(stage)) continue;
    const action = stage==='application'?'approve':stage==='receipt'?'receive':stage==='ordering'?'order':'inbound';
    if (assignments.handled.has(record.recordId+':'+action) ||
        (action==='approve' && assignments.handled.has(record.recordId+':reject'))) continue;
    const target = purchaseAuthorityTarget(record);
    if (!target) continue;
    const scope = building(target.building);
    if (!scope || !scopes.includes(scope)) continue;
    const batch = batches.get(record.recordId);
    if (batch === null || (record.approvalBatchId && record.approvalBatchId !== batch?.batch) ||
        (batch && ((batch.appId && batch.appId !== appId) || ['processing','manual_reconciliation'].includes(batch.state) ||
        (batch.target && (batch.target.building !== target.building || batch.target.specialty !== target.specialty)) ||
        (stage !== 'application' && batch.status !== 'approved')))) continue;
    const assigned = (kind:AuthorityDutyKind) => {
      const key = [kind,scope,target.specialty].join(':');
      if (!duties.has(key)) duties.set(key,purchaseCurrentDutyMembers(access,kind,target)?.filter(p=>p.openId===openId).length===1);
      return duties.get(key);
    };
    let status = '';
    if (stage === 'inbound') {
      if (!inventoryPage || !canPerformBusinessAction(principal,{ module:'inventory',action:'read', ...target }) ||
          !canPerformBusinessAction(principal,{ module:'inventory',action:'confirm', ...target }) || !assigned('warehouse_approver')) continue;
      try { assertPurchaseInboundExecutionScope(principal, target.building); } catch { continue; }
      status = '待入库';
    } else {
      if (!purchasePage || !canPerformBusinessAction(principal,{module:'purchase',action:'read',...target})) continue;
      if (stage === 'application' && canPerformBusinessAction(principal,{module:'purchase',action:'approve',...target})) {
        const recipient = batch ? batch.status === 'pending' &&
          ['active','reject_editing','awaiting_delivery'].includes(batch.state) &&
          (batch.managers?.length ? batch.managers.filter(id=>id===openId).length===1 : batch.recipient===openId)
          : assignments.single.has(record.recordId);
        if (recipient && assigned('purchase_manager')) status='待审批';
        if (!batch && !recipient && !isPurchaseManagerApprovalEnabled() &&
            assignments.direct.has(record.recordId) && assigned('purchase_approver')) status='待审批';
      }
      if (stage === 'ordering' && record.purchaserOpenId === openId &&
          (!batch || (batch.buyer === openId && ['building_self','comprehensive'].includes(batch.choice))) &&
          assigned(batch?.choice==='building_self' ? 'building_executor' : 'purchase_executor') &&
          canPerformBusinessAction(principal,{module:'purchase',action:'order',...target})) status='待下单';
      if (stage === 'receipt' && record.requesterOpenId === openId && (!batch || batch.requester===openId) &&
          canPerformBusinessAction(principal,{module:'purchase',action:'receive',...target})) status='待签收';
    }
    const title = [record.requestCode,record.itemName].filter(Boolean).join(' · ').trim();
    if (status && title) result.push({kind:stage==='inbound'?'inbound':'purchase', id:record.recordId,
      scope,status,title:title.slice(0,260)});
  }
  return result;
}

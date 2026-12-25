import { BadRequestException, ForbiddenException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { InventoryOutboundApprovalGateway, stableUuid } from '../inventory-outbound-approval/inventory-outbound-approval.gateway';
import { InventoryWarehouseRoleDirectory } from '../inventory-outbound-approval/inventory-warehouse-role-directory';
import { InventoryInboundTaskLedgerStore, type InventoryInboundTaskLedgerEntry } from './inventory-inbound-task-ledger.store';
import { InventoryMovementCommandService } from './inventory-movement-command.service';
import { validateMovementCreateRequest } from './inventory-movement-command.rules';
import { PurchaseInboundCategoryTaskLedgerStore, type PurchaseInboundCategoryTaskLedgerEntry } from './purchase-inbound-category-task-ledger.store';
import type { InventoryNewItemInput, PurchaseInboundCategoryTask } from '../../../shared/inventory-management.interface';

type Entry = InventoryInboundTaskLedgerEntry | PurchaseInboundCategoryTaskLedgerEntry;
const workflowType = 'inventory_inbound_name';
const nameReviewMessage = '新增物品名称审批中，等待 H 楼库房管理员审核';

@Injectable()
export class InventoryInboundNameApprovalService {
  private readonly logger = new Logger(InventoryInboundNameApprovalService.name);

  constructor(
    private readonly movement: InventoryMovementCommandService,
    private readonly directory: InventoryWarehouseRoleDirectory,
    private readonly gateway: InventoryOutboundApprovalGateway,
    private readonly inbound: InventoryInboundTaskLedgerStore,
    private readonly category: PurchaseInboundCategoryTaskLedgerStore,
  ) {}

  // A running task owns the check and delivery. Waiting tasks cannot be claimed by recovery workers.
  async holdForReview(entry: Entry, ownerToken: string): Promise<boolean> {
    if (entry.nameReview?.status !== 'checking') return false;
    const { request, principal, task } = entry;
    const item = request.newItem as InventoryNewItemInput;
    if (!item || typeof item.name !== 'string' || !item.name.trim()) {
      throw new BadRequestException('请填写物品名称');
    }
    validateMovementCreateRequest({
      type: 'inbound', mode: 'new', newItem: item, building: request.building,
      quantity: request.quantity, occurredAt: request.occurredAt, clientMutationId: request.clientMutationId!,
    }, undefined);
    const store = 'kind' in entry ? this.inbound : this.category;
    const running = task as PurchaseInboundCategoryTask;
    if (item.selectedLedgerName) {
      const names = await this.movement.getInboundNames(principal, request.building, true);
      if (item.name.trim() === item.selectedLedgerName && names.includes(item.selectedLedgerName)) {
        await store.updateTask(task.id, running, ownerToken, { status: 'selected', recipients: [] });
        return false;
      }
    }
    const managers = await this.directory.resolveNotificationRecipients('H楼', true);
    if (!managers.length) throw new ServiceUnavailableException('H楼未配置库房管理员');
    const recipients = [...entry.nameReview.recipients];
    for (const manager of managers) {
      if (recipients.some(user => user.openId === manager.openId)) continue;
      await store.renewClaim(task.id, ownerToken);
      const messageId = await this.gateway.sendInteractiveCard(
        manager.openId, buildCard(entry), stableUuid(`${workflowType}:${task.id}:${manager.openId}`),
      );
      recipients.push({ openId: manager.openId, messageId });
      await store.updateTask(task.id, running, ownerToken, { status: 'checking', recipients });
    }
    await store.updateTask(task.id, {
      ...running, status: 'pending', updatedAt: new Date().toISOString(), message: nameReviewMessage,
    }, ownerToken, { status: 'waiting', recipients });
    return true;
  }

  async handle(payload: unknown) {
    const event = payload as {
      event_type?: string;
      operator?: { open_id?: string };
      context?: { open_message_id?: string };
      action?: { tag?: string; value?: { workflowType?: string; action?: string; taskId?: string } };
    };
    const value = event.action?.value;
    const actor = event.operator?.open_id;
    const messageId = event.context?.open_message_id;
    if ((event.event_type && event.event_type !== 'card.action.trigger') || event.action?.tag !== 'button' ||
        value?.workflowType !== workflowType || !value.taskId ||
        !/^(inventory-inbound-(manual|purchase)|purchase-inbound-category)-[a-f0-9-]{36}$/u.test(value.taskId) ||
        !actor || !messageId || (value.action !== 'approve' && value.action !== 'reject')) {
      throw new BadRequestException('名称审批操作无效');
    }
    const managers = await this.directory.resolveNotificationRecipients('H楼', true);
    if (!managers.some(user => user.openId === actor)) throw new ForbiddenException('仅 H 楼库房管理员可审批');
    const store = value.taskId.startsWith('purchase-inbound-category-') ? this.category : this.inbound;
    const entry = await store.decideNameReview(value.taskId, actor, messageId, value.action === 'approve');
    const review = entry.nameReview!;
    if (review.status === 'checking') throw new ServiceUnavailableException('审批卡片正在发送，请稍后重试');
    const outcome = review.status === 'approved' ? '名称审批已通过' : '名称审批已驳回';
    const card = buildCard(entry, outcome);
    const updates = await Promise.allSettled(review.recipients.map(user =>
      this.gateway.patchInteractiveCard(user.messageId, card)));
    if (updates.some(result => result.status === 'rejected')) {
      this.logger.warn(`名称审批卡片更新失败，任务 ${entry.task.id} 已保存审批结果`);
    }
    return { toast: { type: 'info' as const, content: outcome } };
  }
}

function buildCard(entry: Entry, outcome?: string) {
  const { request, task, principal } = entry;
  const item = request.newItem!;
  const lines = [
    `物品名称  ${item.name.trim()}`,
    `入库楼栋  ${request.building}`,
    `物品分类  ${item.primaryCategory} / ${item.secondaryCategory}`,
    `规格型号  ${item.specification}`,
    `申请人  ${principal.displayName || '平台用户'}`,
    outcome || '通过后继续办理，驳回后需重新提交。',
  ];
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: { template: outcome ? 'grey' : 'blue', title: { tag: 'plain_text', content: '新增物品名称审批' } },
    body: {
      elements: [
        ...lines.map(content => ({ tag: 'div', text: { tag: 'plain_text', content } })),
        ...(outcome ? [] : ['approve', 'reject'].map(action => ({
          tag: 'button',
          type: action === 'approve' ? 'primary_filled' : 'danger',
          text: { tag: 'plain_text', content: action === 'approve' ? '同意' : '驳回' },
          behaviors: [{ type: 'callback', value: { workflowType, taskId: task.id, action } }],
        }))),
      ],
    },
  };
}

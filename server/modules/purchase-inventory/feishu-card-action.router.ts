import { PersonnelProfileCardActionService } from '../../common/access/personnel-profile-card-action.service';
import { AccessConfigurationService, useConfiguredCardAuthorizationSnapshots } from '../../common/access/access-configuration.service';
import { isReadonlyCopyCallback, observeCardCallbackResult } from '../../common/feishu-card-copy/transport';
import { currentHotfixActivation } from '../../common/hotfix-runtime-activation';
import { assertFeishuBusinessIdentity } from '../../common/access/feishu-business-identity';
import {
  HttpException,
  Injectable,
  Inject,
  Logger,
  ServiceUnavailableException,
  Optional,
} from '@nestjs/common';
import { readEnv } from '../../common/config/external-services.config';
import { parseLeaveLongConnectionCardAction } from '../leave-workflow/leave-workflow.callback';
import { LeaveWorkflowService } from '../leave-workflow/leave-workflow.service';
import { parseOvertimeLongConnectionCardAction } from '../overtime-workflow/overtime-workflow.callback';
import {
  toFeishuRawCardUpdate,
  type FeishuCardActionResponse,
} from '../overtime-workflow/overtime-workflow.card-action.consumer';
import { OvertimeWorkflowService } from '../overtime-workflow/overtime-workflow.service';
import { PurchaseManagerApprovalService } from './purchase-manager-approval.service';
import { readPurchaseManagerApprover, readPurchaseManagerApprovers } from './purchase-manager-approval.config';
import {
  parsePurchaseLongConnectionCardAction,
  PURCHASE_ORDER_ACCEPTANCE_PENDING,
  type PurchaseCardCallbackConfig,
  type PurchaseCardCallbackResult,
} from './purchase-workflow-callback';
import { PurchaseApprovalSourcePendingError, PurchaseWorkflowService } from './purchase-workflow.service';
import { PurchaseWorkflowStore } from './purchase-workflow.store';
import { parseTodayOperationsAnomalyCardAction } from '../bitable-sync/today-operations-anomaly.callback';
import { TodayOperationsAnomalyService } from '../bitable-sync/today-operations-anomaly.service';
import { TodayOperationsFollowUpCardService } from '../bitable-sync/today-operations-follow-up-card.service';
import { InventoryOutboundApprovalService } from '../inventory-outbound-approval/inventory-outbound-approval.service';
import { ModuleRef } from '@nestjs/core';
import { InventoryInboundNameApprovalService } from '../inventory-management/inventory-inbound-name-approval.service';
import { ThresholdAdjustmentService } from '../threshold-management/threshold-adjustment.service';
import { FeishuCardActionExecution, FeishuCardActionDeadlineError, CARD_ACTION_PROCESSING_RESPONSE, deferFeishuCardWork } from '../../common/feishu-card-action-execution';
import { cardActionDiagnosticName } from '../../common/feishu-card-action-diagnostics';
import { FeishuCardCallbackFeedbackService } from '../../common/feishu-card-callback-feedback.service';
import { PurchaseLifecycleReceiptImageRuntime } from './purchase-lifecycle-receipt-image-runtime';
import { parsePurchaseReceiptImageMessage } from './purchase-receipt-image-message';
import { AttendanceCorrectionCardActions } from '../attendance-correction/attendance-correction.card-actions';
import { handleTrainingCard, isTrainingCard, trainingCardEnabled, trainingPending } from '../immersive-sandbox/training-card-action';

const ACCEPTED_RESPONSE: FeishuCardActionResponse = {
  toast: { type: 'info', content: '审批操作已受理' },
};
const REPLAY_RESPONSE: FeishuCardActionResponse = {
  toast: { type: 'warning', content: '该申请已处理或正在处理' },
};
const ERROR_RESPONSE: FeishuCardActionResponse = {
  toast: { type: 'error', content: '审批处理失败，请稍后重试' },
};

type CardActionKind =
  | 'e_training_download'
  | 'attendance_correction'
  | 'profile_change'
  | 'leave'
  | 'overtime'
  | 'purchase'
  | 'inventory_outbound'
  | 'inventory_inbound_name'
  | 'threshold_adjustment'
  | 'today_operations_followup'
  | 'today_operations_anomaly';
type PurchaseAction = Exclude<
  PurchaseCardCallbackResult,
  { kind: 'challenge' }
>;

@Injectable()
export class FeishuCardActionRouter {
  private readonly logger = new Logger(FeishuCardActionRouter.name);
  private readonly execution = new FeishuCardActionExecution<FeishuCardActionResponse>((error) => {
    this.logger.error(`卡片延后处理失败，可安全重试：${safeErrorMessage(error)}`);
  });

  constructor(
    private readonly overtimeWorkflowService: OvertimeWorkflowService,
    private readonly leaveWorkflowService: LeaveWorkflowService,
    private readonly purchaseWorkflowService: PurchaseWorkflowService,
    private readonly purchaseWorkflowStore: PurchaseWorkflowStore,
    private readonly purchaseManagerApprovalService: PurchaseManagerApprovalService,
    private readonly todayOperationsAnomalyService: TodayOperationsAnomalyService,
    private readonly inventoryOutboundApprovalService: InventoryOutboundApprovalService,
    @Optional() private readonly thresholdAdjustments?: ThresholdAdjustmentService,
    @Inject(AccessConfigurationService) private readonly accessConfiguration?: AccessConfigurationService,
    @Optional() private readonly followUpCards?: TodayOperationsFollowUpCardService,
    @Optional() private readonly callbackFeedback?: FeishuCardCallbackFeedbackService,
    @Optional() private readonly lifecycleReceiptImages?: PurchaseLifecycleReceiptImageRuntime,
    @Optional() private readonly profileReviews?: PersonnelProfileCardActionService,
    @Optional() private readonly attendanceCorrections?: AttendanceCorrectionCardActions,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  isAnyEnabled(): boolean {
    return (
      trainingCardEnabled() ||
      Boolean(this.profileReviews?.isEnabled()) ||
      Boolean(this.attendanceCorrections?.isEnabled()) ||
      this.overtimeWorkflowService.isEnabled() ||
      this.leaveWorkflowService.isEnabled() ||
      this.purchaseWorkflowService.isEnabled() ||
      this.purchaseManagerApprovalService.isEnabled() ||
      this.todayOperationsAnomalyService.isEnabled() ||
      this.inventoryOutboundApprovalService.isEnabled() ||
      Boolean(this.thresholdAdjustments?.isEnabled()) || Boolean(this.followUpCards?.isEnabled()) ||
      /^(1|true|yes|on)$/i.test(readEnv('PURCHASE_LIFECYCLE_CARD_ENABLED')) || this.lifecycleReceiptImages?.isReady()===true
    );
  }

  async handle(payload: unknown): Promise<FeishuCardActionResponse> {
    const receivedAt = performance.now();
    if (!currentHotfixActivation().isAcceptingNewWork()) {
      return { toast: { type: 'error', content: '系统更新中，本次操作未受理，请稍后重试' } };
    }
    let kind: CardActionKind | undefined;
    try {
      const phases = { guardMs: null as number | null, businessMs: null as number | null, toast: null as FeishuCardActionResponse['toast']['type'] | null };
      return await this.execution.run(requireObject(payload), async () => {
        const copyLookup = isReadonlyCopyCallback(payload);
        const readonlyCopy = typeof copyLookup === 'boolean' ? copyLookup : await copyLookup;
        phases.guardMs = Math.round(performance.now() - receivedAt);
        if (readonlyCopy) {
          phases.toast = 'error';
          return { toast: { type: 'error', content: '此卡片为只读同步副本，请在原卡片办理' } };
        }
        kind = classifyCardAction(payload);
        const businessAt = performance.now();
        const result = await this.dispatch(payload, kind).finally(() => { phases.businessMs = Math.round(performance.now() - businessAt); });
        phases.toast = result.toast.type;
        const source = kind === 'inventory_outbound' || kind === 'inventory_inbound_name' || kind === 'threshold_adjustment' ? 'inventory-outbound'
          : kind === 'today_operations_followup' || kind === 'today_operations_anomaly' ? 'today-operations' : kind;
        if (source !== 'attendance_correction' && source !== 'e_training_download') void observeCardCallbackResult(source, payload, result);
        return result;
      }, {
        receivedAt,
        onLateFailure: error => kind && kind !== 'e_training_download' ? this.callbackFeedback?.enqueueLateFailure(payload, kind, error) : undefined,
        onLateResult: result => kind && kind !== 'e_training_download' && result.toast.type === 'error'
          ? this.callbackFeedback?.enqueueLateFailure(payload, kind, new Error('CARD_CALLBACK_LATE_ERROR')) : undefined,
        onTiming: timing => {
          const totalMs = Math.round(performance.now() - receivedAt);
          const message = `卡片回调耗时 ${JSON.stringify({ transport: 'ws', workflow: kind ?? 'unclassified', action: cardActionDiagnosticName(payload), ...phases, ...timing, totalMs })}`;
          setImmediate(() => {
            if (totalMs >= 500 || timing.outcome !== 'completed') this.logger.warn(message);
            else this.logger.log(message);
          });
        },
      });
    } catch (error) {
      if (error instanceof FeishuCardActionDeadlineError && isTrainingCard(payload)) return trainingPending;
      this.logger.warn(`Feishu card action rejected: ${safeErrorMessage(error)}`);
      if (error instanceof FeishuCardActionDeadlineError && cardActionDiagnosticName(payload) === 'purchase_batch_order_submit') {
        return PURCHASE_ORDER_ACCEPTANCE_PENDING;
      }
      return cardActionErrorResponse(error);
    }
  }

  private async dispatch(payload: unknown, kind: CardActionKind): Promise<FeishuCardActionResponse> {
      if (kind === 'e_training_download') return handleTrainingCard(payload, this.accessConfiguration);
      if (kind === 'attendance_correction') {
        if (!this.attendanceCorrections?.isEnabled()) throw new ServiceUnavailableException('飞书补卡未启用');
        return this.attendanceCorrections.handle(payload);
      }
      if(kind==='profile_change'){if(!this.profileReviews?.isEnabled())throw new ServiceUnavailableException('资料审批服务未启用');return this.profileReviews.handle(payload);}
      if (kind === 'today_operations_followup') {
        if (!this.followUpCards?.isEnabled()) throw new ServiceUnavailableException('异常跟进卡片服务未启用');
        const result = await this.followUpCards.handle(payload);
        return { toast: result.toast, ...(result.card ? { card: toFeishuRawCardUpdate(result.card) } : {}) };
      }
      if (kind === 'threshold_adjustment') {
        if (!this.thresholdAdjustments?.isEnabled()) {
          throw new ServiceUnavailableException('阈值审批服务未启用');
        }
        const result = await (this.thresholdAdjustments.handleCardAction(payload));
        return {
          toast: {
            type: 'info',
            content:
              result.toast ||
              (result.claimed ? '审批已受理' : '该审批已处理'),
          },
          ...(result.card ? { card: toFeishuRawCardUpdate(result.card) } : {}),
        };
      }
      if (kind === 'leave') return await this.handleLeave(payload);
      if (kind === 'today_operations_anomaly') {
        return await this.handleTodayOperationsAnomaly(payload);
      }
      if (kind === 'inventory_inbound_name') {
        const approval = this.moduleRef?.get(InventoryInboundNameApprovalService, { strict: false });
        if (!approval) throw new ServiceUnavailableException('入库名称审批服务尚未就绪');
        return approval.handle(payload);
      }
      if (kind === 'inventory_outbound') {
        return await this.handleInventoryOutbound(payload);
      }
      return kind === 'overtime'
        ? await this.handleOvertime(payload)
        : await this.handlePurchase(payload);
  }

  async handleMessage(payload: unknown): Promise<void> {
    if (!currentHotfixActivation().isAcceptingNewWork()) {
      throw new ServiceUnavailableException('系统更新中，本次消息未受理，请稍后重试');
    }
    try {
      // Explicit replies to a correction draft must win over legacy image
      // intent matching, which may be broad for the same sender.
      if (await this.attendanceCorrections?.handleMessage(payload)) return;
      const image=parsePurchaseReceiptImageMessage(payload);
      if(image && this.lifecycleReceiptImages && await this.purchaseWorkflowStore.ownsLifecycleReceiptImageMessage(readEnv('FEISHU_APP_ID'),image.actorOpenId,image.eventId,image.messageId)) {
        // Ownership is only a route hint. The runtime must still authenticate
        // the original WS object, read back the message and atomically bind it.
        await this.lifecycleReceiptImages.accept(payload);
        return;
      }
      if (!this.purchaseManagerApprovalService.isEnabled()) return;
      const result =
        await this.purchaseManagerApprovalService.handlePurchaseReceiptImageMessage(
          payload,
        );
      if (result.enqueued) {
        void this.purchaseManagerApprovalService
          .runPendingTasks()
          .catch((error) => {
            this.logger.error(
              `采购签收图片已受理，但立即入库失败，将由后台重试：${safeErrorMessage(error)}`,
            );
          });
      }
    } catch (error) {
      this.logger.warn(`飞书图片消息处理失败：${safeErrorMessage(error)}`);
      throw error;
    }
  }

  private async handleLeave(
    payload: unknown,
  ): Promise<FeishuCardActionResponse> {
    if (!this.leaveWorkflowService.isEnabled()) {
      throw new ServiceUnavailableException('请休假审批卡片未启用');
    }
    const result = parseLeaveLongConnectionCardAction(payload);
    if (result.kind === 'adjustment_no_change') {
      await this.leaveWorkflowService.assertSubstituteAdjustmentNoChange(result);
      return { toast: { type: 'info', content: '未选择调整人员，未提交变更' } };
    }
    if (result.kind === 'adjustment_view') {
      const update = await this.leaveWorkflowService.prepareSubstituteAdjustmentNavigation(result);
      deferFeishuCardWork(update,
        error => this.logger.error(`替班调整视图更新失败，可从原卡片重试：${safeErrorMessage(error)}`));
      return { toast: { type: 'info', content: '正在更新替班安排' } };
    }
    if (result.kind === 'view') {
      const viewInput = {
        recordId: result.recordId, stageKey: result.stageKey, stageVersion: result.stageVersion, actorOpenId: result.actorOpenId,
        messageId: result.messageId, view: result.view,
        ...(result.shiftSelections ? { shiftSelections: result.shiftSelections } : {}),
        ...(result.substituteRequired !== undefined ? { substituteRequired: result.substituteRequired } : {}),
        pageState: result.pageState,
        pageViewKey: result.pageViewKey,
        pageCommand: result.pageCommand,
        pageCandidate: result.pageCandidate,
      };
      if (result.view === 'substitute_review' || result.view === 'substitute_page') {
        const update = await this.leaveWorkflowService.prepareApprovalCardNavigation(viewInput);
        deferFeishuCardWork(update,
          error => this.logger.error(`请休假替班核对视图更新失败，可从原卡片重试：${safeErrorMessage(error)}`));
        return { toast: { type: 'info', content: result.view === 'substitute_page' ? '正在更新替班安排' : '正在打开核对页，请稍后查看卡片' } };
      }
      const card = await (this.leaveWorkflowService.renderApprovalCardView(viewInput));
      deferFeishuCardWork(() => this.leaveWorkflowService.patchApprovalCardView(viewInput, card),
        error => this.logger.error(`请休假审批视图更新失败，可从原卡片重试：${safeErrorMessage(error)}`));
      return {
        toast: {
          type: 'info',
          content:
            result.view === 'rejection'
              ? '请填写驳回原因'
              : result.view === 'substitute_required'
                ? '请完成替班安排'
                : result.view === 'substitute_not_required'
                  ? '已选择无需替班'
                  : '已返回审批',
        },
      };
    }
    if (result.kind === 'substitute_update') {
      const claim = await (this.leaveWorkflowService.acceptSubstituteUpdateAction({
          eventId: result.eventId,
          recordId: result.recordId,
          expectedRevision: result.expectedRevision,
          actorOpenId: result.actorOpenId,
          messageId: result.messageId,
          ...(result.pageViewKey ? { pageViewKey: result.pageViewKey } : {}),
          substitutePersonRecordId: result.substitutePersonRecordId,
          shiftSelections: result.shiftSelections,
          ...(result.clearShiftKey ? { clearShiftKey: result.clearShiftKey } : {}),
          ...(result.pagedSubstitution ? { pagedSubstitution: true as const } : {}),
        }));
      if (!('card' in claim)) {
        const content = claim.validationPending === 'own'
          ? '已提交，正在核验替班调整，请稍后查看原卡片'
          : '该替班调整正在核验，请稍后查看卡片';
        return { toast: { type: 'info', content } };
      }
      if (claim.claimed) {
        deferFeishuCardWork(() => this.leaveWorkflowService.runPendingTasks(),
          error => this.logger.error(`请休假替班调整已受理，后台同步失败：${safeErrorMessage(error)}`));
      }
      return {
        ...(claim.claimed ? ACCEPTED_RESPONSE : REPLAY_RESPONSE),
        card: toFeishuRawCardUpdate(claim.card),
      };
    }
    const approval = {
      eventId: result.eventId,
      recordId: result.recordId,
      stageKey: result.stageKey,
      stageVersion: result.stageVersion,
      action: result.action,
      actorOpenId: result.actorOpenId,
      messageId: result.messageId,
      ...(result.pageViewKey ? { pageViewKey: result.pageViewKey } : {}),
      substituteRequired: result.substituteRequired,
      substitutePersonRecordId: result.substitutePersonRecordId,
      shiftSelections: result.shiftSelections,
      rejectionReason: result.rejectionReason,
    };
    const claim = result.action === 'approve'
      ? await this.leaveWorkflowService.acceptApprovalAction(approval, { deferSubstituteValidation: true })
      : await this.leaveWorkflowService.acceptApprovalAction(approval);
    if (claim.validationPending === 'other') {
      return { toast: { type: 'info', content: '本阶段正在核验，请稍后查看卡片' } };
    }
    if (claim.validationPending === 'own') {
      return { toast: { type: 'info', content: '已提交，正在核验替班安排' }, card: toFeishuRawCardUpdate(claim.card) };
    }
    if (claim.claimed) {
      deferFeishuCardWork(() => this.leaveWorkflowService.runPendingTasks(),
        error => this.logger.error(`请休假审批已受理，后台同步失败：${safeErrorMessage(error)}`));
    }
    return {
      ...(claim.claimed ? ACCEPTED_RESPONSE : REPLAY_RESPONSE),
      card: toFeishuRawCardUpdate(claim.card),
    };
  }

  private async handleOvertime(
    payload: unknown,
  ): Promise<FeishuCardActionResponse> {
    if (!this.overtimeWorkflowService.isEnabled()) {
      throw new ServiceUnavailableException('加班审批卡片未启用');
    }
    const result = parseOvertimeLongConnectionCardAction(payload);
    const claim = await (this.overtimeWorkflowService.acceptApprovalAction({
        eventId: result.eventId,
        recordId: result.recordId,
        action: result.action,
        actorOpenId: result.actorOpenId,
        messageId: result.messageId,
      }));
    if (claim.claimed) {
      deferFeishuCardWork(() => this.overtimeWorkflowService.runPendingTasks(),
        error => this.logger.error(`加班审批已受理，后台同步失败：${safeErrorMessage(error)}`));
    }
    return {
      ...(claim.claimed ? ACCEPTED_RESPONSE : REPLAY_RESPONSE),
      card: toFeishuRawCardUpdate(claim.card),
    };
  }

  private async handleInventoryOutbound(
    payload: unknown,
  ): Promise<FeishuCardActionResponse> {
    if (!this.inventoryOutboundApprovalService.isEnabled()) {
      throw new ServiceUnavailableException('出库审批卡片未启用');
    }
    const result = await (this.inventoryOutboundApprovalService.handleCardAction(payload));
    if (result.claimed) {
      deferFeishuCardWork(() => this.inventoryOutboundApprovalService.runPending(),
        error => this.logger.error(`出库审批已受理，后台同步失败：${safeErrorMessage(error)}`));
    }
    return {
      ...(result.toast
        ? { toast: { type: 'info' as const, content: result.toast } }
        : result.claimed
          ? ACCEPTED_RESPONSE
          : REPLAY_RESPONSE),
      card: toFeishuRawCardUpdate(result.card),
    };
  }

  private async handlePurchase(
    payload: unknown,
  ): Promise<FeishuCardActionResponse> {
    const result = parsePurchaseLongConnectionCardAction(
      payload,
      readPurchaseLongConnectionConfig(
        this.purchaseManagerApprovalService.isEnabled(),
      ),
    );
    if (result.kind === 'legacy_action') {
      assertFeishuBusinessIdentity(this.accessConfiguration, result.operatorOpenId);
      if (!this.purchaseWorkflowService.isEnabled()) {
        throw new ServiceUnavailableException('采购审批卡片未启用');
      }
      const claim = await (this.purchaseWorkflowService.acceptApprovalCardAction({
          eventId: result.eventId,
          recordId: result.executionRecordId,
          action: result.action,
          actorOpenId: result.operatorOpenId,
          ...(result.messageId ? { deliveryMessageId: result.messageId } : {}),
        }));
      if (claim.claimed) {
        const { key, eventId } = claim.entry;
        deferFeishuCardWork(() => this.purchaseWorkflowService.runAcceptedApprovalCardAction({ key, eventId }),
          error => this.logger.warn(`采购卡片审批即时处理失败：${safeErrorMessage(error)}`));
      }
      return { ...(claim.claimed ? ACCEPTED_RESPONSE : REPLAY_RESPONSE), ...(claim.card ? { card: toFeishuRawCardUpdate(claim.card) } : {}) };
    }

    if (result.kind === 'lifecycle_page_action') {
      if (!this.purchaseManagerApprovalService.isEnabled()) throw new ServiceUnavailableException('采购全流程分页暂不可用');
      const outcome = await this.purchaseManagerApprovalService.handleLifecyclePage(result);
      return { toast: { type: 'info', content: outcome.queued ? '正在切换页面' : '切换请求已处理' } };
    }

    if (result.kind === 'lifecycle_form_action') {
      if (!this.purchaseManagerApprovalService.isEnabled()) throw new ServiceUnavailableException('采购全流程表单暂不可用');
      const response = await this.purchaseManagerApprovalService.handleLifecycleForm(result);
      if (response.claimed) this.wakePurchaseWorker('采购全流程操作');
      return { toast: response.claimed ? { type: 'info', content: '操作已受理，正在后台同步' } : REPLAY_RESPONSE.toast,
        card: toFeishuRawCardUpdate(response.card) };
    }

    if (result.kind === 'manager_batch_action') {
      return this.handlePurchaseManagerBatch(result);
    }

    if (result.kind === 'purchase_batch_fulfillment_action') {
      return this.handlePurchaseBatchFulfillment(result);
    }

    return this.handlePurchaseManager(result);
  }

  private async handleTodayOperationsAnomaly(
    payload: unknown,
  ): Promise<FeishuCardActionResponse> {
    if (!this.todayOperationsAnomalyService.isEnabled()) {
      throw new ServiceUnavailableException('今日航图异常提醒未启用');
    }
    const result = parseTodayOperationsAnomalyCardAction(payload);
    if (result.kind === 'view') {
      const card = await (this.todayOperationsAnomalyService.renderCardView({
          anomalyEventId: result.anomalyEventId,
          recordId: result.recordId,
          actorOpenId: result.actorOpenId,
          messageId: result.messageId,
          view: result.view,
        }));
      deferFeishuCardWork(() => this.todayOperationsAnomalyService.patchCardView(result.messageId, card),
        error => this.logger.warn(`今日航图异常卡片视图主动更新失败：${safeErrorMessage(error)}`));
      return {
        toast: {
          type: 'info',
          content:
            result.view === 'resolution' ? '请填写处理措施' : '已返回异常详情',
        },
        card: toFeishuRawCardUpdate(card),
      };
    }
    const claim = await (this.todayOperationsAnomalyService.acceptTerminalAction({
        anomalyEventId: result.anomalyEventId,
        recordId: result.recordId,
        eventId: result.eventId,
        actorOpenId: result.actorOpenId,
        messageId: result.messageId,
        terminal: result.action,
        treatmentMeasure: result.treatmentMeasure,
      }));
    if (claim.claimed) {
      deferFeishuCardWork(() => this.todayOperationsAnomalyService.runPendingTasks(),
        error => this.logger.error(`今日航图异常状态已受理，后台同步失败：${safeErrorMessage(error)}`));
    }
    return {
      ...(claim.claimed
        ? {
            toast: {
              type: 'info' as const,
              content:
                result.action === 'resolved' ? '处理结果已受理' : '已知悉',
            },
          }
        : REPLAY_RESPONSE),
      card: toFeishuRawCardUpdate(claim.card),
    };
  }

  private async handlePurchaseManager(
    result: Extract<PurchaseAction, { kind: 'manager_action' }>,
  ): Promise<FeishuCardActionResponse> {
    if (!this.purchaseManagerApprovalService.isEnabled()) {
      throw new ServiceUnavailableException('采购经理审批卡片未启用');
    }
    const card = await (this.purchaseManagerApprovalService.handleManagerCardAction(result));
    if (result.action === 'open_reject') {
      this.schedulePurchaseManagerViewPatch(result.messageId, result.operatorOpenId, false);
      return { toast: { type: 'info', content: '请填写驳回原因' } };
    }
    this.wakePurchaseWorker('采购审批');
    return { ...ACCEPTED_RESPONSE, card: toFeishuRawCardUpdate(card) };
  }

  private async handlePurchaseManagerBatch(
    result: Extract<PurchaseAction, { kind: 'manager_batch_action' }>,
  ): Promise<FeishuCardActionResponse> {
    if (!this.purchaseManagerApprovalService.isEnabled()) {
      throw new ServiceUnavailableException('采购批次审批卡片未启用');
    }
    if (result.lifecycle && result.action === 'open_item_reject') {
      const outcome = await this.purchaseManagerApprovalService.handleLifecycleOpen(result);
      return { toast: { type: 'info', content: outcome.queued ? '正在打开驳回表单' : '表单请求已处理' } };
    }
    const card = await (this.purchaseManagerApprovalService.handleManagerBatchCardAction(result));
    if (result.action === 'open_item_reject' || result.action === 'cancel_item_reject') {
      this.schedulePurchaseManagerViewPatch(result.messageId, result.operatorOpenId, true);
      return { toast: { type: 'info', content: result.action === 'open_item_reject' ? '请填写驳回原因' : '已返回审批列表' } };
    }
    if (
      result.action === 'approve_pending_comprehensive' ||
      result.action === 'approve_pending_building_self' ||
      result.action === 'approve_item_comprehensive' ||
      result.action === 'approve_item_building_self' ||
      result.action === 'submit_item_reject'
    ) {
      this.wakePurchaseWorker('采购批次审批');
    }
    return { ...ACCEPTED_RESPONSE, card: toFeishuRawCardUpdate(card) };
  }

  private wakePurchaseWorker(operation: string): void {
    deferFeishuCardWork(() => this.purchaseManagerApprovalService.runAcceptedTasks(),
      error => this.logger.error(`${operation}已受理，后台同步失败：${safeErrorMessage(error)}`));
  }

  private schedulePurchaseManagerViewPatch(messageId: string, actorOpenId: string, batch: boolean): void {
    setImmediate(() => {
      void this.purchaseManagerApprovalService.patchManagerApprovalCardView(messageId, actorOpenId, batch)
        .catch(error => this.logger.error(`采购审批卡片视图切换失败，可由用户重试：${safeErrorMessage(error)}`));
    });
  }

  private async handlePurchaseBatchFulfillment(
    result: Extract<
      PurchaseAction,
      { kind: 'purchase_batch_fulfillment_action' }
    >,
  ): Promise<FeishuCardActionResponse> {
    if (!this.purchaseManagerApprovalService.isEnabled()) {
      throw new ServiceUnavailableException('采购批次履约卡片未启用');
    }
    if (result.lifecycle && (result.action === 'open_order' || result.action === 'open_receipt')) {
      const outcome = await this.purchaseManagerApprovalService.handleLifecycleOpen(result);
      return { toast: { type: 'info', content: outcome.queued ? '正在打开填写表单' : '表单请求已处理' } };
    }
    if (result.lifecycle && (result.action === 'prepare_receipt_photo' || result.action === 'prepare_invoice')) {
      const service = this.purchaseManagerApprovalService as typeof this.purchaseManagerApprovalService & { handleLifecyclePrepareReceiptImage?: (action: typeof result) => Promise<{status:'pending'|'ready'|'failed'}> };
      if (!/^oc_[A-Za-z0-9_-]+$/.test(result.authenticatedChatId || '') || typeof service.handleLifecyclePrepareReceiptImage !== 'function') throw new ServiceUnavailableException('采购全流程签收附件尚未就绪');
      const outcome = await service.handleLifecyclePrepareReceiptImage(result);
      if (!['pending','ready','failed'].includes(outcome?.status)) throw new ServiceUnavailableException('采购全流程签收附件状态不可用');
      return { toast:{type:outcome.status === 'failed' ? 'error' : 'info',content:outcome.status === 'ready' ? '请在当前私聊发送图片' : outcome.status === 'failed' ? '上传权限核验失败，请重试' : '正在核验上传权限'} };
    }
    if (result.lifecycle && (result.action === 'return_purchase_list' || result.action === 'return_receipt_list')) throw new ServiceUnavailableException('采购全流程返回操作暂不可用');
    const response = result.action === 'submit_order' && !result.lifecycle
      ? await this.purchaseManagerApprovalService.handlePurchaseBatchFulfillmentCardAction(result, true)
      : await this.purchaseManagerApprovalService.handlePurchaseBatchFulfillmentCardAction(result);
    if ('orderReceipt' in response) return { toast: response.orderReceipt };
    if (response.claimed) this.wakePurchaseWorker('采购履约操作');
    const isNavigation =
      result.action === 'open_order' ||
      result.action === 'return_purchase_list' ||
      result.action === 'open_receipt' ||
      result.action === 'return_receipt_list' ||
      result.action === 'prepare_receipt_photo' ||
      result.action === 'prepare_invoice';
    if (isNavigation) {
      setImmediate(() => {
        void this.purchaseManagerApprovalService
          .patchPurchaseBatchFulfillmentCardView(
            result.messageId,
            response.card,
            result.updateToken,
          )
          .catch((error) => {
            this.logger.error(
              `采购履约卡片视图切换失败，可由用户重试：${safeErrorMessage(error)}`,
            );
          });
      });
    }
    const callbackResponse: FeishuCardActionResponse = {
      toast: isNavigation
        ? {
            type: 'info',
            content:
              result.action === 'open_order'
                ? '请填写下单结果'
                : result.action === 'open_receipt'
                  ? '请填写签收信息'
                  : result.action === 'prepare_receipt_photo'
                    ? '请直接在当前会话发送签收照片'
                    : result.action === 'prepare_invoice'
                      ? '请直接在当前会话发送发票图片'
                      : '已返回任务列表',
          }
        : response.claimed
          ? { type: 'info', content: '操作已受理，正在后台同步' }
          : REPLAY_RESPONSE.toast,
    };
    return isNavigation
      ? callbackResponse
      : { ...callbackResponse, card: toFeishuRawCardUpdate(response.card) };
  }
}

function classifyCardAction(payload: unknown): CardActionKind {
  const event = requireObject(payload);
  if (
    event.event_type !== undefined &&
    event.event_type !== 'card.action.trigger'
  ) {
    throw new Error('飞书卡片回调事件类型无效');
  }
  const action = requireObject(event.action);
  if (isTrainingCard(payload)) return 'e_training_download';
  if (typeof action.name === 'string' && /^attendance_correction_(?:pick_date|pick_point|submit|reject):/u.test(action.name)) return 'attendance_correction';
  if (action.value && typeof action.value === 'object' && !Array.isArray(action.value)) {
    const value = action.value as Record<string, unknown>;
    if (value.module === 'attendance_correction') return 'attendance_correction';
    if (value.workflowType === 'profile_change') return 'profile_change';
    if (value.workflowType === 'leave') return 'leave';
  }
  if (typeof action.name === 'string' && action.name.startsWith('today_followup_submit:')) return 'today_operations_followup';
  if (
    typeof action.name === 'string' &&
    /^(?:threshold_reject_submit|threshold_batch_reject|threshold_batch_pick):/.test(action.name)
  ) {
    return 'threshold_adjustment';
  }
  if (
    typeof action.name === 'string' &&
    action.name.startsWith('today_operations_resolve_submit:')
  ) {
    return 'today_operations_anomaly';
  }
  if (
    typeof action.name === 'string' &&
    action.name.startsWith('inventory_outbound_reject_submit:')
  ) {
    return 'inventory_outbound';
  }
  if (
    typeof action.name === 'string' &&
    (action.name.startsWith('leave_substitute_decision_submit:') ||
      action.name.startsWith('leave_substitute_review_submit:') ||
      action.name.startsWith('leave_substitute_review_update_submit:') ||
      action.name.startsWith('leave_approve_submit:') ||
      action.name.startsWith('leave_reject_submit:') ||
      action.name.startsWith('leave_substitute_update_submit:'))
  ) {
    return 'leave';
  }
  if (
    action.name === 'purchase_reject_submit' ||
    Object.prototype.hasOwnProperty.call(action, 'form_value')
  ) {
    return 'purchase';
  }
  const actionValue = requireObject(action.value);
  if (actionValue.workflowType === 'inventory_inbound_name') return 'inventory_inbound_name';
  if(actionValue.workflowType==='profile_change')return 'profile_change';
  if (actionValue.workflowType === 'today_operations_followup') return 'today_operations_followup';
  if (actionValue.workflowType === 'threshold_adjustment') {
    return 'threshold_adjustment';
  }
  if (actionValue.workflowType === 'today_operations_anomaly') {
    return 'today_operations_anomaly';
  }
  if (actionValue.workflowType === 'inventory_outbound') {
    return 'inventory_outbound';
  }
  if (actionValue.workflowType === 'leave') return 'leave';
  if (actionValue.version === 5 && actionValue.workflowType === 'purchase_lifecycle_page') return 'purchase';
  if (
    actionValue.version === 3 &&
    Object.prototype.hasOwnProperty.call(actionValue, 'approvalBatchId')
  ) {
    return 'purchase';
  }
  if (
    actionValue.version === 4 &&
    actionValue.workflowType === 'purchase_batch_fulfillment'
  ) {
    return 'purchase';
  }
  const value = actionValue;
  const hasOvertimeId = Object.prototype.hasOwnProperty.call(value, 'recordId');
  const hasPurchaseId = Object.prototype.hasOwnProperty.call(
    value,
    'executionRecordId',
  );
  if (hasOvertimeId === hasPurchaseId) {
    throw new Error('飞书卡片回调业务标识无效');
  }
  return hasOvertimeId ? 'overtime' : 'purchase';
}

function readPurchaseLongConnectionConfig(
  managerApprovalEnabled: boolean,
): PurchaseCardCallbackConfig {
  const legacyApproverOpenIds = Array.from(
    new Set(
      readEnv('PURCHASE_WORKFLOW_APPROVER_OPEN_IDS')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  );
  return {
    // The long connection is authenticated by app credentials. This non-empty
    // sentinel only satisfies the shared HTTP/WS parser configuration contract.
    verificationToken: 'feishu_long_connection',
    ...(useConfiguredCardAuthorizationSnapshots() ? { authorizeFromDeliverySnapshot: true } : {}),
    encryptKey: '',
    legacyApproverOpenIds,
    managerApproverOpenId: !useConfiguredCardAuthorizationSnapshots() && managerApprovalEnabled ? readPurchaseManagerApprover().openId : '',
    managerApproverOpenIds: !useConfiguredCardAuthorizationSnapshots() && managerApprovalEnabled ? readPurchaseManagerApprovers().map(person => person.openId) : undefined,
  };
}

function requireObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('飞书卡片回调格式无效');
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error('飞书卡片回调格式无效');
  }
  return value as Record<string, unknown>;
}

function safeErrorMessage(error: unknown): string {
  if (!(error instanceof Error) || !error.message) return 'unknown error';
  return error.message
    .replace(/\bc-[A-Za-z0-9_-]+\b/gu, '[redacted callback token]')
    .replace(/[\r\n\t]/gu, ' ')
    .slice(0, 300);
}

function cardActionErrorResponse(error: unknown): FeishuCardActionResponse {
  if (error instanceof FeishuCardActionDeadlineError) {
    return CARD_ACTION_PROCESSING_RESPONSE;
  }
  if (error instanceof PurchaseApprovalSourcePendingError) {
    return { toast: { type: 'warning', content: error.message } };
  }
  if (error instanceof HttpException) {
    const status = error.getStatus();
    if (status >= 400 && status < 500) {
      return {
        toast: {
          type: 'error',
          content: safeErrorMessage(error).slice(0, 100),
        },
      };
    }
  }
  return ERROR_RESPONSE;
}

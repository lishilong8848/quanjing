import { canPerformBusinessAction, isProfessionalBusinessPrincipal, isSignedInBusinessPrincipal } from '../../../shared/business-permissions';
import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Post,
  Query,
  BadRequestException,
  ServiceUnavailableException,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import type { ThresholdCommand, ThresholdRecord, ThresholdRemarkCommand } from '../../../shared/threshold-management.interface';
import { ThresholdStore, type ThresholdMutationScopeCheck } from './threshold.store';
import { ThresholdSyncService } from './threshold-sync.service';
import { Optional } from '@nestjs/common';
import { ThresholdAdjustmentService } from './threshold-adjustment.service';
import type { ThresholdAdjustmentInput, ThresholdBatchInput } from '../../../shared/threshold-adjustment.interface';
import { filterProfessionalRecords } from '../../common/access/professional-record-scope';
import { accessBuildings, canAccessBuilding } from '../../../shared/building-access';
import { AdminOnly, ProfessionalScoped } from '../../common/access/unified-access.decorators';

@Controller('api/threshold-management')
export class ThresholdController {
  constructor(
    private readonly store: ThresholdStore,
    private readonly sync?: ThresholdSyncService,
    @Optional() private readonly adjustments?: ThresholdAdjustmentService,
  ) {}
  private actor(request: Request & { accessPrincipal?: AccessPrincipal }) {
    const principal = request.accessPrincipal;
    if (!principal || (!['admin', 'editor', 'professional_admin', 'professional_engineer'].includes(principal.role) && !isProfessionalBusinessPrincipal(principal)))
      throw new ForbiddenException('当前账号无阈值管理权限');
    return `${principal.role}:${principal.accountId || request['accessPrincipalFingerprint'] || 'unrestricted'}`;
  }
  private read(request: Request & { accessPrincipal?: AccessPrincipal }): void {
    if (request['accessPageRead'] !== true) this.actor(request);
  }
  @Get('records')
  @ProfessionalScoped()
  list(
    @Req() request: Request & { accessPrincipal?: AccessPrincipal },
    @Query('force') force?: string,
    @Query('view') view?: string,
  ) {
    this.read(request);
    if (force === 'true') this.actor(request);
    const snapshotOnly = view === 'snapshot';
    if (!snapshotOnly) this.sync?.refreshSource(force === 'true');
    const principal = request.accessPrincipal;
    const canReadDirect = principal?.role === 'admin' && request['accessPageRead'] !== true
      ? (record: ThresholdRecord) => canPerformBusinessAction(principal, {
          module: 'thresholds', action: 'read', building: record.building, specialty: record.profession,
        })
      : undefined;
    const snapshot = this.store.list(snapshotOnly, canReadDirect);
    const status = this.sync?.sourceStatus();
    if (snapshotOnly && !snapshot.updatedAt && !status?.checkedAt) {
      throw new ServiceUnavailableException('阈值尚无已核对的快照');
    }
    const reader = principal && { ...principal, permissionContext: { module: 'thresholds', action: 'read' } as const };
    const scoped = filterProfessionalRecords(reader, snapshot.records, record => record.profession);
    const records = !principal || isProfessionalBusinessPrincipal(reader) || accessBuildings(principal) === null
      ? scoped
      : scoped.filter(record => canAccessBuilding(principal, record.building));
    const visibleIds = snapshot.remarks && new Set(records.map(record => record.id));
    return {
      ...snapshot,
      records,
      ...(visibleIds && { remarks: snapshot.remarks!.filter(remark => visibleIds.has(remark.thresholdId)) }),
      ...(status ? { sourceSync: status } : {}),
    };
  }
  @Post('remarks')
  @ProfessionalScoped()
  saveRemark(
    @Body() body: ThresholdRemarkCommand,
    @Req() request: Request & { accessPrincipal?: AccessPrincipal },
  ) {
    const principal = request.accessPrincipal;
    if (!isSignedInBusinessPrincipal(principal) || request['accessPageRead'] === true)
      throw new ForbiddenException('当前账号无权修改阈值备注');
    this.actor(request);
    return this.store.saveRemark(body, principal.displayName, ([record]) => {
      const scope = { module: 'thresholds', building: record.building, specialty: record.profession } as const;
      if (!canPerformBusinessAction(principal, { ...scope, action: 'read' }) ||
          !canPerformBusinessAction(principal, { ...scope, action: 'update' }))
        throw new ForbiddenException('当前账号无权修改该楼栋或专业的阈值备注');
    });
  }
  @AdminOnly()
  @Post('mutations')
  mutate(
    @Body() body: ThresholdCommand,
    @Req() request: Request & { accessPrincipal?: AccessPrincipal },
  ) {
    const actor = this.actor(request);
    if (request.accessPrincipal?.role !== 'admin')
      throw new ForbiddenException('直接保存阈值仅限管理员，其他人员请提交审批');
    if (!body || !['update', 'delete'].includes(body.operation) || !body.expectedContent ||
        typeof body.clientMutationId !== 'string' ||
        !/^threshold-direct-[a-zA-Z0-9_-]{8,140}$/.test(body.clientMutationId))
      throw new BadRequestException('编辑或删除阈值需提供当前记录版本和提交标识，请刷新后重试');
    const result = this.store.mutate(body, actor, request.accessPrincipal.displayName);
    if (result.sync?.state === 'pending') this.sync?.kick();
    return result;
  }
  @Get('adjustments/context')
  @ProfessionalScoped()
  adjustmentContext(
    @Req() request: Request & { accessPrincipal?: AccessPrincipal },
  ) {
    this.actor(request);
    if (!this.adjustments) throw new BadRequestException('阈值审批服务未接入');
    return this.adjustments.context(request.accessPrincipal!);
  }
  @Get('adjustments')
  @ProfessionalScoped()
  adjustmentList(
    @Req() request: Request & { accessPrincipal?: AccessPrincipal },
  ) {
    this.read(request);
    return this.adjustments?.list(request.accessPrincipal!) || [];
  }
  @Post('adjustments')
  @ProfessionalScoped()
  submitAdjustment(
    @Body() body: ThresholdAdjustmentInput | ThresholdBatchInput,
    @Req() request: Request & { accessPrincipal?: AccessPrincipal },
  ) {
    this.actor(request);
    if (!this.adjustments) throw new BadRequestException('阈值审批服务未接入');
    return body && typeof body === 'object' && 'items' in body
      ? this.adjustments.submitBatch(body, request.accessPrincipal!)
      : this.adjustments.submit(body as ThresholdAdjustmentInput, request.accessPrincipal!);
  }
  @Post('adjustments/retry')
  @ProfessionalScoped()
  retryAdjustment(
    @Body() body: { id: string },
    @Req() request: Request & { accessPrincipal?: AccessPrincipal },
  ) {
    this.actor(request);
    if (!this.adjustments || !/^ta-[a-f0-9-]{36}$/.test(body?.id || ''))
      throw new BadRequestException('审批申请标识无效');
    return this.adjustments.retry(body.id, request.accessPrincipal!);
  }
  @Get('sync')
  @ProfessionalScoped()
  status(
    @Query('ids') ids: string,
    @Req() request: Request & { accessPrincipal?: AccessPrincipal },
  ) {
    this.actor(request);
    const values = (ids || '').split(',');
    if (
      !values.length ||
      values.length > 100 ||
      values.some((id) => !/^[a-zA-Z0-9_-]{8,160}$/.test(id))
    )
      throw new BadRequestException('同步任务标识无效');
    return this.store.syncResults(values, this.syncScope(request, 'read'), request.accessPrincipal?.role === 'admin');
  }
  @ProfessionalScoped()
  @Get('sync/source')
  sourceStatus(
    @Req() request: Request & { accessPrincipal?: AccessPrincipal },
  ) {
    this.read(request);
    if (request['accessPageRead'] !== true) this.sync?.refreshSource();
    const { revision, remarksRevision } = this.store.list();
    return {
      sourceSync: this.sync?.sourceStatus(),
      revision,
      ...(remarksRevision && { remarksRevision }),
    };
  }
  @Post('sync/retry')
  @ProfessionalScoped()
  retry(
    @Body() body: { clientMutationId: string },
    @Req() request: Request & { accessPrincipal?: AccessPrincipal },
  ) {
    const actor = this.actor(request);
    if (
      typeof body?.clientMutationId !== 'string' ||
      !/^[a-zA-Z0-9_-]{8,160}$/.test(body.clientMutationId)
    )
      throw new BadRequestException('同步任务标识无效');
    const result = this.store.retrySync(body.clientMutationId, actor, this.syncScope(request, 'update'));
    this.sync?.kick();
    return result;
  }
  @Post('sync/accept-cloud')
  @ProfessionalScoped()
  acceptCloud(
    @Body() body: { clientMutationId: string },
    @Req() request: Request & { accessPrincipal?: AccessPrincipal },
  ) {
    const actor = this.actor(request);
    if (
      typeof body?.clientMutationId !== 'string' ||
      !/^[a-zA-Z0-9_-]{8,160}$/.test(body.clientMutationId)
    )
      throw new BadRequestException('同步任务标识无效');
    if (!this.sync) throw new BadRequestException('未接入云端同步');
    return this.sync.acceptCloud(body.clientMutationId, actor, this.syncScope(request, 'update'));
  }

  private syncScope(request: Request & { accessPrincipal?: AccessPrincipal }, action: 'read' | 'update'): ThresholdMutationScopeCheck {
    const principal = request.accessPrincipal;
    return records => {
      if (!principal || !records.length || records.some(record => !canPerformBusinessAction(principal, {
        module: 'thresholds', action, building: record.building, specialty: record.profession,
      }))) throw new ForbiddenException('同步任务超出当前授权的楼栋或专业范围');
    };
  }
}

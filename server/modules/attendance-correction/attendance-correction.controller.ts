import { BadRequestException, Body, Controller, ForbiddenException, Get, Header, HttpCode, NotFoundException, Param, Post, Query, Req, ServiceUnavailableException, StreamableFile } from '@nestjs/common';
import type { Request } from 'express';
import { randomUUID } from 'node:crypto';
import type { AccessPrincipal } from '@shared/access-control.interface';
import { readEnv } from '../../common/config/external-services.config';
import { AttendanceCorrectionService, type CorrectionSubmitBody } from './attendance-correction.service';
import { MAX_CORRECTION_IMAGE, validatedPicture } from './attendance-correction.feishu';
import { DingTalkApiBudgetError } from '../duty-schedule/dingtalk-api-budget';

type AuthenticatedRequest = Request & { accessPrincipal?: AccessPrincipal };

@Controller('api/attendance/corrections')
export class AttendanceCorrectionController {
  constructor(private readonly service: AttendanceCorrectionService) {}
  @Get()
  @Header('Cache-Control', 'private, no-store')
  list(@Req() request: AuthenticatedRequest, @Query('id') id?: string) {
    return this.service.list(request.accessPrincipal, id);
  }
  @Get('points')
  @Header('Cache-Control', 'private, no-store')
  async points(@Req() request: AuthenticatedRequest, @Query('workDate') date: string) {
    try {
      return { points: await this.service.points(this.service.principal(request.accessPrincipal), date) };
    } catch (error) {
      if (error instanceof DingTalkApiBudgetError) throw new ServiceUnavailableException(error.message);
      throw error;
    }
  }
  @Get(':id')
  @Header('Cache-Control', 'private, no-store')
  detail(@Req() request: AuthenticatedRequest, @Param('id') id: string) {
    const member = this.service.principal(request.accessPrincipal);
    return { record: this.service.view(this.service.visible(id, member), member) };
  }
  @Post()
  @HttpCode(202)
  submit(@Req() request: AuthenticatedRequest, @Body() body: CorrectionSubmitBody) {
    const member = this.writeActor(request);
    return { record: this.service.view(this.service.submit(member, body || {}), member) };
  }
  @Post('native-sync')
  @HttpCode(202)
  @Header('Cache-Control', 'private, no-store')
  nativeSync(@Req() request: AuthenticatedRequest) {
    return this.service.requestNativeSync(this.writeActor(request));
  }
  @Post(':id/decision')
  @HttpCode(202)
  decision(@Req() request: AuthenticatedRequest, @Param('id') id: string, @Body() body: { clientMutationId?: unknown; revision?: unknown; decision?: unknown; reason?: unknown }) {
    const member = this.writeActor(request);
    return { record: this.service.view(this.service.decide(member, id, body || {}), member) };
  }
  @Post(':id/cancel')
  @HttpCode(202)
  cancel(@Req() request: AuthenticatedRequest, @Param('id') id: string, @Body() body: { clientMutationId?: unknown; revision?: unknown }) {
    const member = this.writeActor(request);
    return { record: this.service.view(this.service.cancel(member, id, body || {}), member) };
  }
  @Post('evidence')
  upload(@Req() request: AuthenticatedRequest, @Body() body: { dataUrl?: unknown }) {
    const member = this.writeActor(request);
    const raw = body?.dataUrl;
    if (typeof raw !== 'string' || raw.length > Math.ceil(MAX_CORRECTION_IMAGE / 3) * 4 + 50) throw new BadRequestException('图片超过 5 MiB 或格式无效');
    const value = /^data:image\/(?:jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/u.exec(raw);
    if (!value) throw new BadRequestException('图片格式无效');
    const picture = validatedPicture(Buffer.from(value[1], 'base64'));
    const id = randomUUID();
    this.service.ledger.transaction(() => this.service.ledger.stagePicture({ id, accountId: member.accountId, ...picture }));
    return { evidenceId: id };
  }
  @Get(':id/evidence/:index')
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  evidence(@Req() request: AuthenticatedRequest, @Param('id') id: string, @Param('index') index: string) {
    const record = this.service.visible(id, this.service.principal(request.accessPrincipal));
    const evidenceId = /^[0-2]$/u.test(index) ? record.evidenceIds[Number(index)] : undefined;
    const picture = evidenceId ? this.service.ledger.picture(evidenceId, record.id) : undefined;
    if (!picture) throw new NotFoundException('补卡举证不存在或不可查看');
    return new StreamableFile(picture.bytes, { type: picture.mime, disposition: 'inline' });
  }
  private writeActor(request: AuthenticatedRequest) {
    const configured = readEnv('ATTENDANCE_CORRECTION_PORTAL_ORIGIN') || readEnv('PUBLIC_BASE_URL');
    const expected = configured ? new URL(configured).origin : `${request.protocol}://${request.get('host')}`;
    if (request.headers.origin !== expected || request.headers['sec-fetch-site'] === 'cross-site') {
      throw new ForbiddenException('补卡只能由本站或已认证的卡片提交');
    }
    return this.service.principal(request.accessPrincipal);
  }
}

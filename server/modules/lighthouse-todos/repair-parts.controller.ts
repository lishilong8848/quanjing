import { Body, Controller, Header, Headers, HttpCode, Post, Req, type RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import type { RepairPartsCommand, RepairPartsEnvelope } from '../../../shared/repair-parts.interface';
import { ProfessionalScoped, PublicAccess } from '../../common/access/unified-access.decorators';
import { RepairPartsAccess } from './repair-parts.access';
import { RepairPartsService } from './repair-parts.service';

@Controller('api')
export class RepairPartsController {
  constructor(private readonly access: RepairPartsAccess, private readonly service: RepairPartsService) {}

  @Post('lighthouse/repair-parts')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @PublicAccess()
  async relay(@Req() request: RawBodyRequest<Request>, @Body() body: RepairPartsEnvelope,
    @Headers('x-lighthouse-signature') signature: string) {
    const actor = await this.access.signed(body, signature, request.rawBody);
    return this.service.execute(actor, body.command);
  }

  @Post('inventory-management/repair-parts')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @ProfessionalScoped()
  async browser(@Req() request: Request & { accessPrincipal?: AccessPrincipal; accessPrincipalFingerprint?: string },
    @Body() command: RepairPartsCommand) {
    return this.service.execute(await this.access.browser(request, command?.action === 'todos'), command);
  }
}

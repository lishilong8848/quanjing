import { Body, Controller, Header, Inject, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import type { AccessPrincipal, AccessRole } from '../../../shared/access-control.interface';
import { UnifiedAccessService } from '../../common/access/unified-access.service';
import { GuestSubmittable } from '../../common/access/unified-access.decorators';
import type {
  NantongAssistantChatRequest,
  NantongAssistantChatResponse,
} from '../../../shared/nantong-assistant.interface';
import { NantongAssistantService } from './nantong-assistant.service';

type AssistantRequest = Request & { accessPrincipal?: AccessPrincipal; accessPrincipalFingerprint?: string; accessRole?: AccessRole };

@Controller('api/bitable/nantong-assistant')
export class NantongAssistantController {
  constructor(
    @Inject(NantongAssistantService) private readonly service: NantongAssistantService,
    @Inject(UnifiedAccessService) private readonly access: UnifiedAccessService,
  ) {}

  @Post('chat')
  @Header('Cache-Control', 'no-store')
  @GuestSubmittable()
  chat(
    @Body() body: NantongAssistantChatRequest,
    @Req() request: AssistantRequest,
  ): Promise<NantongAssistantChatResponse> {
    const role = request.accessRole || 'guest';
    const principal = request.accessPrincipalFingerprint || `guest:${request.ip || 'unknown'}`;
    return this.service.chat(body, principal, role, request, this.access);
  }
}

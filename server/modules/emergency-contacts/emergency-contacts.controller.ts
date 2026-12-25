import { Body, Controller, Get, Header, HttpCode, Param, Patch, Post, Req, Res, StreamableFile } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import { EmergencyContactsService } from './emergency-contacts.service';

type AccessRequest = Request & { accessPrincipal?: AccessPrincipal };

@Controller('api/emergency-contacts')
export class EmergencyContactsController {
  constructor(private readonly service: EmergencyContactsService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  list(@Req() request: AccessRequest) {
    return this.service.list(request.accessPrincipal);
  }

  @Post('refresh')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  refresh(@Req() request: AccessRequest) {
    return this.service.list(request.accessPrincipal, true);
  }

  @Post('records')
  @Header('Cache-Control', 'private, no-store')
  create(@Req() request: AccessRequest, @Body() body: unknown) {
    return this.service.create(request.accessPrincipal, body);
  }

  @Patch('records/:id')
  @Header('Cache-Control', 'private, no-store')
  update(@Req() request: AccessRequest, @Param('id') id: string, @Body() body: unknown) {
    return this.service.update(request.accessPrincipal, id, body);
  }

  @Post('records/:id/delete')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  deleteRecord(@Req() request: AccessRequest, @Param('id') id: string, @Body() body: unknown) {
    return this.service.deleteRecord(request.accessPrincipal, id, body);
  }

  @Patch('groups/:id')
  @Header('Cache-Control', 'private, no-store')
  renameGroup(@Req() request: AccessRequest, @Param('id') id: string, @Body() body: unknown) {
    return this.service.renameGroup(request.accessPrincipal, id, body);
  }

  @Post('positions/rename')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  renamePosition(@Req() request: AccessRequest, @Body() body: unknown) {
    return this.service.renamePosition(request.accessPrincipal, body);
  }

  @Patch('updater')
  @Header('Cache-Control', 'private, no-store')
  updateUpdater(@Req() request: AccessRequest, @Body() body: unknown) {
    return this.service.updateUpdater(request.accessPrincipal, body);
  }

  @Get('export')
  @Header('Cache-Control', 'private, no-store')
  async exportExcel(@Req() request: AccessRequest, @Res({ passthrough: true }) response: Response) {
    const { content, month } = await this.service.exportExcel(request.accessPrincipal);
    const fileName = `南通机房应急通讯录-${month}-V1.0.xlsx`;
    response.setHeader('Content-Disposition', `attachment; filename="emergency-contacts-${month}.xlsx"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
    return new StreamableFile(content, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      length: content.length,
    });
  }
}

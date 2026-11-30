import { Body, Controller, ForbiddenException, Get, Param, Patch, Post, Req, UploadedFiles, UseInterceptors } from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import type { Request } from 'express';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import { INVENTORY_INBOUND_PHOTO_MAX_BYTES, INVENTORY_INBOUND_PHOTO_MAX_COUNT, type InventoryRecordEditRequest } from '../../../shared/inventory-management.interface';
import { ProfessionalScoped } from '../../common/access/unified-access.decorators';
import { InventoryRecordEditService } from './inventory-record-edit.service';

type InventoryEditRequest = Request & { accessPrincipal?: AccessPrincipal };

@Controller('api/inventory-management/records')
export class InventoryRecordEditController {
  constructor(private readonly edits: InventoryRecordEditService) {}

  @ProfessionalScoped()
  @Get(':kind/:recordId/edit')
  getForm(@Req() request: InventoryEditRequest, @Param('kind') kind: string, @Param('recordId') recordId: string) {
    if (!request.accessPrincipal) throw new ForbiddenException('请登录后编辑库存记录');
    return this.edits.getForm(request.accessPrincipal, kind, recordId);
  }

  @ProfessionalScoped()
  @Post('ledger/:recordId/edit/photos')
  @UseInterceptors(FilesInterceptor('photos', INVENTORY_INBOUND_PHOTO_MAX_COUNT, {
    limits: { fileSize: INVENTORY_INBOUND_PHOTO_MAX_BYTES, fields: 1, fieldSize: 512, parts: INVENTORY_INBOUND_PHOTO_MAX_COUNT + 1 },
  }))
  stageLedgerPhotos(
    @Req() request: InventoryEditRequest,
    @Param('recordId') recordId: string,
    @Body('clientMutationId') mutationId: unknown,
    @UploadedFiles() files: Express.Multer.File[],
  ) {
    if (!request.accessPrincipal) throw new ForbiddenException('请登录后编辑库存记录');
    return this.edits.stageLedgerPhotos(request.accessPrincipal, recordId, mutationId, files);
  }

  @ProfessionalScoped()
  @Patch(':kind/:recordId/edit')
  updateRecord(
    @Req() request: InventoryEditRequest,
    @Param('kind') kind: string,
    @Param('recordId') recordId: string,
    @Body() body: InventoryRecordEditRequest,
  ) {
    if (!request.accessPrincipal) throw new ForbiddenException('请登录后编辑库存记录');
    return this.edits.updateRecord(request.accessPrincipal, kind, recordId, body);
  }
}

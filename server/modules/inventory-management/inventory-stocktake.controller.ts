import { ProfessionalScoped } from '../../common/access/unified-access.decorators';
import {
  Body,
  ForbiddenException,
  Get,
  HttpCode,
  Post,
  Query,
  Req,
  Optional,
  Header,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request } from 'express';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import type { WarehouseBuilding } from '../../../shared/inventory-management.interface';
import type {
  StocktakeCompleteRequest,
  StocktakeGenerationRequest,
  StocktakeLineRequest,
  StocktakeWriteRequest,
  StocktakeScope,
  StocktakeBulkRequest,
  StocktakeUndoRequest,
} from '../../../shared/inventory-stocktake.interface';
import { InventoryStocktakeService } from './inventory-stocktake.service';
import { InventoryStocktakeGenerationService } from './inventory-stocktake-generation.service';
import { InventoryStocktakeResultsSync } from './inventory-stocktake-results.sync';
import { InventoryStocktakeBulkService } from './inventory-stocktake-bulk.service';
import { STOCKTAKE_PHOTO_MAX_BYTES } from '../../../shared/inventory-stocktake.interface';
import { InventoryStocktakePhotoService, type StocktakePhotoTarget, type StocktakePhotoUpload } from './inventory-stocktake-photo.service';
type StocktakeRequest = Request & {
  accessPrincipal?: AccessPrincipal;
  accessPrincipalFingerprint?: string;
};
function identity(req: StocktakeRequest) {
  if (!req.accessPrincipal || !req.accessPrincipalFingerprint)
    throw new ForbiddenException('请重新登录');
  return {
    principal: req.accessPrincipal,
    actor: req.accessPrincipalFingerprint,
  };
}

// Kept as a source reference for the stocktake move to Lighthouse.
export class InventoryStocktakeController {
  constructor(
    private readonly service: InventoryStocktakeService,
    private readonly generation: InventoryStocktakeGenerationService,
    @Optional() private readonly sync?: InventoryStocktakeResultsSync,
    private readonly bulk?: InventoryStocktakeBulkService,
    private readonly photos?: InventoryStocktakePhotoService,
  ) {}
  @ProfessionalScoped()
  @Post('photo')
  @UseInterceptors(FileInterceptor('file', { limits: { files: 1, fields: 6, parts: 8, fieldSize: 512, fileSize: STOCKTAKE_PHOTO_MAX_BYTES } }))
  uploadPhoto(@Req() req: StocktakeRequest, @Body() body: StocktakePhotoUpload, @UploadedFile() file: Express.Multer.File) {
    const { principal, actor } = identity(req);
    return this.photos!.upload(body, file, principal, actor);
  }

  @ProfessionalScoped()
  @Get('photo')
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  async readPhoto(@Req() req: StocktakeRequest, @Query() target: StocktakePhotoTarget,
    @Query('id') id: string, @Query('variant') variant = 'original') {
    const bytes = await this.photos!.read(target, id, variant, identity(req).principal);
    return new StreamableFile(bytes, { type: 'image/jpeg', length: bytes.length });
  }

  @ProfessionalScoped()
  @Get('people') searchPeople(
    @Req() req: StocktakeRequest,
    @Query('query') query = '',
    @Query('limit') limit = '30',
  ) {
    return this.service.searchPeople(query, Number(limit), identity(req).principal);
  }
  @ProfessionalScoped()
  @Get('overview') overview(
    @Req() req: StocktakeRequest,
    @Query('month') month: string,
  ) {
    const principal = identity(req).principal;
    return {
      ...this.service.overview(month, principal),
      generation: this.generation.status(month, principal),
    };
  }
  @ProfessionalScoped()
  @Post('generate') @HttpCode(202) generate(
    @Req() req: StocktakeRequest,
    @Body() body: StocktakeGenerationRequest,
  ) {
    const { principal, actor } = identity(req);
    return this.generation.request(body, principal, actor);
  }
  @ProfessionalScoped()
  @Get('sheet') sheet(
    @Req() req: StocktakeRequest,
    @Query('month') month: string,
    @Query('building') building: WarehouseBuilding,
    @Query('scope') scope?: StocktakeScope,
  ) {
    return this.service.get(month, building, identity(req).principal, scope);
  }
  @ProfessionalScoped()
  @Get('export') exportSheet(
    @Req() req: StocktakeRequest,
    @Query('month') month: string,
    @Query('building') building: WarehouseBuilding,
    @Query('scope') scope?: StocktakeScope,
  ) {
    return this.service.get(month, building, identity(req).principal, scope);
  }
  @ProfessionalScoped()
  @Post('start') start(
    @Req() req: StocktakeRequest,
    @Body() body: StocktakeWriteRequest,
  ) {
    const { principal, actor } = identity(req);
    return this.service.start(body, principal, actor);
  }
  @ProfessionalScoped()
  @Post('draft') draft(
    @Req() req: StocktakeRequest,
    @Body() body: StocktakeLineRequest,
  ) {
    const { principal, actor } = identity(req);
    return this.service.writeLine(body, principal, actor, 'draft');
  }
  @ProfessionalScoped()
  @Post('confirm') confirm(
    @Req() req: StocktakeRequest,
    @Body() body: StocktakeLineRequest,
  ) {
    const { principal, actor } = identity(req);
    return this.service.writeLine(body, principal, actor, 'confirm');
  }
  @ProfessionalScoped()
  @Post('refresh-line') refresh(
    @Req() req: StocktakeRequest,
    @Body() body: StocktakeLineRequest,
  ) {
    const { principal, actor } = identity(req);
    return this.service.writeLine(body, principal, actor, 'refresh');
  }
  @ProfessionalScoped()
  @Post('complete') complete(
    @Req() req: StocktakeRequest,
    @Body() body: StocktakeCompleteRequest,
  ) {
    const { principal, actor } = identity(req);
    return this.service.complete(body, principal, actor);
  }
  @ProfessionalScoped()
  @Post('bulk-confirm') @HttpCode(202) bulkConfirm(
    @Req() req: StocktakeRequest,
    @Body() body: StocktakeBulkRequest,
  ) {
    const { principal, actor } = identity(req);
    if (!this.bulk) throw new Error('批量盘点服务不可用');
    return this.bulk.request(body, principal, actor);
  }
  @ProfessionalScoped()
  @Get('bulk-status') bulkStatus(
    @Req() req: StocktakeRequest,
    @Query('month') month: string,
    @Query('building') building: WarehouseBuilding,
    @Query('id') id: string,
  ) {
    if (!this.bulk) throw new Error('批量盘点服务不可用');
    return this.bulk.status(month, building, id, identity(req).principal);
  }
  @ProfessionalScoped()
  @Post('bulk-undo') bulkUndo(
    @Req() req: StocktakeRequest,
    @Body() body: StocktakeUndoRequest,
  ) {
    const { principal, actor } = identity(req);
    return this.service.undoReview(body, principal, actor);
  }
  @ProfessionalScoped()
  @Get('sync-status') syncStatus(
    @Req() req: StocktakeRequest,
    @Query('month') month: string,
    @Query('building') building: WarehouseBuilding,
    @Query('scope') scope: StocktakeScope = 'sample',
  ) {
    this.service.get(month, building, identity(req).principal, scope);
    if (!this.sync) throw new Error('盘点同步服务不可用');
    return this.sync.summary(month, building, scope, identity(req).principal);
  }
  @ProfessionalScoped()
  @Post('retry-sync') @HttpCode(202) retrySync(
    @Req() req: StocktakeRequest,
    @Body() body: StocktakeWriteRequest,
  ) {
    const { principal, actor } = identity(req);
    return this.service.retrySync(body, principal, actor, this.sync);
  }
}

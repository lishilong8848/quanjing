import {
  BadRequestException, Body, Controller, ForbiddenException, Get, Header, Optional, Param, Post, Query, Req, Res,
  StreamableFile, UploadedFiles, UseInterceptors,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import { diskStorage } from 'multer';
import { randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import { FILE_PUBLICATION_LIMITS } from '../../../shared/file-publication-limits';
import { AdminOnly } from '../../common/access/unified-access.decorators';
import { readAccessCookie } from '../../common/access/unified-access.guard';
import { UnifiedAccessService } from '../../common/access/unified-access.service';
import { canManagePublicationPresets, FilePublicationService, publicationFilename,
  type ManualPublicationInput, type PublicationHistoryQuery } from './file-publication.service';

type AccessRequest = Request & { accessPrincipal?: AccessPrincipal };
const uploadPrefix = 'vnet-file-publication-';

function decodeMultipartJson(value: unknown): unknown {
  if (typeof value !== 'string') throw new BadRequestException('发布资料参数无效');
  try {
    return JSON.parse(value);
  } catch {
    throw new BadRequestException('发布资料参数无效');
  }
}

@Controller('api/file-publication')
export class FilePublicationController {
  constructor(private readonly service: FilePublicationService, @Optional() private readonly access?: UnifiedAccessService) {}

  @Get('options')
  @Header('Cache-Control', 'private, no-store')
  getOptions(@Req() request: AccessRequest) {
    return this.service.getOptions(request.accessPrincipal, canManagePublicationPresets(this.presetAdministrator(request)));
  }

  @Get('recipient-people')
  @Header('Cache-Control', 'private, no-store')
  searchRecipientPeople(@Req() request: AccessRequest, @Query('q') query: unknown) {
    return this.service.searchRecipientPeople(request.accessPrincipal, query);
  }

  @AdminOnly()
  @Post('presets')
  @Header('Cache-Control', 'private, no-store')
  changePresets(@Req() request: AccessRequest, @Body() body: unknown) {
    const principal = this.presetAdministrator(request);
    if (!canManagePublicationPresets(principal)) throw new ForbiddenException('请使用平台管理员账号维护共享预存台账');
    let origin: string;
    try {
      origin = new URL(process.env.PUBLIC_BASE_URL?.trim() || `${request.protocol}://${request.get('host')}`).origin;
    } catch {
      throw new ForbiddenException('共享预存台账只能由本站页面提交');
    }
    if (request.headers.origin !== origin || request.headers['sec-fetch-site'] === 'cross-site') {
      throw new ForbiddenException('共享预存台账只能由本站页面提交');
    }
    return this.service.changePresets(principal, body);
  }

  private presetAdministrator(request: AccessRequest) {
    if (!this.access?.isAccessControlEnabled() || !canManagePublicationPresets(request.accessPrincipal)) return undefined;
    const cookie = readAccessCookie(request.headers.cookie, this.access);
    if (!cookie.value || cookie.diagnostic) return undefined;
    return this.access.readSession(cookie.value).principal;
  }

  @Post('parse')
  @Header('Cache-Control', 'private, no-store')
  parse(@Req() request: AccessRequest, @Body() body: { link?: unknown; files?: unknown }) {
    return this.service.parse(request.accessPrincipal, body);
  }

  @Post('manual/verify')
  @Header('Cache-Control', 'private, no-store')
  verifyManual(@Req() request: AccessRequest, @Body() body: ManualPublicationInput) {
    return this.service.verifyManualPublication(request.accessPrincipal, body);
  }

  @Post('manual/send')
  @Header('Cache-Control', 'private, no-store')
  sendManual(@Req() request: AccessRequest, @Body() body: ManualPublicationInput) {
    return this.service.submitManualPublication(request.accessPrincipal, body);
  }

  @Get('batches')
  @Header('Cache-Control', 'private, no-store')
  list(@Req() request: AccessRequest, @Query() query: PublicationHistoryQuery) {
    return this.service.list(request.accessPrincipal, query);
  }

  @Get('submissions/:requestId')
  @Header('Cache-Control', 'private, no-store')
  submission(@Req() request: AccessRequest, @Param('requestId') requestId: string) {
    return this.service.submission(request.accessPrincipal, requestId);
  }

  @Get('batches/:id')
  @Header('Cache-Control', 'private, no-store')
  detail(@Req() request: AccessRequest, @Param('id') batchId: string) {
    return this.service.detail(request.accessPrincipal, batchId);
  }

  @Post('batches/:id/delete')
  @Header('Cache-Control', 'private, no-store')
  deleteHistoryEntry(
    @Req() request: AccessRequest,
    @Param('id') batchId: string,
    @Body() body: { documentId?: unknown },
  ) {
    return this.service.deleteHistoryEntry(request.accessPrincipal, batchId, body?.documentId);
  }

  @Post('batches')
  @UseInterceptors(FilesInterceptor('files', FILE_PUBLICATION_LIMITS.maxFiles, {
    storage: diskStorage({
      destination: tmpdir(),
      filename: (_request, _file, callback) => callback(null, uploadPrefix + randomUUID()),
    }),
    limits: {
      // Busboy emits its limit event at the boundary. Validation enforces the inclusive cap.
      fileSize: FILE_PUBLICATION_LIMITS.maxFileBytes + 1,
      files: FILE_PUBLICATION_LIMITS.maxFiles,
      fields: 8,
      parts: FILE_PUBLICATION_LIMITS.maxFiles + 9,
      fieldSize: 128 * 1024,
      fieldNameSize: 32,
    },
  }))
  async submit(
    @Req() request: AccessRequest,
    @Body() body: {
      requestId?: unknown; link?: unknown; groupIds?: unknown; metadata?: unknown;
      recipientInputs?: unknown; schemaVersion?: unknown; mode?: unknown; notice?: unknown; documents?: unknown;
    },
    @UploadedFiles() uploads: Express.Multer.File[] = [],
  ) {
    try {
      const files = uploads.map(file => ({
        id: randomUUID(),
        name: publicationFilename(file.originalname, true),
        path: file.path,
        size: file.size,
      }));
      return await this.service.submit(request.accessPrincipal, {
        requestId: body?.requestId,
        link: body?.link,
        groupIds: decodeMultipartJson(body?.groupIds),
        metadata: body?.documents === undefined ? decodeMultipartJson(body?.metadata) : undefined,
        documents: body?.documents === undefined ? undefined : decodeMultipartJson(body.documents),
        recipientInputs: body?.recipientInputs === undefined ? undefined : decodeMultipartJson(body.recipientInputs),
        schemaVersion: body?.schemaVersion,
        mode: body?.mode,
        notice: body?.notice === undefined ? undefined : decodeMultipartJson(body.notice),
      }, files);
    } finally {
      await Promise.allSettled(uploads.map(file => {
        const absolute = resolve(file.path);
        if (dirname(absolute) === resolve(tmpdir()) && basename(absolute).startsWith(uploadPrefix)) {
          return unlink(absolute);
        }
      }));
    }
  }

  @Post('batches/:id/review')
  @Header('Cache-Control', 'private, no-store')
  review(
    @Req() request: AccessRequest,
    @Param('id') batchId: string,
    @Body() body: { decision?: unknown; reason?: unknown },
  ) {
    return this.service.review(request.accessPrincipal, batchId, body);
  }

  @Post('batches/:id/deliveries/retry')
  @Header('Cache-Control', 'private, no-store')
  retryDeliveries(
    @Req() request: AccessRequest,
    @Param('id') batchId: string,
    @Body() body: { requestId?: unknown; recipientIds?: unknown },
  ) {
    return this.service.retryDeliveries(request.accessPrincipal, batchId, body);
  }

  @Get('batches/:id/files/:fileId')
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  async download(
    @Req() request: AccessRequest,
    @Param('id') batchId: string,
    @Param('fileId') fileId: string,
    @Res({ passthrough: true }) response: Response,
  ) {
    const file = await this.service.download(request.accessPrincipal, batchId, fileId);
    response.attachment(file.name);
    response.setHeader('Content-Type', 'application/octet-stream');
    return new StreamableFile(file.stream, { length: file.size });
  }
}

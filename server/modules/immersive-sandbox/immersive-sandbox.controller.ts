import {
  type ArgumentsHost, Body, Catch, Controller, Delete, type ExceptionFilter, ForbiddenException, Get, Header, HttpCode,
  type HttpException, NotFoundException, Param, Post, Query, Req, Res, StreamableFile, UnauthorizedException,
  UploadedFile, UseFilters, UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import type { Request, Response } from 'express';
import { diskStorage } from 'multer';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import {
  E_TRAINING_SCENE_ID, IMMERSIVE_SCENE_CSP, IMMERSIVE_SCENE_MAX_BYTES, IMMERSIVE_UPS_PLAYBACK_TYPE, type ImmersiveSandboxCatalog,
} from '../../../shared/immersive-sandbox';
import { canManageImmersiveSandbox, isImmersiveSandboxWriteOrigin } from '../../common/access/immersive-sandbox-access';
import { AdminOnly } from '../../common/access/unified-access.decorators';
import { activeTrainingVersion, trainingDocument } from './training-document';
import { ImmersiveSandboxService } from './immersive-sandbox.service';

type SceneRequest = Request & {
  accessPrincipal?: AccessPrincipal;
  accessPrincipalFingerprint?: string;
};
const uploadPrefix = 'vnet-simulation-upload-';
const privateRevalidated = 'private, no-cache, must-revalidate';
const privateCacheOptIn = 'X-Immersive-Private-Cache';
const privateCacheKey = 'X-Immersive-Cache-Key';
// This derived key survives browser reloads, but is deliberately lost when the server process restarts.
const playbackKeySecret = randomBytes(32);

function writeDocumentFailure(response: Response, statusCode: number, error: string | object) {
  if (response.destroyed) return;
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.setHeader('Cache-Control', 'private, no-store');
  for (const header of ['ETag', 'Content-Disposition', 'Content-Length', 'Content-Encoding', 'X-Immersive-Scene-Label', privateCacheKey]) {
    response.removeHeader(header);
  }
  // Nest/Express may give JSON errors their own ETag, which must not become a playback validator.
  response.status(statusCode).type('application/json').end(JSON.stringify(
    typeof error === 'string' ? { statusCode, message: error } : error,
  ));
}

@Catch(ForbiddenException, UnauthorizedException, NotFoundException)
class SceneDocumentMissFilter implements ExceptionFilter {
  catch(exception: HttpException, host: ArgumentsHost) {
    writeDocumentFailure(host.switchToHttp().getResponse<Response>(), exception.getStatus(), exception.getResponse());
  }
}

@Controller('api/immersive-sandbox/scenes')
export class ImmersiveSandboxController {
  constructor(private readonly service: ImmersiveSandboxService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async list(@Req() request: SceneRequest, @Query('builtInOnly') builtInOnly?: string): Promise<ImmersiveSandboxCatalog> {
    const principal = this.principal(request);
    const [scenes, builtInRemoved, training] = await Promise.all([
      builtInOnly === '1' ? [] : this.service.list(), this.service.builtInRemoved(),
      builtInOnly === '1' ? undefined : activeTrainingVersion(this.service.trainingRoot()),
    ]);
    return { scenes, canUpload: canManageImmersiveSandbox(principal), ...(builtInRemoved && { builtInRemoved }),
      ...(training && { trainingAvailable: true }) };
  }

  @AdminOnly()
  @Post()
  @Header('Cache-Control', 'private, no-store')
  @UseInterceptors(FileInterceptor('file', {
    storage: diskStorage({
      destination: tmpdir(),
      filename: (_request, _file, callback) => callback(null, uploadPrefix + randomUUID()),
    }),
    limits: {
      // Busboy emits its limit at equality; the service enforces the inclusive user limit.
      fileSize: IMMERSIVE_SCENE_MAX_BYTES + 1, files: 1, fields: 3, parts: 5,
      fieldSize: 2048, fieldNameSize: 32,
    },
  }))
  async upload(
    @Req() request: SceneRequest,
    @Body() body: { title?: unknown; category?: unknown; description?: unknown } | undefined,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    try {
      if (!canManageImmersiveSandbox(this.principal(request)) || !isImmersiveSandboxWriteOrigin(request)) {
        throw new ForbiddenException('请使用平台管理员账号从全景页面添加仿真场景');
      }
      return { scene: await this.service.create(body, file) };
    } finally {
      if (file?.path && dirname(resolve(file.path)) === resolve(tmpdir()) && basename(file.path).startsWith(uploadPrefix)) {
        await unlink(file.path).catch(() => undefined);
      }
    }
  }

  @AdminOnly()
  @Delete(':id')
  @HttpCode(204)
  @Header('Cache-Control', 'private, no-store')
  async remove(@Req() request: SceneRequest, @Param('id') id: string): Promise<void> {
    if (!canManageImmersiveSandbox(this.principal(request)) || !isImmersiveSandboxWriteOrigin(request)) {
      throw new ForbiddenException('请使用平台管理员账号从全景页面删除仿真场景');
    }
    await this.service.remove(id);
  }

  @Get(':id/document')
  @UseFilters(SceneDocumentMissFilter)
  @Header('Cache-Control', 'private, no-store')
  @Header('Content-Security-Policy', IMMERSIVE_SCENE_CSP)
  @Header('Content-Disposition', 'attachment; filename="simulation.htm"')
  @Header('Cross-Origin-Resource-Policy', 'same-origin')
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('Referrer-Policy', 'no-referrer')
  async document(@Req() request: SceneRequest, @Param('id') id: string, @Res({ passthrough: true }) response: Response) {
    this.principal(request);
    if (id === E_TRAINING_SCENE_ID) return trainingDocument(this.service.trainingRoot(), request, response);
    const acceptsBrotli = !!request.get('Accept-Encoding') && !!request.acceptsEncodings('br');
    const acceptsPrepared = acceptsBrotli &&
      request.get('Accept')?.split(',').some(type => type.trim().toLowerCase() === IMMERSIVE_UPS_PLAYBACK_TYPE);
    const { etag, scene, stream, packed, encodedBytes } =
      await this.service.document(id, request.headers['if-none-match'], !!acceptsPrepared, acceptsBrotli);
    response.vary('Cookie');
    response.vary('Authorization');
    response.vary('Accept');
    response.vary('Accept-Encoding');
    response.vary(privateCacheOptIn);
    response.setHeader('ETag', etag);
    const wantsKey = request.get(privateCacheOptIn) === 'aes-gcm-v1';
    const site = request.get('Sec-Fetch-Site');
    const canIssueKey = wantsKey && site !== 'cross-site' && site !== 'same-site' && site !== 'none' &&
      (!request.get('Origin') || isImmersiveSandboxWriteOrigin(request));
    if (canIssueKey) {
      const key = createHmac('sha256', playbackKeySecret).update('vnet-immersive-private-cache-aes-gcm-v1\0')
        .update(JSON.stringify([request.accessPrincipalFingerprint, scene.id, etag])).digest('base64url');
      response.setHeader(privateCacheKey, key);
    }
    const noBody = !stream && !packed;
    if (!noBody || canIssueKey) {
      const label = encodeURIComponent(JSON.stringify({ title: scene.title, category: scene.category }));
      if (label.length <= 2800) response.setHeader('X-Immersive-Scene-Label', label);
    }
    if (wantsKey || noBody || packed || encodedBytes) {
      response.setHeader('Cache-Control', wantsKey ? 'private, no-store' : privateRevalidated);
    }
    if (noBody) {
      response.status(304);
      return;
    }
    if (packed || encodedBytes) response.setHeader('Content-Encoding', 'br');
    const file = packed
      ? new StreamableFile(packed, { type: IMMERSIVE_UPS_PLAYBACK_TYPE, length: packed.length })
      : new StreamableFile(stream!, { type: 'text/html; charset=utf-8', length: encodedBytes });
    // Choosing a scene cancels other prefetches. A disconnected client can no
    // longer receive a response. Keep logging storage and encoding failures.
    const logFailure = file.errorLogger;
    file.setErrorLogger(error => {
      if (response.destroyed && !response.writableFinished &&
          (error as NodeJS.ErrnoException).code === 'ERR_STREAM_PREMATURE_CLOSE') return;
      logFailure(error);
    });
    return file.setErrorHandler(() => writeDocumentFailure(response, 503, '仿真文件暂时无法读取，请重试'));
  }

  private principal(request: SceneRequest) {
    const { accessPrincipal, accessPrincipalFingerprint } = request;
    if (!accessPrincipal || !accessPrincipalFingerprint) throw new ForbiddenException('请登录后访问实境沙盘');
    return accessPrincipal;
  }
}

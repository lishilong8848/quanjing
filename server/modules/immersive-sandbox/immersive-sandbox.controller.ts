import {
  Body, Controller, Delete, ForbiddenException, Get, Header, HttpCode, Param, Post, Req, StreamableFile,
  UploadedFile, UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import type { Request } from 'express';
import { diskStorage } from 'multer';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import {
  IMMERSIVE_SCENE_CSP, IMMERSIVE_SCENE_MAX_BYTES, type ImmersiveSandboxCatalog,
} from '../../../shared/immersive-sandbox';
import { canManageImmersiveSandbox, isImmersiveSandboxWriteOrigin } from '../../common/access/immersive-sandbox-access';
import { AdminOnly } from '../../common/access/unified-access.decorators';
import { ImmersiveSandboxService } from './immersive-sandbox.service';

type SceneRequest = Request & {
  accessPrincipal?: AccessPrincipal;
  accessPrincipalFingerprint?: string;
};
const uploadPrefix = 'vnet-simulation-upload-';

@Controller('api/immersive-sandbox/scenes')
export class ImmersiveSandboxController {
  constructor(private readonly service: ImmersiveSandboxService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async list(@Req() request: SceneRequest): Promise<ImmersiveSandboxCatalog> {
    const principal = this.principal(request);
    const [scenes, builtInRemoved] = await Promise.all([this.service.list(), this.service.builtInRemoved()]);
    return { scenes, canUpload: canManageImmersiveSandbox(principal), ...(builtInRemoved && { builtInRemoved }) };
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
  @Header('Cache-Control', 'private, no-store')
  @Header('Content-Security-Policy', IMMERSIVE_SCENE_CSP)
  @Header('Content-Disposition', 'attachment; filename="simulation.htm"')
  @Header('Cross-Origin-Resource-Policy', 'same-origin')
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('Referrer-Policy', 'no-referrer')
  async document(@Req() request: SceneRequest, @Param('id') id: string) {
    this.principal(request);
    return new StreamableFile(await this.service.document(id), { type: 'text/html; charset=utf-8' });
  }

  private principal(request: SceneRequest) {
    const { accessPrincipal, accessPrincipalFingerprint } = request;
    if (!accessPrincipal || !accessPrincipalFingerprint) throw new ForbiddenException('请登录后访问实境沙盘');
    return accessPrincipal;
  }
}

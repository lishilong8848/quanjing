import { NotFoundException, StreamableFile } from '@nestjs/common';
import { createReadStream } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Request, Response } from 'express';
import { trainingBase } from './training-gateway';

const revision = /^[0-9a-f]{64}$/;

export async function activeTrainingVersion(root: string): Promise<string | undefined> {
  try {
    const marker = join(root, 'current');
    const stat = await lstat(marker);
    if (!stat.isFile() || stat.size !== 64) return;
    const version = await readFile(marker, 'ascii');
    if (!revision.test(version) || !(await lstat(join(root, version))).isDirectory()) return;
    if ((await lstat(join(root, version, 'index.htm.gz'))).isFile()) return version;
  } catch {
    // A site without an imported E-floor HTML keeps its existing scene list.
    return;
  }
}

// Only the trusted offline training import can use these keys. No filesystem paths or URLs from frames.
export async function trainingDocument(root: string, request: Request, response: Response) {
  const { key, version } = request.query;
  const active = await activeTrainingVersion(root);
  if (!active) throw new NotFoundException('训练网页暂不可用');
  const entry = key === undefined;
  let file = 'index.htm.gz';
  if (!entry) {
    if (typeof key !== 'string' || !/^(?:(?:E|FAST|LOD)-[0-9]{3}|E-base|UPS同屏|冷机操作)$/.test(key))
      throw new NotFoundException('训练资源不存在');
    if (version !== active) throw new NotFoundException('训练网页已更新，请重新进入场景');
    file = (key === 'UPS同屏' ? 'ups' : key === '冷机操作' ? 'chiller' : key) + '.gz';
  }
  const path = join(root, active, file);
  const stat = await lstat(path).catch(() => undefined);
  if (!stat?.isFile() || !stat.size) throw new NotFoundException('训练资源暂不可用');
  response.setHeader('X-Training-Version', active);
  if (entry) {
    const base = trainingBase(request);
    if (base) response.setHeader('X-Training-Access', base.href + '/access');
    response.setHeader('Content-Encoding', 'gzip');
  }
  // The entry is downloaded as an attachment by the authorized parent, never run in the platform origin.
  return new StreamableFile(createReadStream(path), {
    type: entry ? 'text/html; charset=utf-8' : 'application/gzip', length: stat.size,
    disposition: 'attachment; filename="' + file + '"',
  });
}

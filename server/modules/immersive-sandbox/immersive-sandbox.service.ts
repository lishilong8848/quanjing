import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import {
  IMMERSIVE_SCENE_DOCUMENT_PREFIX, IMMERSIVE_SCENE_MAX_BYTES, IMMERSIVE_SCENE_MAX_MB, UPS_BYPASS_SCENE_ID, type ImmersiveSandboxScene,
} from '../../../shared/immersive-sandbox';

const SCENE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const SCENE_COUNT_LIMIT = 100;
const SCENE_STORAGE_LIMIT = 512 * 1024 * 1024;
const SCENE_META_LIMIT = 4096;
const REMOVED_PREFIX = 'removed-';
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const DOCUMENT_PREFIX = Buffer.from(IMMERSIVE_SCENE_DOCUMENT_PREFIX, 'utf8');

type UploadFields = { title?: unknown; category?: unknown; description?: unknown };
type SceneUpload = { originalname: string; path: string; size: number };
type StoredScene = { scene: ImmersiveSandboxScene; documentPath: string; bytes: number };

function missingFile(error: unknown) {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

function cleanField(value: unknown, limit: number, label: string, required = false) {
  const text = value === undefined ? '' : typeof value === 'string' ? value.trim() : undefined;
  if (text === undefined || (required && !text) || text.length > limit || /[\u0000-\u001f\u007f-\u009f]/u.test(text)) {
    throw new BadRequestException(`${label}${required ? '必填，且' : ''}不得超过 ${limit} 字，请使用单行文字`);
  }
  return text;
}

function hasLinkedEntryAssets(html: string) {
  const tag = /<!--|<(\/?)([a-z][a-z\d:-]*)(?=[\s/>])/giu;
  const rawTextTags = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes']);
  for (let match = tag.exec(html); match; match = tag.exec(html)) {
    if (match[0] === '<!--') {
      const end = html.indexOf('-->', tag.lastIndex);
      if (end === -1) break;
      tag.lastIndex = end + 3;
      continue;
    }
    const name = match[2].toLowerCase();
    const start = tag.lastIndex;
    let end = start;
    let quote = '';
    for (; end < html.length; end += 1) {
      const char = html[end];
      if (quote) {
        if (char === quote) quote = '';
      } else if (char === '"' || char === "'") {
        quote = char;
      } else if (char === '>') {
        break;
      }
    }
    tag.lastIndex = end + 1;
    if (match[1] || end === html.length) continue;

    if (name === 'script' || name === 'link') {
      const attributes = new Map<string, string>();
      const tokens = html.slice(start, end).matchAll(/([^\s="'<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu);
      for (const token of tokens) {
        const key = token[1].toLowerCase();
        if (!attributes.has(key)) attributes.set(key, token[2] ?? token[3] ?? token[4] ?? '');
      }
      const asset = name === 'script' ? attributes.get('src') :
        /(?:^|\s)(?:stylesheet|modulepreload)(?:\s|$)/iu.test(attributes.get('rel') || '') ? attributes.get('href') : undefined;
      if (asset !== undefined && !/^\s*(?:data|blob):/iu.test(asset)) return true;
    }
    // HTML parses these bodies as raw text rather than markup.
    if (rawTextTags.has(name)) {
      const closeTag = new RegExp('</' + name + '(?=[\\s/>])', 'gi');
      closeTag.lastIndex = tag.lastIndex;
      const closing = closeTag.exec(html);
      if (!closing) break;
      tag.lastIndex = closing.index;
    }
  }
  return false;
}

function validateDocument(bytes: Buffer) {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new BadRequestException('网页文件必须使用 UTF-8 编码');
  }
  const start = text.slice(0, 16_384).replace(/<!--[^]*?(?:-->|$)/gu, '').trimStart();
  if (text.includes('\0') || !/^(?:<!doctype\s+html\b|<(?:html|head|body)(?=[\s>]))/iu.test(start)) {
    throw new BadRequestException('请上传完整的 HTML 网页文件，而不是压缩包或其他类型文件');
  }
  if (hasLinkedEntryAssets(text)) {
    throw new BadRequestException('网页仍引用独立的 JS 或 CSS 文件，请先打包成单文件离线 HTML 再上传');
  }
}

@Injectable()
export class ImmersiveSandboxService {
  private pending = Promise.resolve();
  private readonly logger = new Logger(ImmersiveSandboxService.name);

  async list(): Promise<ImmersiveSandboxScene[]> {
    return (await this.records()).map(({ scene }) => scene);
  }

  builtInRemoved(): Promise<boolean> {
    return this.isRemoved(this.root(), UPS_BYPASS_SCENE_ID);
  }

  create(fields: UploadFields | undefined, file?: SceneUpload): Promise<ImmersiveSandboxScene> {
    const title = cleanField(fields?.title, 100, '场景名称', true);
    const category = cleanField(fields?.category, 40, '类别') || '网页仿真';
    const description = cleanField(fields?.description, 240, '场景说明');
    if (!file || !/\.html?$/iu.test(file.originalname) || !Number.isSafeInteger(file.size) ||
        file.size < 1 || file.size > IMMERSIVE_SCENE_MAX_BYTES) {
      throw new BadRequestException(`请上传一个不超过 ${IMMERSIVE_SCENE_MAX_MB} MB 的 .html 或 .htm 网页文件`);
    }

    return this.write(async () => {
      const existing = await this.records(true);
      if (existing.length >= SCENE_COUNT_LIMIT ||
          existing.reduce((size, row) => size + row.bytes, 0) + file.size > SCENE_STORAGE_LIMIT) {
        throw new ConflictException('仿真场景存储已达到上限，暂不能添加新场景');
      }
      const bytes = await readFile(file.path);
      if (bytes.length !== file.size) throw new BadRequestException('上传的网页文件不完整，请重新选择');
      validateDocument(bytes);

      const scene: ImmersiveSandboxScene = { id: randomUUID(), title, category, description };
      const root = this.root();
      await mkdir(root, { recursive: true });
      const stage = await mkdtemp(join(root, 'pending-'));
      try {
        await writeFile(join(stage, 'document.htm'), bytes, { flag: 'wx' });
        await writeFile(join(stage, 'scene.json'), JSON.stringify(scene), { flag: 'wx' });
        await rename(stage, join(root, scene.id));
      } catch (error) {
        await Promise.allSettled([
          unlink(join(stage, 'document.htm')),
          unlink(join(stage, 'scene.json')),
        ]);
        await rmdir(stage).catch(() => undefined);
        throw error;
      }
      return scene;
    });
  }

  remove(id: string): Promise<void> {
    if (id !== UPS_BYPASS_SCENE_ID && !SCENE_ID.test(id)) throw new NotFoundException('未找到该仿真场景');
    return this.write(async () => {
      const root = this.root();
      if (!await this.isRemoved(root, id)) {
        if (id !== UPS_BYPASS_SCENE_ID && !await this.record(root, id)) throw new NotFoundException('未找到该仿真场景');
        await mkdir(root, { recursive: true });
        try {
          // Publish the tombstone before touching the original. New readers and restarts hide it immediately.
          await writeFile(join(root, REMOVED_PREFIX + id), '', { flag: 'wx' });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !await this.isRemoved(root, id)) throw error;
        }
      }
      if (id !== UPS_BYPASS_SCENE_ID) await this.reclaim(root, id);
    });
  }

  async document(id: string): Promise<Readable> {
    const root = this.root();
    const record = SCENE_ID.test(id) && !await this.isRemoved(root, id) ? await this.record(root, id) : undefined;
    if (!record) throw new NotFoundException('未找到该仿真场景');

    const file = await open(record.documentPath, 'r').catch((error: unknown) => {
      if (missingFile(error)) throw new NotFoundException('未找到该仿真场景');
      throw error;
    });
    const header = Buffer.alloc(BOM.length);
    try {
      const stat = await file.stat();
      if (await this.isRemoved(root, id)) throw new NotFoundException('未找到该仿真场景');
      if (!stat.isFile() || stat.size !== record.bytes) throw new NotFoundException('仿真场景文件不完整');
      await file.read(header, 0, header.length, 0);
    } catch (error) {
      await file.close();
      throw error;
    }

    // The authenticated download is also rendered via srcDoc, where HTTP CSP
    // does not carry over. Emit the trusted meta before any user-supplied markup.
    const input = file.createReadStream({ start: header.equals(BOM) ? BOM.length : 0 });
    const output = Readable.from((async function* () {
      yield DOCUMENT_PREFIX;
      yield* input;
    })(), { objectMode: false });
    output.once('close', () => input.destroy());
    return output;
  }

  private root() {
    return resolve('.runtime', 'immersive-sandbox');
  }

  private write<T>(work: () => Promise<T>): Promise<T> {
    const task = this.pending.then(work);
    this.pending = task.then(() => undefined, () => undefined);
    return task;
  }

  private async isRemoved(root: string, id: string) {
    try {
      return (await lstat(join(root, REMOVED_PREFIX + id))).isFile();
    } catch (error) {
      if (missingFile(error)) return false;
      throw error;
    }
  }

  private async reclaim(root: string, id: string) {
    const dir = join(root, id);
    try {
      if (!(await lstat(dir)).isDirectory()) return;
      for (const file of ['document.htm', 'scene.json']) {
        await unlink(join(dir, file)).catch((error: unknown) => { if (!missingFile(error)) throw error; });
      }
      await rmdir(dir);
    } catch (error) {
      // For example, a Windows file handle may still be streaming the former scene.
      // A subsequent upload/delete will retry; any remaining document still counts toward the upload limit.
      if (!missingFile(error)) this.logger.warn(`仿真文件待清理：${id}（${(error as NodeJS.ErrnoException).code || '未知错误'}）`);
    }
  }

  private async records(forQuota = false): Promise<StoredScene[]> {
    const root = this.root();
    try {
      const dirs = await readdir(root, { withFileTypes: true });
      const removed = new Set(dirs.filter(dir => dir.isFile() && dir.name.startsWith(REMOVED_PREFIX))
        .map(dir => dir.name.slice(REMOVED_PREFIX.length)));
      const ids = dirs.filter(dir => dir.isDirectory() && SCENE_ID.test(dir.name)).map(dir => dir.name);
      if (forQuota) await Promise.all(ids.filter(id => removed.has(id)).map(id => this.reclaim(root, id)));
      const rows = await Promise.all(ids.filter(id => forQuota || !removed.has(id)).map(id => this.record(root, id)));
      return rows.filter((row): row is StoredScene => Boolean(row))
        .sort((left, right) => left.scene.title.localeCompare(right.scene.title, 'zh-CN') ||
          left.scene.id.localeCompare(right.scene.id));
    } catch (error) {
      if (missingFile(error)) return [];
      throw error;
    }
  }

  private async record(root: string, id: string): Promise<StoredScene | undefined> {
    const dir = join(root, id);
    const metaPath = join(dir, 'scene.json');
    const documentPath = join(dir, 'document.htm');
    try {
      if (!(await lstat(dir)).isDirectory()) return;
      const [meta, file] = await Promise.all([lstat(metaPath), lstat(documentPath)]);
      if (!meta.isFile() || meta.size > SCENE_META_LIMIT || !file.isFile() || file.size < 1 ||
          file.size > IMMERSIVE_SCENE_MAX_BYTES) return;
      const value = JSON.parse(await readFile(metaPath, 'utf8')) as Partial<ImmersiveSandboxScene> | null;
      if (!value || value.id !== id || typeof value.title !== 'string' || !value.title ||
          typeof value.category !== 'string' || typeof value.description !== 'string') return;
      const { title, category, description } = value;
      return { scene: { id, title, category, description }, documentPath, bytes: file.size };
    } catch (error) {
      if (missingFile(error) || error instanceof SyntaxError) return;
      throw error;
    }
  }
}

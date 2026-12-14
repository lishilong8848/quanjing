import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, PayloadTooLargeException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, createReadStream, createWriteStream, fstatSync, lstatSync, openSync, type Stats } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { constants as zlibConstants, createBrotliCompress, createGunzip } from 'node:zlib';
import {
  IMMERSIVE_SCENE_DOCUMENT_PREFIX, IMMERSIVE_SCENE_MAX_BYTES, IMMERSIVE_SCENE_MAX_MB, UPS_BYPASS_SCENE_ID, type ImmersiveSandboxScene,
} from '../../../shared/immersive-sandbox';

const SCENE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const SCENE_COUNT_LIMIT = 100;
const SCENE_STORAGE_LIMIT = 512 * 1024 * 1024;
const SCENE_META_LIMIT = 4096;
const REMOVED_PREFIX = 'removed-';
const PLAYBACK_FILE = 'playback.br';
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const DOCUMENT_PREFIX = Buffer.from(IMMERSIVE_SCENE_DOCUMENT_PREFIX, 'utf8');
const DOCUMENT_PREFIX_HASH = createHash('sha256').update(DOCUMENT_PREFIX).digest('hex').slice(0, 16);
const PREPARED_UPS = {
  sourceBytes: 22_941_722,
  sourceSha256: 'e4d65645660f518a9b5da3f649938825f34bc7602df8ad4762c0d5cee13aec3b',
  encodedBytes: 1_949_829,
  encodedSha256: 'a9b286c6f4ca8937d5fa2c2ad90cb9322215e4ab08b946886756e97018d23629',
};

type UploadFields = { title?: unknown; category?: unknown; description?: unknown };
type SceneUpload = { originalname: string; path: string; size: number; mimetype?: string };
type PreparedScene = { prefix: string; source: string; encoded: string };
type StoredScene = {
  scene: ImmersiveSandboxScene; documentPath: string; bytes: number; storageBytes: number; prepared?: PreparedScene;
};

function missingFile(error: unknown) {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

function fileFingerprint(stat: Stats) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}

function matchesDocumentValidator(value: string | undefined, etag: string) {
  if (!value) return false;
  if (value.trim() === '*') return true;
  const opaque = etag.slice(2);
  for (const match of value.matchAll(/(?:^|,)\s*(?:W\/)?("[!#-~\u0080-\u00ff]*")\s*(?=,|$)/gu)) {
    if (match[1] === opaque) return true;
  }
  return false;
}

function storageLimitError() {
  return new ConflictException('仿真场景存储已达到上限，暂不能添加新场景');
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

async function unpackDocument(source: string, destination: string) {
  let bytes = 0;
  const limit = new Transform({ transform(chunk: Buffer, _encoding, callback) {
    bytes += chunk.length;
    if (bytes > IMMERSIVE_SCENE_MAX_BYTES) callback(new PayloadTooLargeException('解压后的网页超过上传大小上限'));
    else callback(null, chunk);
  } });
  try {
    await pipeline(createReadStream(source), createGunzip(), limit, createWriteStream(destination, { flags: 'wx' }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code?.startsWith('Z_')) {
      throw new BadRequestException('压缩传输的网页不完整，请重新选择文件');
    }
    throw error;
  }
  return bytes;
}

async function preparePlayback(original: Buffer, documentPath: string, destination: string, remaining: number) {
  if (remaining < 1) throw storageLimitError();
  let encoded = 0;
  const limit = new Transform({ transform(chunk: Buffer, _encoding, callback) {
    encoded += chunk.length;
    if (encoded > remaining) callback(storageLimitError());
    else callback(null, chunk);
  } });
  const input = Readable.from([DOCUMENT_PREFIX, original.subarray(original.subarray(0, BOM.length).equals(BOM) ? BOM.length : 0)], { objectMode: false });
  const compression = createBrotliCompress({ params: {
    [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
    [zlibConstants.BROTLI_PARAM_QUALITY]: 5,
  } });
  await pipeline(input, compression, limit, createWriteStream(destination, { flags: 'wx' }));
  const [sourceStat, preparedStat] = await Promise.all([lstat(documentPath), lstat(destination)]);
  return { prefix: DOCUMENT_PREFIX_HASH, source: fileFingerprint(sourceStat), encoded: fileFingerprint(preparedStat),
    bytes: preparedStat.size };
}

@Injectable()
export class ImmersiveSandboxService {
  private checkedPreparedSource?: { key: string; matched: boolean };
  private readonly validators = new Map<string, { meta: string; etag: string; scene: ImmersiveSandboxScene }>();
  private pending = Promise.resolve();
  private readonly logger = new Logger(ImmersiveSandboxService.name);

  async list(): Promise<ImmersiveSandboxScene[]> {
    return (await this.records()).map(({ scene }) => scene);
  }

  trainingRoot(): string {
    // Managed HTML imports are separate from the user upload store and its quota.
    return resolve(this.root(), '..', 'immersive-e-training');
  }

  builtInRemoved(): Promise<boolean> {
    return this.isRemoved(this.root(), UPS_BYPASS_SCENE_ID);
  }

  create(fields: UploadFields | undefined, file?: SceneUpload): Promise<ImmersiveSandboxScene> {
    const title = cleanField(fields?.title, 100, '场景名称', true);
    const category = cleanField(fields?.category, 40, '类别') || '网页仿真';
    const description = cleanField(fields?.description, 240, '场景说明');
    const compressed = file?.mimetype === 'application/gzip' && /\.html?\.gz$/iu.test(file.originalname);
    if (!file || (!compressed && !/\.html?$/iu.test(file.originalname)) || !Number.isSafeInteger(file.size) ||
        file.size < 1 || file.size > IMMERSIVE_SCENE_MAX_BYTES) {
      throw new BadRequestException(`请上传一个不超过 ${IMMERSIVE_SCENE_MAX_MB} MB 的 .html 或 .htm 网页文件`);
    }

    return this.write(async () => {
      const existing = await this.records(true);
      const remaining = SCENE_STORAGE_LIMIT - existing.reduce((size, row) => size + row.storageBytes, 0);
      if (existing.length >= SCENE_COUNT_LIMIT || (!compressed && file.size > remaining) || remaining < 1) {
        throw storageLimitError();
      }

      const scene: ImmersiveSandboxScene = { id: randomUUID(), title, category, description };
      const root = this.root();
      await mkdir(root, { recursive: true });
      const stage = await mkdtemp(join(root, 'pending-'));
      const destination = join(stage, 'document.htm');
      const playback = join(stage, PLAYBACK_FILE);
      try {
        const size = compressed ? await unpackDocument(file.path, destination) : file.size;
        if (size > remaining) throw storageLimitError();
        const bytes = await readFile(compressed ? destination : file.path);
        if (!bytes.length || bytes.length !== size) throw new BadRequestException('上传的网页文件不完整，请重新选择');
        validateDocument(bytes);
        if (!compressed) {
          try { await rename(file.path, destination); }
          catch (error) {
            // The system upload folder may be on a different disk from the scene store.
            if ((error as NodeJS.ErrnoException)?.code !== 'EXDEV') throw error;
            await writeFile(destination, bytes, { flag: 'wx' });
          }
        }
        const prepared = await preparePlayback(bytes, destination, playback, remaining - size);
        scene.bytes = size;
        scene.transferBytes = prepared.bytes;
        await writeFile(join(stage, 'scene.json'), JSON.stringify({ ...scene, prepared }), { flag: 'wx' });
        await rename(stage, join(root, scene.id));
      } catch (error) {
        await Promise.allSettled([
          unlink(destination),
          unlink(playback),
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
      this.validators.delete(id);
      if (id !== UPS_BYPASS_SCENE_ID) await this.reclaim(root, id);
    });
  }

  async document(id: string, ifNoneMatch?: string, acceptPrepared = false, acceptCompressed = false):
    Promise<{ etag: string; scene: ImmersiveSandboxScene; stream?: Readable; packed?: Buffer; encodedBytes?: number }> {
    const root = this.root();
    // A re-open still passes the HTTP access guard. Revalidate the exact source,
    // metadata and deletion marker without queuing another full read behind uploads.
    const cached = this.validators.get(id);
    if (cached && matchesDocumentValidator(ifNoneMatch, cached.etag)) {
      const dir = join(root, id);
      const meta = lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() &&
        lstatSync(join(dir,'scene.json'), { throwIfNoEntry: false });
      if (meta && meta.isFile() && fileFingerprint(meta) === cached.meta) {
        const path = join(dir,'document.htm');
        if (lstatSync(path, {throwIfNoEntry:false})?.isFile()) {
          let fd: number;
          try { fd = openSync(path, 'r'); }
          catch (error) {
            if (missingFile(error)) throw new NotFoundException('未找到该仿真场景');
            throw error;
          }
          try {
            const stat = fstatSync(fd);
            if (stat.isFile() && this.validator(id,stat) === cached.etag &&
                !lstatSync(join(root,REMOVED_PREFIX+id),{throwIfNoEntry:false}))
              return { etag: cached.etag, scene: { ...cached.scene } };
          } finally { closeSync(fd); }
        }
      }
      this.validators.delete(id);
    }
    const record = SCENE_ID.test(id) && !await this.isRemoved(root, id) ? await this.record(root, id) : undefined;
    if (!record) throw new NotFoundException('未找到该仿真场景');

    const file = await open(record.documentPath, 'r').catch((error: unknown) => {
      if (missingFile(error)) throw new NotFoundException('未找到该仿真场景');
      throw error;
    });
    const header = Buffer.alloc(BOM.length);
    let etag: string;
    try {
      const stat = await file.stat();
      if (await this.isRemoved(root, id)) throw new NotFoundException('未找到该仿真场景');
      if (!stat.isFile() || stat.size !== record.bytes) throw new NotFoundException('仿真场景文件不完整');
      etag = this.validator(id,stat);
      if (matchesDocumentValidator(ifNoneMatch, etag)) {
        await file.close();
        return { etag, scene: record.scene };
      }
      if (acceptPrepared && stat.size === PREPARED_UPS.sourceBytes) {
        const packed = await this.preparedUps();
        if (packed) {
          const key = record.documentPath + ':' + fileFingerprint(stat);
          if (this.checkedPreparedSource?.key !== key) {
            const hash = createHash('sha256');
            for await (const bytes of file.createReadStream({ start: 0, autoClose: false })) hash.update(bytes);
            this.checkedPreparedSource = { key, matched: hash.digest('hex') === PREPARED_UPS.sourceSha256 };
          }
          if (this.checkedPreparedSource?.key === key && this.checkedPreparedSource.matched) {
            if (await this.isRemoved(root, id)) throw new NotFoundException('未找到该仿真场景');
            await file.close();
            return { etag, scene: record.scene, packed };
          }
        }
      }
      if (acceptCompressed && record.prepared?.prefix === DOCUMENT_PREFIX_HASH &&
          record.prepared.source === fileFingerprint(stat)) {
        const encoded = await this.openPlayback(root, id, record.prepared.encoded);
        if (encoded) {
          try { await file.close(); }
          catch (error) { encoded.stream.destroy(); throw error; }
          return { etag, scene: record.scene, stream: encoded.stream, encodedBytes: encoded.bytes };
        }
        if (await this.isRemoved(root, id)) throw new NotFoundException('未找到该仿真场景');
      }
      await file.read(header, 0, header.length, 0);
    } catch (error) {
      await file.close();
      throw error;
    }

    // The authenticated download is also rendered through a blob URL, where HTTP CSP
    // does not carry over. Emit the trusted meta before any user-supplied markup.
    const input = file.createReadStream({ start: header.equals(BOM) ? BOM.length : 0 });
    const output = Readable.from((async function* () {
      yield DOCUMENT_PREFIX;
      yield* input;
    })(), { objectMode: false });
    output.once('close', () => input.destroy());
    return { etag, scene: record.scene, stream: output };
  }

  private root() {
    return resolve('.runtime', 'immersive-sandbox');
  }
  private validator(id: string, stat: Stats) {
    return `W/"${id}-${fileFingerprint(stat)}-${DOCUMENT_PREFIX_HASH}"`;
  }

  private async openPlayback(root: string, id: string, expected: string) {
    const path = join(root, id, PLAYBACK_FILE);
    const file = await lstat(path).then(info => info.isFile() && fileFingerprint(info) === expected ? open(path, 'r') : undefined)
      .catch(() => undefined);
    if (!file) return;
    try {
      const info = await file.stat();
      if (info.isFile() && info.size > 0 && fileFingerprint(info) === expected && !await this.isRemoved(root, id)) {
        return { stream: file.createReadStream(), bytes: info.size };
      }
    } catch { /* The authenticated original remains available if the derivative is unusable. */ }
    await file.close();
  }

  private preparedUpsPath() {
    // Derived data stays outside public assets and is never built on a viewer request.
    return resolve('.runtime', 'immersive-sandbox-playback', PREPARED_UPS.sourceSha256 + '.br');
  }

  private async preparedUps(): Promise<Buffer | undefined> {
    const path = this.preparedUpsPath();
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.size !== PREPARED_UPS.encodedBytes) return;
      const bytes = await readFile(path);
      if (bytes.length === PREPARED_UPS.encodedBytes && createHash('sha256').update(bytes).digest('hex') === PREPARED_UPS.encodedSha256) return bytes;
    } catch { /* The original authorized response is available without the derivative. */ }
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
      for (const file of [PLAYBACK_FILE, 'document.htm', 'scene.json']) {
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
      const rows = await Promise.all(ids.filter(id => forQuota || !removed.has(id)).map(id => this.record(root, id, forQuota)));
      return rows.filter((row): row is StoredScene => Boolean(row))
        .sort((left, right) => left.scene.title.localeCompare(right.scene.title, 'zh-CN') ||
          left.scene.id.localeCompare(right.scene.id));
    } catch (error) {
      if (missingFile(error)) return [];
      throw error;
    }
  }

  private async record(root: string, id: string, forQuota = false): Promise<StoredScene | undefined> {
    const dir = join(root, id);
    const metaPath = join(dir, 'scene.json');
    const documentPath = join(dir, 'document.htm');
    try {
      if (!(await lstat(dir)).isDirectory()) return;
      const [meta, file] = await Promise.all([lstat(metaPath), lstat(documentPath)]);
      if (!meta.isFile() || meta.size > SCENE_META_LIMIT || !file.isFile() || file.size < 1 ||
          file.size > IMMERSIVE_SCENE_MAX_BYTES) return;
      const value = JSON.parse(await readFile(metaPath, 'utf8')) as
        (Partial<ImmersiveSandboxScene> & { prepared?: Partial<PreparedScene> }) | null;
      if (!value || value.id !== id || typeof value.title !== 'string' || !value.title ||
          typeof value.category !== 'string' || typeof value.description !== 'string') return;
      const { title, category, description } = value;
      const prepared = value.prepared;
      const valid = prepared && typeof prepared.prefix === 'string' && typeof prepared.source === 'string' && typeof prepared.encoded === 'string'
        ? { prefix: prepared.prefix, source: prepared.source, encoded: prepared.encoded } : undefined;
      const playback = forQuota || valid ? await lstat(join(dir, PLAYBACK_FILE)).catch((error: unknown) => {
        if (!missingFile(error)) throw error;
        return undefined;
      }) : undefined;
      const transferBytes = playback?.isFile() && valid?.prefix === DOCUMENT_PREFIX_HASH &&
        valid.source === fileFingerprint(file) && valid.encoded === fileFingerprint(playback)
        ? playback.size : undefined;
      const scene = { id, title, category, description, bytes: file.size, ...(transferBytes && { transferBytes }) };
      if (!forQuota && (this.validators.size < SCENE_COUNT_LIMIT || this.validators.has(id))) {
        this.validators.set(id,{meta:fileFingerprint(meta), etag:this.validator(id,file), scene:{...scene}});
      }
      return { scene, documentPath, bytes: file.size,
        storageBytes: file.size + (playback?.isFile() ? playback.size : 0), prepared: valid };
    } catch (error) {
      if (missingFile(error) || error instanceof SyntaxError) return;
      throw error;
    }
  }
}

import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { lstat, open, readFile, rename, unlink } from 'node:fs/promises';
import {
  createProcessLockOwner,
  normalizeProcessLockOwner,
  processLockOwnerMayBeAlive,
} from './process-lock-owner';

export const INTERACTIVE_LEDGER_LIMIT = 1024 * 1024;

/** For byte-verified stores that already enforce their own path and size policy. */
export async function readApprovalLedgerBytes(file: string, interactive: boolean): Promise<Buffer> {
  if (interactive) {
    const stat = lstatSync(file);
    if (stat.isFile() && stat.size <= INTERACTIVE_LEDGER_LIMIT) return readFileSync(file);
  }
  return readFile(file);
}

export async function readApprovalLedger(file: string, maxBytes: number, requireSingleLink = true, interactive = false) {
  const stat = interactive ? lstatSync(file, { throwIfNoEntry: false }) : await lstat(file).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return undefined;
  if (!stat.isFile() || (requireSingleLink && stat.nlink !== 1) || stat.size > maxBytes) {
    throw new Error('审批台账文件无效');
  }
  return interactive && stat.size <= INTERACTIVE_LEDGER_LIMIT ? readFileSync(file, 'utf8') : readFile(file, 'utf8');
}

async function readOwner(file: string, immediate = false) {
  try {
    return normalizeProcessLockOwner(JSON.parse(immediate ? readFileSync(file, 'utf8') : await readFile(file, 'utf8')));
  } catch {
    return null;
  }
}

// Only opt in for bounded local transactions. Keep exclusive creation, flush,
// owner checks and atomic replacement identical to the background writer.
function openExclusive(file: string, immediate: boolean) {
  if (!immediate) return open(file, 'wx', 0o600);
  const fd = openSync(file, 'wx', 0o600);
  return {
    writeFile: (data: string | Buffer) => writeFileSync(fd, data),
    sync: () => fsyncSync(fd),
    close: () => closeSync(fd),
  };
}

/** Shares the existing lock files with earlier releases and other processes. */
export async function lockApprovalLedger(file: string, assertPath: (file: string) => void, immediate = false) {
  assertPath(file);
  const owner = createProcessLockOwner(randomUUID());
  let handle;
  try {
    handle = await openExclusive(file, immediate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const previous = await readOwner(file);
    if (!previous || processLockOwnerMayBeAlive(previous, (await lstat(file)).mtimeMs)) return;
    const recovery = file + '.recovery';
    assertPath(recovery);
    let guard;
    try {
      guard = await open(recovery, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return;
      throw error;
    }
    try {
      const current = await readOwner(file);
      if (!current || current.token !== previous.token ||
          processLockOwnerMayBeAlive(current, (await lstat(file)).mtimeMs)) return;
      await unlink(file);
      handle = await open(file, 'wx', 0o600);
    } finally {
      await guard.close();
      await unlink(recovery);
    }
  }
  try {
    await handle.writeFile(JSON.stringify(owner));
    await handle.sync();
  } catch (error) {
    await handle.close();
    await unlink(file);
    throw error;
  }
  return async () => {
    await handle.close();
    if ((await readOwner(file, immediate))?.token === owner.token) {
      if (immediate) unlinkSync(file);
      else await unlink(file);
    }
  };
}

export async function writeApprovalLedger(file: string, bytes: Buffer, interactive = false) {
  const immediate = interactive && bytes.length <= INTERACTIVE_LEDGER_LIMIT;
  const temp = file + '.' + randomUUID() + '.tmp';
  const handle = await openExclusive(temp, immediate);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (immediate) renameSync(temp, file);
    else await rename(temp, file);
  } catch (error) {
    if (immediate) {
      try { unlinkSync(temp); } catch { /* preserve the original error */ }
    } else await unlink(temp).catch(() => undefined);
    throw error;
  }
}

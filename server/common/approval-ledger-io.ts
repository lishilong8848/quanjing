import { randomUUID } from 'node:crypto';
import { lstat, open, readFile, rename, unlink } from 'node:fs/promises';
import {
  createProcessLockOwner,
  normalizeProcessLockOwner,
  processLockOwnerMayBeAlive,
} from './process-lock-owner';

export async function readApprovalLedger(file: string, maxBytes: number, requireSingleLink = true) {
  const stat = await lstat(file).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return undefined;
  if (!stat.isFile() || (requireSingleLink && stat.nlink !== 1) || stat.size > maxBytes) {
    throw new Error('审批台账文件无效');
  }
  return readFile(file, 'utf8');
}

async function readOwner(file: string) {
  try {
    return normalizeProcessLockOwner(JSON.parse(await readFile(file, 'utf8')));
  } catch {
    return null;
  }
}

/** Shares the existing lock files with earlier releases and other processes. */
export async function lockApprovalLedger(file: string, assertPath: (file: string) => void) {
  assertPath(file);
  const owner = createProcessLockOwner(randomUUID());
  let handle;
  try {
    handle = await open(file, 'wx', 0o600);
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
    if ((await readOwner(file))?.token === owner.token) await unlink(file);
  };
}

export async function writeApprovalLedger(file: string, bytes: Buffer) {
  const temp = file + '.' + randomUUID() + '.tmp';
  const handle = await open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

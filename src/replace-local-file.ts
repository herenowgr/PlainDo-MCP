import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat, mkdir, open, rename, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { debuglog } from 'node:util';

import { assertPosixWritableFile, assertTrustedPosixDirectory, preservePosixGroup } from './posix-access.js';
import { acquireProcessLock, inspectProcessLock } from './process-lock.js';
import { publishNewFile } from './publish-file.js';
import { readLocalState, sealLocalState } from './local-auth.js';
import { localEntry as entryAt, pinDirectory, readVerifiedFile, verifiedFile } from './verified-files.js';
import { applyWindowsAccess, assertTrustedWindowsDirectory, protectWindowsObject, readWindowsAccess } from './windows-acl.js';

export { publishNewFile } from './publish-file.js';

export type LocalSnapshot = { bytes: Buffer; entry: BigIntStats };
const debugAccess = debuglog('gtdtxt-acl');

function sameSnapshot(current: LocalSnapshot | undefined, previous: LocalSnapshot): boolean {
  return !!current && current.entry.dev === previous.entry.dev && current.entry.ino === previous.entry.ino &&
    current.entry.mode === previous.entry.mode && current.entry.uid === previous.entry.uid &&
    current.entry.gid === previous.entry.gid && current.bytes.equals(previous.bytes);
}

export function fileRevision(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function readSnapshot(path: string, alias?: string): Promise<LocalSnapshot | undefined> {
  const snapshot = await verifiedFile(path, alias);
  if (snapshot && (snapshot.entry.mode & 0o222n) === 0n) throw new Error('Unsafe record file.');
  return snapshot;
}

export function readWritableList(path: string): Promise<LocalSnapshot | undefined> {
  return readSnapshot(path);
}

function stagedPath(path: string): string {
  const name = basename(path);
  const key = fileRevision(process.platform === 'win32' ? name.toLowerCase() : name);
  return join(dirname(path), `.gtdtxt-mcp-${key}.tmp`);
}

export async function localStageIsBusy(path: string): Promise<boolean> {
  const staging = stagedPath(path);
  const state = await inspectProcessLock(`${staging}.lock`);
  if (state !== 'missing') return state === 'busy';
  return lstat(staging).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  });
}

export async function inspectLocalTarget(path: string): Promise<LocalSnapshot | undefined> {
  const staging = stagedPath(path);
  const exchange = exchangePaths(staging);
  if (await entryAt(exchange.hold)) throw new Error('A displaced file requires review.');
  const abandoned = await inspectProcessLock(`${staging}.lock`) === 'abandoned';
  const current = await readSnapshot(path, abandoned ? staging : undefined);
  if (current || !abandoned) return current;
  if (!await entryAt(exchange.previous)) return;
  await verifiedExchange(path, exchange);
  return readWritableList(exchange.previous);
}

export async function hasDisplacedTarget(path: string): Promise<boolean> {
  return !!await entryAt(exchangePaths(stagedPath(path)).previous);
}

function exchangePaths(staging: string) {
  const directory = `${staging}.swap`;
  return { directory, marker: join(directory, 'plan.json'), previous: join(directory, 'previous'), hold: join(directory, 'hold') };
}

type Exchange = ReturnType<typeof exchangePaths>;

async function clearExchange(exchange: Exchange, displaced: boolean) {
  if (displaced) await unlink(exchange.previous);
  await unlink(exchange.marker);
  await rmdir(exchange.directory);
}

async function verifiedExchange(path: string, exchange: Exchange) {
  const directory = await entryAt(exchange.directory);
  const marker = await entryAt(exchange.marker);
  if (!directory?.isDirectory() || !marker?.isFile() || marker.nlink !== 1n) throw new Error('Unverified recovered write.');
  return await readLocalState(dirname(path), `exchange:${basename(path)}`, (await readVerifiedFile(exchange.marker)).toString('utf8')) as {
    before: string; after: string | null;
  };
}

async function recoverExchange(path: string, staging: string) {
  const exchange = exchangePaths(staging);
  const directory = await entryAt(exchange.directory);
  if (!directory) return;
  if (!directory.isDirectory()) throw new Error('Unsafe recovered write directory.');
  if (await entryAt(exchange.hold)) throw new Error('A displaced file requires review.');
  const marker = await entryAt(exchange.marker);
  if (!marker && !await entryAt(exchange.previous)) return rmdir(exchange.directory);
  const plan = await verifiedExchange(path, exchange);
  const previous = await readSnapshot(exchange.previous, path);
  if (!previous) return clearExchange(exchange, false);
  const target = await entryAt(path);
  const wasRestored = target?.dev === previous.entry.dev && target.ino === previous.entry.ino;
  const current = await readSnapshot(path, wasRestored ? exchange.previous : staging);
  if (!current) {
    // Restore the displaced file without replacing a file another editor already published.
    await publishNewFile(exchange.previous, path);
  } else if (current.entry.dev !== previous.entry.dev || current.entry.ino !== previous.entry.ino) {
    if (fileRevision(current.bytes) !== plan.after || fileRevision(previous.bytes) !== plan.before) {
      throw new Error('External changes require review. The displaced file is preserved.');
    }
  }
  await clearExchange(exchange, true);
}

export async function inspectInterruptedFile(path: string) {
  const exchange = exchangePaths(stagedPath(path));
  if (await entryAt(path) || await entryAt(exchange.hold) || !await entryAt(exchange.previous)) return;
  const plan = await verifiedExchange(path, exchange);
  const saved = await readVerifiedFile(exchange.previous);
  if (fileRevision(saved) !== plan.before) return;
  return fileRevision(JSON.stringify(plan));
}

async function acquireStage(path: string, staging: string, approvedRevision?: string) {
  const checkParent = await pinDirectory(dirname(path));
  await assertTrustedWindowsDirectory(dirname(path));
  await assertTrustedPosixDirectory(dirname(path));
  await checkParent();
  const recover = async () => {
    await checkParent();
    if (approvedRevision && await inspectInterruptedFile(path) !== approvedRevision) {
      throw new Error('The approved interrupted write has changed.');
    }
    await recoverExchange(path, staging);
  };
  let reclaimed = false;
  const release = await acquireProcessLock(`${staging}.lock`, async () => {
    await recover();
    reclaimed = true;
    await unlink(staging).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  });
  if (!release) return;
  try {
    await checkParent();
    if (!reclaimed) await recover();
    return release;
  } catch (error) {
    await release();
    throw error;
  }
}

export async function recoverLocalStage(path: string, approvedRevision?: string): Promise<boolean> {
  const release = await acquireStage(path, stagedPath(path), approvedRevision);
  if (!release) return false;
  await release();
  return true;
}

async function exchangeExisting(path: string, staging: string, previous: LocalSnapshot, next: Buffer | null, canPublish?: () => Promise<boolean>) {
  const checkParent = await pinDirectory(dirname(path));
  const access = await readWindowsAccess(path);
  const exchange = exchangePaths(staging);
  const marker = await sealLocalState(dirname(path), `exchange:${basename(path)}`, {
    before: fileRevision(previous.bytes), after: next === null ? null : fileRevision(next),
  });
  await mkdir(exchange.directory, { mode: 0o700 });
  await protectWindowsObject(exchange.directory, true);
  const handle = await open(exchange.marker, 'wx', 0o600);
  try { await protectWindowsObject(exchange.marker); await handle.writeFile(marker); await handle.sync(); } finally { await handle.close(); }
  try {
    // Move the actual current file aside, then inspect the inode that was moved.
    await checkParent();
    await rename(path, exchange.previous);
    let unchangedAccess = false;
    try { unchangedAccess = await readWindowsAccess(exchange.previous) === access; } catch { /* Restore the displaced file below. */ }
    if (!unchangedAccess || !sameSnapshot(await readWritableList(exchange.previous), previous) || canPublish && !await canPublish()) {
      if (!unchangedAccess) debugAccess('Displaced file access differs from the original access');
      await recoverExchange(path, staging);
      return 'conflict';
    }
    if (next !== null) {
      await applyWindowsAccess(staging, access);
      await checkParent();
      if (!(await readWritableList(staging))?.bytes.equals(next)) {
        await recoverExchange(path, staging);
        return 'conflict';
      }
      await publishNewFile(staging, path);
    }
    if (!sameSnapshot(await readWritableList(exchange.previous), previous) ||
        (next === null ? !!await entryAt(path) : !(await readSnapshot(path, staging))?.bytes.equals(next)) ||
        canPublish && !await canPublish()) {
      const hold = await open(exchange.hold, 'wx', 0o600);
      await hold.close();
      return 'conflict';
    }
    await clearExchange(exchange, true);
    return 'updated';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'conflict';
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !await entryAt(exchange.previous)) {
      await clearExchange(exchange, false);
      return 'conflict';
    }
    throw error;
  }
}

export async function replaceLocalFile(
  path: string, previous: LocalSnapshot | undefined, next: Buffer, readCurrent: () => Promise<LocalSnapshot | undefined>,
  canPublish?: () => Promise<boolean>,
): Promise<'updated' | 'busy' | 'conflict'> {
  if (previous) assertPosixWritableFile(previous.entry);
  const staging = stagedPath(path);
  const checkParent = await pinDirectory(dirname(path));
  const mode = previous ? Number(previous.entry.mode & 0o777n) : 0o600;
  const release = await acquireStage(path, staging);
  if (!release) return 'busy';

  try {
    const handle = await open(staging, 'wx', mode).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    if (!handle) return 'busy';

    try {
      try {
        await protectWindowsObject(staging);
        if (previous) await preservePosixGroup(handle, previous.entry);
        await handle.writeFile(next);
        await handle.chmod(mode);
        await handle.sync();
      } finally {
        await handle.close();
      }
      const current = await readCurrent();
      if (previous) {
        if (!sameSnapshot(current, previous)) return 'conflict';
        return await exchangeExisting(path, staging, previous, next, canPublish);
      } else {
        if (current || canPublish && !await canPublish()) return 'conflict';
        try {
          await checkParent();
          await publishNewFile(staging, path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'conflict';
          throw error;
        }
      }
      return 'updated';
    } finally {
      await unlink(staging);
    }
  } finally {
    await release();
  }
}

export async function deleteLocalFile(path: string, previous: LocalSnapshot, readCurrent: () => Promise<LocalSnapshot | undefined>) {
  assertPosixWritableFile(previous.entry);
  const staging = stagedPath(path);
  const release = await acquireStage(path, staging);
  if (!release) return 'busy';
  try {
    if (!sameSnapshot(await readCurrent(), previous)) return 'conflict';
    const result = await exchangeExisting(path, staging, previous, null);
    return result === 'updated' ? 'deleted' : result;
  } finally {
    await release();
  }
}

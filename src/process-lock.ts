import { randomUUID } from 'node:crypto';
import { lstat, open, readFile, unlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';

import { publishNewFile } from './publish-file.js';

type Owner = { pid: number; host: string; token: string };

async function readOwner(path: string): Promise<Owner | undefined> {
  try {
    const entry = await lstat(path);
    if (!entry.isFile()) return undefined;
    const owner = JSON.parse(await readFile(path, 'utf8')) as Partial<Owner> | null;
    if (!owner || !Number.isSafeInteger(owner.pid) || Number(owner.pid) <= 0 || typeof owner.host !== 'string' ||
      typeof owner.token !== 'string' || !/^[a-f0-9-]{36}$/u.test(owner.token)) return undefined;
    return owner as Owner;
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function exited(owner: Owner): boolean {
  if (owner.host !== hostname()) return false;
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

export async function inspectProcessLock(path: string): Promise<'missing' | 'abandoned' | 'busy'> {
  const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!entry) return 'missing';
  const owner = await readOwner(path);
  return owner && exited(owner) ? 'abandoned' : 'busy';
}

export async function acquireProcessLock(path: string, onAbandoned?: () => Promise<void>): Promise<(() => Promise<void>) | undefined> {
  const owner: Owner = { pid: process.pid, host: hostname(), token: randomUUID() };
  const temporary = join(dirname(path), `.gtdtxt-owner-${owner.token}.tmp`);
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try { await handle.writeFile(JSON.stringify(owner)); await handle.sync(); } finally { await handle.close(); }
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await publishNewFile(temporary, path);
        return async () => {
          if ((await readOwner(path))?.token === owner.token) await unlink(path);
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const previous = await readOwner(path);
      if (!previous || !exited(previous)) return undefined;
      const reclaim = await acquireProcessLock(join(dirname(path), `.gtdtxt-reclaim-${previous.token}.lock`));
      if (!reclaim) return undefined;
      try {
        if ((await readOwner(path))?.token === previous.token) {
          await onAbandoned?.();
          await unlink(path);
        }
      } finally {
        await reclaim();
      }
    }
  } finally {
    await unlink(temporary);
  }
}

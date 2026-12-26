import type { BigIntStats } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { dirname } from 'node:path';

const user = process.platform === 'linux' || process.platform === 'darwin'
  ? BigInt(process.geteuid!()) : undefined;

export async function assertTrustedPosixDirectory(path: string) {
  if (user === undefined) return;
  for (let directory = path; ; directory = dirname(directory)) {
    const entry = await lstat(directory, { bigint: true });
    // A root-owned sticky ancestor such as /tmp protects a private child.
    const stickyAncestor = directory !== path && entry.uid === 0n && (entry.mode & 0o1000n) !== 0n;
    if (!entry.isDirectory() || (entry.uid !== user && entry.uid !== 0n) ||
        ((entry.mode & 0o022n) !== 0n && !stickyAncestor)) {
      throw new Error('Unsafe local write directory.');
    }
    if (dirname(directory) === directory) return;
  }
}

export function assertPrivatePosixEntry(entry: BigIntStats) {
  if (user !== undefined && (entry.uid !== user || (entry.mode & 0o077n) !== 0n)) {
    throw new Error('Unsafe local approval state.');
  }
}

export function assertPosixWritableFile(entry: BigIntStats) {
  if (user !== undefined && (entry.uid !== user || (entry.mode & 0o7022n) !== 0n)) {
    throw new Error('Unsafe local write file.');
  }
}

export async function preservePosixGroup(
  handle: import('node:fs/promises').FileHandle, previous: BigIntStats,
) {
  if (user !== undefined && (await handle.stat({ bigint: true })).gid !== previous.gid) {
    await handle.chown(Number(previous.uid), Number(previous.gid));
  }
}

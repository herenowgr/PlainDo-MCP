import { constants } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, relative } from 'node:path';

export function unsafeFile(): NodeJS.ErrnoException {
  return Object.assign(new Error('The local path changed or is not a trusted regular file.'), { code: 'UNSAFE_LOCAL_FILE' });
}

export async function localEntry(path: string): Promise<BigIntStats | undefined> {
  return lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
}

export function sameIdentity(a: BigIntStats | undefined, b: BigIntStats | undefined): boolean {
  return !!a && !!b && a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

let configured: { folder: string; root: string; verify: () => Promise<void> } | undefined;

export async function bindCollectionRoot(folder: string) {
  const entry = await localEntry(folder);
  if (!entry?.isDirectory()) return;
  const root = await realpath(folder);
  const verify = await pinDirectory(root);
  configured = { folder, root, verify };
}

export async function collectionRoot(folder: string) {
  if (configured?.folder === folder) {
    await configured.verify();
    if (relative(configured.root, await realpath(folder))) throw unsafeFile();
    return configured.root;
  }
  const entry = await localEntry(folder);
  if (entry && !entry.isDirectory()) throw unsafeFile();
  return realpath(folder);
}

export async function pinDirectory(path: string) {
  const entry = await localEntry(path);
  if (!entry) throw Object.assign(new Error('Local directory is missing.'), { code: 'ENOENT' });
  if (!entry.isDirectory() || relative(path, await realpath(path))) throw unsafeFile();
  return async () => {
    if (!sameIdentity(entry, await localEntry(path)) || relative(path, await realpath(path))) throw unsafeFile();
  };
}

export async function verifiedFile(path: string, knownAlias?: string) {
  const expected = await localEntry(path);
  if (!expected) return;
  const parent = await pinDirectory(dirname(path));
  if (!expected.isFile()) throw unsafeFile();
  const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
  if (!knownAlias && expected.nlink !== 1n) throw unsafeFile();
  const handle = await open(path, flags);
  try {
    const verify = async () => {
      await parent();
      const observed = await handle.stat({ bigint: true });
      const linked = knownAlias && observed.nlink === 2n ? await localEntry(knownAlias) : undefined;
      if (!observed.isFile() || !sameIdentity(expected, observed) || !sameIdentity(observed, await localEntry(path)) ||
          observed.nlink !== 1n && !sameIdentity(observed, linked) || relative(path, await realpath(path))) throw unsafeFile();
      return observed;
    };
    const entry = await verify();
    const bytes = await handle.readFile();
    const after = await verify();
    if (entry.size !== after.size || entry.mtimeNs !== after.mtimeNs || entry.ctimeNs !== after.ctimeNs) throw unsafeFile();
    return { entry, bytes };
  } finally {
    await handle.close();
  }
}

export async function readVerifiedFile(path: string) {
  const snapshot = await verifiedFile(path);
  if (!snapshot) throw Object.assign(new Error('Local file is missing.'), { code: 'ENOENT' });
  return snapshot.bytes;
}

import { createHash, randomUUID } from 'node:crypto';
import { open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { localStateDirectory, readLocalState, sealLocalState } from './local-auth.js';
import { assertPrivatePosixEntry } from './posix-access.js';
import { acquireProcessLock } from './process-lock.js';
import { localEntry, verifiedFile } from './verified-files.js';
import { assertPrivateWindowsObject, protectWindowsObject } from './windows-acl.js';

export async function collectionState(root: string, label: string, create: boolean) {
  const directory = await localStateDirectory(root, create);
  if (!directory) return;
  const stateDirectory = directory;
  const identity = await localEntry(root);
  if (!identity?.isDirectory()) throw new Error('The task collection is unavailable.');
  const key = createHash('sha256').update(JSON.stringify([
    root, String(identity.dev), String(identity.ino), String(identity.birthtimeNs),
  ])).digest('hex');
  const name = `${label}-${key}.json`;
  const path = join(directory, name);

  async function read() {
    const file = await verifiedFile(path);
    if (!file) return;
    assertPrivatePosixEntry(file.entry);
    await assertPrivateWindowsObject(path);
    return readLocalState(root, name, file.bytes.toString('utf8'));
  }

  async function save(value: unknown) {
    const text = await sealLocalState(root, name, value);
    const stage = join(stateDirectory, `.${label}-${randomUUID()}.tmp`);
    const handle = await open(stage, 'wx', 0o600);
    try {
      try {
        await protectWindowsObject(stage);
        await handle.writeFile(text);
        await handle.sync();
      } finally { await handle.close(); }
      await rename(stage, path);
    } finally {
      await unlink(stage).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
  }

  return { read, save, lock: () => acquireProcessLock(path + '.lock') };
}

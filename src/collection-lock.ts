import { join } from 'node:path';

import { assertTrustedPosixDirectory } from './posix-access.js';
import { acquireProcessLock } from './process-lock.js';
import { pinDirectory } from './verified-files.js';
import { assertTrustedWindowsDirectory } from './windows-acl.js';

export const collectionLock = '.gtdtxt-mcp-organize.lock';

export async function acquireCollectionLock(root: string) {
  const verify = await pinDirectory(root);
  await assertTrustedWindowsDirectory(root);
  await assertTrustedPosixDirectory(root);
  await verify();
  const release = await acquireProcessLock(join(root, collectionLock));
  if (!release) return;
  try {
    await verify();
    return release;
  } catch (error) {
    await release();
    throw error;
  }
}

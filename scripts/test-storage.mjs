import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { realpath } from 'node:fs/promises';

// Windows TEMP can be writable by other principals on shared build hosts.
export async function testStorageBase() {
  const base = process.env.GTDTXT_TEST_BASE || (process.platform === 'win32'
    ? join(homedir(), 'AppData', 'Local') : tmpdir());
  return realpath(base);
}

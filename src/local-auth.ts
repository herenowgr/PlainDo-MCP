import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { assertPrivatePosixEntry, assertTrustedPosixDirectory } from './posix-access.js';
import { publishNewFile } from './publish-file.js';
import { readVerifiedFile } from './verified-files.js';
import { assertPrivateWindowsContainer, assertPrivateWindowsObject, assertTrustedWindowsDirectory, protectWindowsObject } from './windows-acl.js';

async function optionalEntry(path: string) {
  return lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

export async function localStateDirectory(scope: string, create: boolean): Promise<string | undefined> {
  const configured = process.env.PLAINDO_MCP_STATE_DIR || process.env.GTDTXT_STATE_DIR;
  const legacy = join(homedir(), '.gtdtxt-mcp');
  const requested = resolve(configured || (await optionalEntry(legacy) ? legacy : join(homedir(), '.plaindo-mcp')));
  const parent = await realpath(dirname(requested)).catch((error: NodeJS.ErrnoException) => {
    if (create || error.code !== 'ENOENT') throw error;
  });
  if (!parent) return;
  const directory = join(parent, basename(requested));
  const inside = relative(scope, directory);
  if (!isAbsolute(inside) && inside !== '..' && !inside.startsWith(`..${sep}`)) {
    throw new Error('Local approval state must be outside the collection.');
  }
  if (create) {
    await assertTrustedPosixDirectory(parent);
    const created = await mkdir(directory, { mode: 0o700 }).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
      return false;
    });
    if (created) await protectWindowsObject(directory, true);
  }
  const location = await optionalEntry(directory);
  if (!location) return;
  if (!location.isDirectory() || relative(directory, await realpath(directory)) ||
      process.platform !== 'win32' && (location.mode & 0o077n) !== 0n) throw new Error('Unsafe local MCP state directory.');
  assertPrivatePosixEntry(location);
  await assertTrustedPosixDirectory(directory);
  // Desktop clients may need read-only access to the directory. Sensitive files have separate private ACLs.
  await assertPrivateWindowsContainer(directory);
  if (create) await assertTrustedWindowsDirectory(directory);
  return directory;
}

async function localKey(scope: string, create: boolean): Promise<Buffer | undefined> {
  const directory = await localStateDirectory(scope, create);
  if (!directory) return;
  const path = join(directory, 'approval.key');
  if (create && !await optionalEntry(path)) {
    const stage = join(directory, `.${randomUUID()}.key`);
    const file = await open(stage, 'wx', 0o600);
    try {
      try {
        await protectWindowsObject(stage);
        await file.writeFile(randomBytes(32));
        await file.sync();
      } finally { await file.close(); }
      await publishNewFile(stage, path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
    } finally {
      await unlink(stage);
    }
  }
  const entry = await optionalEntry(path);
  if (!entry) return;
  if (!entry.isFile() || entry.nlink > 2n || process.platform !== 'win32' && (entry.mode & 0o077n) !== 0n) {
    throw new Error('Unsafe local MCP approval key.');
  }
  assertPrivatePosixEntry(entry);
  // The verified open can refuse the publisher's temporary second link.
  // A concurrent request can retry after that atomic publication settles.
  await assertPrivateWindowsObject(path);
  const key = await readVerifiedFile(path);
  if (key.length !== 32) throw new Error('Invalid local MCP approval key.');
  return key;
}

async function signature(directory: string, subject: string, payload: string, create: boolean) {
  const canonical = await realpath(directory);
  const key = await localKey(canonical, create);
  if (!key) return;
  const entry = await lstat(directory, { bigint: true });
  const scope = [canonical, String(entry.dev), String(entry.ino), String(entry.birthtimeNs), subject, payload];
  return createHmac('sha256', key).update(JSON.stringify(scope)).digest('hex');
}

export async function sealLocalState(directory: string, subject: string, value: unknown): Promise<string> {
  const payload = JSON.stringify(value);
  return JSON.stringify({ payload, signature: await signature(directory, subject, payload, true) });
}

export async function readLocalState(directory: string, subject: string, text: string): Promise<unknown> {
  const envelope = JSON.parse(text);
  if (typeof envelope?.payload !== 'string' || typeof envelope.signature !== 'string' || !/^[a-f0-9]{64}$/u.test(envelope.signature)) {
    throw new Error('Unverified local MCP state.');
  }
  const expected = await signature(directory, subject, envelope.payload, false);
  if (!expected || !timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(envelope.signature, 'hex'))) {
    throw new Error('Unverified local MCP state.');
  }
  return JSON.parse(envelope.payload);
}

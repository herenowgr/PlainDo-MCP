import { createHash, randomUUID } from 'node:crypto';
import { open, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { assertPrivatePosixEntry } from './posix-access.js';
import { localStateDirectory, readLocalState, sealLocalState } from './local-auth.js';
import { publishNewFile } from './publish-file.js';
import { localEntry, verifiedFile } from './verified-files.js';
import { assertPrivateWindowsObject, protectWindowsObject } from './windows-acl.js';

async function receiptName(root: string, journalName: string) {
  const entry = await localEntry(root);
  if (!entry?.isDirectory()) throw new Error('Invalid collection for a local receipt.');
  return `receipt-${createHash('sha256').update(JSON.stringify([root, String(entry.dev), String(entry.ino),
    String(entry.birthtimeNs), journalName])).digest('hex')}.json`;
}

export async function readPrivateReceipt(root: string, journalName: string): Promise<unknown> {
  const state = await localStateDirectory(root, false);
  if (!state) return;
  const name = await receiptName(root, journalName);
  const path = join(state, name);
  const record = await verifiedFile(path);
  if (!record) return;
  assertPrivatePosixEntry(record.entry);
  await assertPrivateWindowsObject(path);
  return readLocalState(root, name, record.bytes.toString('utf8'));
}

export async function savePrivateReceipt(root: string, journalName: string, receipt: unknown) {
  const state = await localStateDirectory(root, true);
  if (!state) throw new Error('Local receipt storage is missing.');
  const name = await receiptName(root, journalName);
  const path = join(state, name);
  const staging = join(state, `.${randomUUID()}.receipt`);
  const bytes = await sealLocalState(root, name, receipt);
  const file = await open(staging, 'wx', 0o600);
  try {
    try { await protectWindowsObject(staging); await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    await publishNewFile(staging, path);
  } finally {
    await unlink(staging);
  }
}

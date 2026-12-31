import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';

import { collectionFiles, contextsFile, isChecklistPath, parseRecord } from '@plaindo/gtdtxt-core';
import type { OccurrenceProof } from '@plaindo/gtdtxt-core';
import { z } from 'zod';

import { isLiteralCollectionPath } from './collection-path.js';
import { acquireCollectionLock, collectionLock } from './collection-lock.js';
import { readLocalState, sealLocalState } from './local-auth.js';
import { readPrivateReceipt, savePrivateReceipt } from './local-receipts.js';
import { inspectProcessLock } from './process-lock.js';
import { fileRevision, inspectLocalTarget, localStageIsBusy, readWritableList, recoverLocalStage, replaceLocalFile } from './replace-local-file.js';
import { loadTaskCollection } from './task-records.js';
import { assertUndoAvailable, rememberUndo } from './undo.js';
import type { UndoStep } from './undo.js';
import { pinDirectory, readVerifiedFile } from './verified-files.js';
import { assertPrivatePosixEntry, assertTrustedPosixDirectory } from './posix-access.js';
import { assertPrivateWindowsObject, assertTrustedWindowsDirectory, protectWindowsObject } from './windows-acl.js';

const payload = z.strictObject({ version: z.literal(2), tool: z.string(), fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  report: z.record(z.string(), z.unknown()), occurrenceProof: z.strictObject({ archived: z.string(), next: z.array(z.string()).min(1) }).optional() });
const journalFile = z.union([z.enum(collectionFiles), z.literal(contextsFile),
  z.string().refine((path) => isChecklistPath(path) && isLiteralCollectionPath(path))]);
const undoableFile = z.enum([...collectionFiles, contextsFile]);
const change = z.strictObject({ file: journalFile, before: z.string().regex(/^[a-f0-9]{64}$/u).nullable(), after: z.string() });
const journalSchema = z.discriminatedUnion('kind', [
  payload.extend({ kind: z.literal('pending'), changes: z.array(change).min(1),
    unchangedLists: z.array(z.strictObject({ file: z.enum(collectionFiles), revision: z.string().regex(/^[a-f0-9]{64}$/u) })).optional() }),
  payload.extend({ kind: z.literal('receipt') }),
]);

type Journal = z.infer<typeof journalSchema>;
type PendingJournal = Extract<Journal, { kind: 'pending' }>;
export type JournalChange = z.infer<typeof change>;
export type WriteIdentity = { tool: string; key: string; fingerprint: string };
export type JournalResult =
  | { status: 'updated'; report: Record<string, unknown> }
  | { status: 'busy' | 'conflict' | 'request_conflict' }
  | { status: 'refused'; message: string }
  | { status: 'partial' | 'unconfirmed'; saved: string[]; pending: string[]; message?: string };
type Prepared = Pick<PendingJournal, 'changes' | 'report' | 'occurrenceProof' | 'unchangedLists'>;
type Prepare = () => Promise<Prepared | undefined>;
const requestIdSchema = z.uuid();

type PendingFileState = 'saved' | 'pending' | 'conflict' | 'busy' | 'unreadable';

async function inspectChange(root: string, { file, before, after }: JournalChange, inspecting = false) {
  const target = join(root, file);
  const snapshot = () => readJournalTarget(root, target);
  const current = inspecting ? await inspectLocalTarget(target) : await snapshot();
  const next = Buffer.from(after, 'utf8');
  const state: 'saved' | 'pending' | 'conflict' = current?.bytes.equals(next)
    ? 'saved' : (current ? fileRevision(current.bytes) : null) === before ? 'pending' : 'conflict';
  return { file, target, snapshot, current, next, state };
}

async function inspectPendingFile(root: string, change: JournalChange): Promise<{ file: string; state: PendingFileState }> {
  try {
    const target = join(root, change.file);
    await verifyJournalParent(root, target);
    if (await localStageIsBusy(target)) return { file: change.file, state: 'busy' };
    const { file, state } = await inspectChange(root, change, true);
    return { file, state };
  } catch {
    return { file: change.file, state: 'unreadable' };
  }
}

async function relatedConflicts(root: string, checks: PendingJournal['unchangedLists']) {
  if (!checks?.length) return [];
  const current = await loadTaskCollection(root, checks.map(({ file }) => file));
  if (current.error !== null) return checks.map(({ file }) => file);
  return checks.filter(({ file, revision }) => fileRevision(current.collection[file]) !== revision).map(({ file }) => file);
}

function planRevision(journal: PendingJournal): string {
  return fileRevision(JSON.stringify(journal));
}

function operationDescription(journal: PendingJournal): string | undefined {
  if (journal.tool === 'calendar_transfer') return 'Continue with transfer_calendar_item using the same request_id and no change.';
  const { record, from, to, kind } = journal.report;
  if (typeof record === 'string') return parseRecord(record)?.description.slice(0, 160);
  if (journal.tool === 'rename_tag' && typeof from === 'string' && typeof to === 'string') {
    const prefix = kind === 'context' ? '@' : '+';
    return `${prefix}${from} → ${prefix}${to}`.slice(0, 160);
  }
}

async function pendingSummary(root: string, requestId: string, journal: PendingJournal) {
  const files = await Promise.all(journal.changes.map((change) => inspectPendingFile(root, change)));
  const guardedFiles = await relatedConflicts(root, journal.unchangedLists);
  const invalid = new Set(files.map(({ file }) => file)).size !== files.length || files.some(({ state }) => state === 'unreadable');
  const conflict = guardedFiles.length > 0 || files.some(({ state }) => state === 'conflict');
  const busy = files.some(({ state }) => state === 'busy') || await inspectProcessLock(join(root, collectionLock)) === 'busy';
  const description = operationDescription(journal);
  return {
    requestId, tool: journal.tool, files, relatedConflicts: guardedFiles,
    ...(description ? { description } : {}),
    status: invalid ? 'unreadable' as const : conflict ? 'conflict' as const : busy ? 'busy' as const : 'ready' as const,
  };
}

export async function listPendingWrites(root: string) {
  const directory = await journalDirectory(root, false);
  const operations: Awaited<ReturnType<typeof pendingSummary>>[] = [];
  const unreadable: string[] = [];
  if (!directory) return { operations, unreadable };
  for (const name of (await readdir(directory)).sort()) {
    if (!name.endsWith('.json')) continue;
    const requestId = name.slice(0, -5);
    if (!requestIdSchema.safeParse(requestId).success || requestId !== requestId.toLowerCase()) continue;
    try {
      const journal = await readJournal(root, join(directory, name));
      if (journal?.kind === 'pending') operations.push(await pendingSummary(root, requestId, journal));
    } catch {
      unreadable.push(requestId);
    }
  }
  return { operations, unreadable };
}

async function findJournal(root: string, requestId: string) {
  const directory = await journalDirectory(root, false);
  const path = join(directory ?? join(root, '.gtd', 'mcp'), `${requestIdSchema.parse(requestId).toLowerCase()}.json`);
  const journal = await readJournal(root, path);
  if (journal) return { path, journal };
}

export async function inspectPendingWrite(root: string, requestId: string) {
  const found = await findJournal(root, requestId);
  if (!found || found.journal.kind !== 'pending') return { status: found ? 'completed' as const : 'not_found' as const };
  return { status: 'pending' as const, revision: planRevision(found.journal), summary: await pendingSummary(root, requestId, found.journal) };
}

export async function resumePendingWrite(root: string, requestId: string, revision: string): Promise<
  JournalResult | { status: 'completed' | 'not_found' }
> {
  const release = await acquireCollectionLock(root);
  if (!release) return { status: 'busy' };
  try {
    const found = await findJournal(root, requestId);
    if (!found) return { status: 'not_found' };
    if (found.journal.kind === 'receipt') return { status: 'completed' };
    // Only the transfer handler can revalidate the other side of a calendar move.
    if (found.journal.tool === 'calendar_transfer') return { status: 'conflict' };
    if (planRevision(found.journal) !== revision) return { status: 'conflict' };
    return await finish(root, found.path, found.journal);
  } finally {
    await release();
  }
}

export function writeIdentity(tool: string, key: string, input: unknown): WriteIdentity {
  return { tool, key: z.uuid().parse(key).toLowerCase(), fingerprint: fileRevision(JSON.stringify(input)) };
}

async function journalDirectory(root: string, create: boolean) {
  let directory = root;
  for (const component of ['.gtd', 'mcp']) {
    directory = join(directory, component);
    if (create) {
      const made = await mkdir(directory, { mode: 0o700 }).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
        return false;
      });
      if (component === 'mcp' && made) await protectWindowsObject(directory, true);
    }
    const entry = await lstat(directory, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!entry) return undefined;
    if (!entry.isDirectory() || relative(directory, await realpath(directory))) throw new Error('Unsafe write journal directory.');
    if (create) await assertTrustedWindowsDirectory(directory);
    if (component === 'mcp') {
      assertPrivatePosixEntry(entry);
      if (create) await assertPrivateWindowsObject(directory);
    }
    await assertTrustedPosixDirectory(directory);
  }
  return directory;
}

async function readJournal(root: string, path: string): Promise<Journal | undefined> {
  const receipt = await readPrivateReceipt(root, basename(path));
  if (receipt) {
    const parsed = journalSchema.parse(receipt);
    if (parsed.kind !== 'receipt') throw new Error('Invalid private receipt.');
    return parsed;
  }
  const entry = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!entry) return undefined;
  if (!entry.isFile() || entry.nlink !== 1n) throw new Error('Unsafe write journal entry.');
  assertPrivatePosixEntry(entry);
  const journal = journalSchema.parse(await readLocalState(root, basename(path), (await readVerifiedFile(path)).toString('utf8')));
  if (journal.kind === 'receipt') throw new Error('Missing private receipt.');
  return journal;
}

export async function pendingChecklistPaths(root: string): Promise<string[]> {
  const directory = await journalDirectory(root, false);
  if (!directory) return [];
  const paths: string[] = [];
  for (const name of await readdir(directory)) {
    if (!/^[a-f0-9-]{36}\.json$/u.test(name)) continue;
    const journal = await readJournal(root, join(directory, name)).catch(() => undefined);
    if (journal?.kind === 'pending') paths.push(...journal.changes.map(({ file }) => file).filter(isChecklistPath));
  }
  return paths;
}

export async function savedOccurrenceProofs(root: string, archived: string): Promise<OccurrenceProof[]> {
  const directory = await journalDirectory(root, false);
  if (!directory) return [];
  const proofs = new Map<string, OccurrenceProof>();
  for (const name of await readdir(directory)) {
    if (!/^[a-f0-9-]{36}\.json$/u.test(name)) continue;
    const journal = await readJournal(root, join(directory, name)).catch(() => undefined);
    if (journal?.kind === 'receipt' && journal.tool === 'apply_record_lifecycle' && journal.occurrenceProof?.archived === archived) {
      proofs.set(JSON.stringify(journal.occurrenceProof.next), journal.occurrenceProof);
    }
  }
  return [...proofs.values()];
}

async function saveJournal(root: string, path: string, journal: Journal) {
  const verify = await pinDirectory(dirname(path));
  await assertPrivateWindowsObject(dirname(path));
  const contents = await sealLocalState(root, basename(path), journal);
  const stage = join(dirname(path), `.journal-${randomUUID()}.tmp`);
  const handle = await open(stage, 'wx', 0o600);
  let renamed = false;
  try {
    try {
      await protectWindowsObject(stage);
      await handle.writeFile(contents);
      await handle.sync();
    } finally { await handle.close(); }
    await verify();
    await rename(stage, path);
    renamed = true;
  } finally {
    if (!renamed) await unlink(stage);
  }
}

export async function runWriteJournal(root: string, identity: WriteIdentity, prepare?: Prepare): Promise<JournalResult | undefined> {
  const existing = (await findJournal(root, identity.key))?.journal;
  if (!existing && !prepare) return undefined;
  if (existing && (existing.fingerprint !== identity.fingerprint || existing.tool !== identity.tool)) return { status: 'request_conflict' };
  if (existing?.kind === 'receipt') return { status: 'updated', report: existing.report };

  const release = await acquireCollectionLock(root);
  if (!release) return { status: 'busy' };
  try {
    const current = await findJournal(root, identity.key);
    let journal = current?.journal;
    if (journal && (journal.fingerprint !== identity.fingerprint || journal.tool !== identity.tool)) return { status: 'request_conflict' };
    if (journal?.kind === 'receipt') return { status: 'updated', report: journal.report };
    let path = current?.path;
    if (!journal) {
      const prepared = await prepare?.();
      if (!prepared) return { status: 'conflict' };
      if (identity.tool !== 'calendar_transfer' && prepared.changes.every(({ file }) => undoableFile.safeParse(file).success)) {
        await assertUndoAvailable(root);
      }
      const createdDirectory = await journalDirectory(root, true);
      if (!createdDirectory) throw new Error('Write journal directory is missing.');
      path = join(createdDirectory, `${identity.key}.json`);
      journal = { version: 2, kind: 'pending', tool: identity.tool, fingerprint: identity.fingerprint, ...prepared };
      await saveJournal(root, path, journal);
    }
    if (!path) throw new Error('Write journal path is missing.');
    return await finish(root, path, journal);
  } finally {
    await release();
  }
}

async function finish(root: string, path: string, journal: PendingJournal): Promise<JournalResult> {
  const { changes, tool, fingerprint, report, occurrenceProof, unchangedLists } = journal;
  const saved: string[] = [];
  const pending = () => changes.filter(({ file }) => !saved.includes(file)).map(({ file }) => file);
  const partial = () => ({ status: 'partial' as const, saved, pending: pending() });
  async function savedFilesMatch() {
    for (const prior of changes.filter((change) => saved.includes(change.file))) {
      if ((await inspectChange(root, prior)).state !== 'saved') {
        saved.splice(saved.indexOf(prior.file), 1);
        return false;
      }
    }
    return true;
  }
  async function dependenciesMatch() {
    return await savedFilesMatch() && (await relatedConflicts(root, unchangedLists)).length === 0;
  }
  if (new Set(changes.map(({ file }) => file)).size !== changes.length) throw new Error('Repeated list in write journal.');
  try {
    const remaining = [];
    for (const change of changes) {
      const target = join(root, change.file);
      await verifyJournalParent(root, target);
      if (!await recoverLocalStage(target)) return saved.length ? partial() : { status: 'busy' };
      const item = await inspectChange(root, change);
      if (item.state === 'saved') saved.push(item.file);
      else if (item.state === 'conflict') return saved.length ? partial() : { status: 'conflict' };
      else remaining.push(item);
    }
    if (remaining.length && (await relatedConflicts(root, unchangedLists)).length) {
      return saved.length ? partial() : { status: 'conflict' };
    }
    const undo: UndoStep[] = [];
    if (!saved.length && tool !== 'calendar_transfer' && remaining.every(({ file }) => undoableFile.safeParse(file).success)) {
      for (const { file, current, next } of remaining) {
        const before = current?.bytes.toString('utf8') ?? null;
        if (before !== null && !current?.bytes.equals(Buffer.from(before))) break;
        undo.push({ kind: 'list', file: undoableFile.parse(file), before, after: fileRevision(next) });
      }
    }
    for (const { file, target, current, next, snapshot } of remaining) {
      const hadSaved = saved.length > 0;
      if (!await dependenciesMatch()) return hadSaved ? partial() : { status: 'conflict' };
      const status = await replaceLocalFile(target, current, next, snapshot, dependenciesMatch);
      if (status !== 'updated') return hadSaved ? partial() : { status };
      saved.push(file);
    }
    if (!await dependenciesMatch()) return partial();
    const receipt = { version: 2, kind: 'receipt', tool, fingerprint, report, occurrenceProof } as const;
    await savePrivateReceipt(root, basename(path), receipt);
    await saveJournal(root, path, receipt);
    if (undo.length && undo.length === changes.length) {
      const description = operationDescription(journal) ?? 'Change to ' + changes.map(({ file }) => file).join(', ');
      await rememberUndo(root, basename(path, '.json'), description, undo).catch(() => undefined);
    }
    return { status: 'updated', report };
  } catch {
    return { status: 'unconfirmed', saved, pending: pending() };
  }
}

async function readJournalTarget(root: string, target: string) {
  await verifyJournalParent(root, target);
  return readWritableList(target);
}

async function verifyJournalParent(root: string, target: string) {
  const parent = dirname(target);
  if (parent !== root && relative(parent, await realpath(parent))) throw new Error('Unsafe checklist directory.');
}

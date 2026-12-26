import { isStrongEtag } from '@plaindo/dav-core';
import { collectionFiles, contextsFile, parseRecord } from '@plaindo/gtdtxt-core';
import type { OccurrenceProof } from '@plaindo/gtdtxt-core';
import { z } from 'zod';

import type { WebDavWriteTarget } from './collection-selection.js';
import type { CollectionWrite } from './collection-write.js';
import { refusalReason, refusedWrite } from './dav-write-refusal.js';
import { collectionState } from './private-collection-state.js';
import { fileRevision } from './replace-local-file.js';
import { assertWebDavUndoAvailable, clearWebDavUndo, rememberWebDavUndo, webDavUndoBlock } from './webdav-undo.js';
import type { WebDavUndoStep } from './webdav-undo.js';
import type { WriteIdentity } from './write-journal.js';

const resource = z.enum([...collectionFiles, contextsFile]);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const etag = z.string().refine(isStrongEtag);
const snapshot = z.strictObject({ hash: digest, etag }).nullable();
const guard = z.strictObject({ file: resource, before: snapshot });
const change = guard.extend({ after: z.string(), original: z.string().nullable().optional() });
const proof = z.strictObject({ archived: z.string(), next: z.array(z.string()).min(1) });
const proofIndex = z.strictObject({ version: z.literal(1), receipts: z.array(digest) });
const pendingIndex = z.strictObject({ version: z.literal(1), requestIds: z.array(z.uuid()) });
const writePlan = z.strictObject({
  endpoint: z.string(), account: z.string(), settingsRevision: z.uuid().nullable(), preview: z.string(),
  changes: z.array(change), guards: z.array(guard), occurrenceProof: proof.optional(),
}).refine(({ changes, guards }) => {
  const resources = [...changes, ...guards];
  const files = new Set(resources.map(({ file }) => file));
  return files.size === resources.length && collectionFiles.every((file) => files.has(file));
});

export type WebDavWritePlan = z.infer<typeof writePlan>;
export type WebDavJournalResult =
  | { status: 'updated'; report: Record<string, unknown> }
  | { status: 'busy' | 'conflict' | 'request_conflict' }
  | { status: 'refused'; message: string }
  | { status: 'partial' | 'unconfirmed'; saved: string[]; pending: string[]; message?: string };

export type WebDavPendingSummary = {
  requestId: string;
  tool: string;
  description?: string;
  files: { file: string; state: 'saved' | 'pending' | 'conflict' | 'busy' | 'unreadable' }[];
  relatedConflicts: string[];
  status: 'ready' | 'conflict' | 'busy' | 'unreadable';
};

const journal = z.strictObject({
  version: z.literal(1), tool: z.string(), fingerprint: digest, plan: writePlan,
  report: z.record(z.string(), z.unknown()), confirmed: z.int().nonnegative(), attempting: z.boolean(),
  status: z.enum(['pending', 'rejected', 'updated', 'dismissed']),
}).refine(({ confirmed, attempting, status, plan }) => confirmed <= plan.changes.length &&
  (!attempting || (status === 'pending' && confirmed < plan.changes.length)) &&
  (status !== 'updated' || confirmed === plan.changes.length));

type Journal = z.infer<typeof journal>;
type Snapshot = Awaited<ReturnType<WebDavWriteTarget['storage']['get']>>;
type Store = NonNullable<Awaited<ReturnType<typeof collectionState>>>;

export class WebDavWritePreparationError extends Error {
  constructor(readonly code: 'WEBDAV_WRITE_CHANGED' | 'WEBDAV_VERSION_REQUIRED', message: string) {
    super(message);
  }
}

function exactBefore(current: Snapshot, before: z.infer<typeof snapshot>) {
  return before === null ? current === undefined : current?.etag === before.etag && fileRevision(current.bytes) === before.hash;
}

function exactAfter(current: Snapshot, after: string) {
  return current !== undefined && fileRevision(current.bytes) === fileRevision(after);
}

function sameScope(target: WebDavWriteTarget, plan: WebDavWritePlan) {
  return target.active() && target.endpoint === plan.endpoint && target.account === plan.account;
}

function sameTarget(target: WebDavWriteTarget, plan: WebDavWritePlan) {
  return sameScope(target, plan) && target.revision === plan.settingsRevision;
}

export async function prepareWebDavWrite(target: WebDavWriteTarget, plan: CollectionWrite, preview: string): Promise<WebDavWritePlan> {
  const { endpoint, account, revision: settingsRevision } = target;
  if (settingsRevision === undefined) {
    throw new WebDavWritePreparationError('WEBDAV_WRITE_CHANGED', 'The selected WebDAV collection changed.');
  }
  const files: z.infer<typeof resource>[] = [...collectionFiles];
  if (plan.catalog) files.push(contextsFile);
  const results = await Promise.all(files.map(async (file) => {
    const expected = file === contextsFile ? plan.catalog?.before ?? null : plan.before[file];
    const current = await target.storage.get(file);
    if (expected === null ? current !== undefined : fileRevision(current?.bytes ?? '') !== fileRevision(expected)) {
      throw new WebDavWritePreparationError('WEBDAV_WRITE_CHANGED', `The WebDAV resource ${file} changed while preparing the preview.`);
    }
    if (!current) return [file, null] as const;
    if (!isStrongEtag(current.etag)) {
      throw new WebDavWritePreparationError('WEBDAV_VERSION_REQUIRED', `The WebDAV server must provide a strong ETag for ${file}.`);
    }
    return [file, { hash: fileRevision(current.bytes), etag: current.etag }] as const;
  }));
  const snapshots = new Map(results);
  const order: z.infer<typeof resource>[] = [...plan.order];
  if (plan.catalog) order.push(contextsFile);
  if (new Set(order).size !== order.length || order.some((file) => !snapshots.has(file)) ||
      collectionFiles.some((file) => plan.before[file] !== plan.after[file] && !order.includes(file))) {
    throw new Error('Invalid WebDAV write order.');
  }
  const prepared = writePlan.parse({
    endpoint, account, settingsRevision, preview,
    changes: order.map((file) => ({ file, before: snapshots.get(file) ?? null,
      original: !snapshots.get(file) ? null : file === contextsFile ? plan.catalog!.before : plan.before[file],
      after: file === contextsFile ? plan.catalog!.after : plan.after[file] })),
    guards: results.filter(([file]) => !order.includes(file)).map(([file, before]) => ({ file, before })),
    ...(plan.occurrenceProof && { occurrenceProof: plan.occurrenceProof }),
  });
  if (!sameTarget(target, prepared)) throw new WebDavWritePreparationError('WEBDAV_WRITE_CHANGED', 'The selected WebDAV collection changed.');
  return prepared;
}

function incomplete(state: Journal, status: 'partial' | 'unconfirmed') {
  return { status, saved: state.plan.changes.slice(0, state.confirmed).map(({ file }) => file),
    pending: state.plan.changes.slice(state.confirmed).map(({ file }) => file) };
}

function conflict(state: Journal): WebDavJournalResult {
  return state.confirmed ? incomplete(state, 'partial') : { status: 'conflict' };
}

function pendingStore(root: string, target: WebDavWriteTarget, create: boolean) {
  const scope = fileRevision(JSON.stringify([target.endpoint, target.account]));
  return collectionState(root, 'webdav-pending-' + scope, create);
}

async function indexedRequests(index: Store | undefined) {
  const stored = await index?.read();
  return stored === undefined ? [] : pendingIndex.parse(stored).requestIds;
}

async function markIndexed(root: string, target: WebDavWriteTarget, requestId: string, pending: boolean) {
  const index = await pendingStore(root, target, pending);
  const unlock = await index?.lock();
  if (!index || !unlock) throw new Error('The WebDAV pending index is unavailable.');
  try {
    const requestIds = new Set(await indexedRequests(index));
    if (pending === requestIds.has(requestId)) return;
    if (pending) requestIds.add(requestId);
    else requestIds.delete(requestId);
    await index.save({ version: 1, requestIds: [...requestIds] });
  } finally {
    await unlock();
  }
}

function receiptKey(target: WebDavWriteTarget, requestId: string) {
  return fileRevision(JSON.stringify([target.endpoint, target.account, requestId]));
}

function receiptStore(root: string, target: WebDavWriteTarget, requestId: string, create: boolean) {
  return collectionState(root, 'webdav-write-' + receiptKey(target, requestId), create);
}

async function readEntry(store: Store | undefined) {
  const raw = await store?.read();
  return raw === undefined ? undefined : journal.parse(raw);
}

function terminal(state: Journal) {
  return state.status === 'updated' || state.status === 'dismissed' || (state.status === 'rejected' && state.confirmed === 0);
}

function summaryDescription(state: Journal) {
  const { record, from, to, kind } = state.report;
  if (typeof record === 'string') return parseRecord(record)?.description.slice(0, 160);
  if (state.tool === 'rename_tag' && typeof from === 'string' && typeof to === 'string') {
    const prefix = kind === 'context' ? '@' : '+';
    return `${prefix}${from} → ${prefix}${to}`.slice(0, 160);
  }
}

async function inspectEntry(target: WebDavWriteTarget, requestId: string, state: Journal) {
  const { changes, guards } = state.plan;
  const observations = await Promise.all([...changes, ...guards].map(async ({ file }) => {
    try { return { current: await target.storage.get(file), failed: false } as const; }
    catch { return { current: undefined, failed: true } as const; }
  }));
  const files: WebDavPendingSummary['files'] = changes.map(({ file, before, after }, index) => {
    const { current, failed } = observations[index];
    if (failed) return { file, state: 'unreadable' };
    if (index < state.confirmed) return { file, state: exactAfter(current, after) ? 'saved' : 'conflict' };
    if (state.attempting && index === state.confirmed) {
      if (exactAfter(current, after)) return { file, state: 'saved' };
    }
    return { file, state: exactBefore(current, before) ? 'pending' : 'conflict' };
  });
  const relatedConflicts = guards.filter(({ before }, index) => {
    const { current, failed } = observations[changes.length + index];
    return failed || !exactBefore(current, before);
  }).map(({ file }) => file);
  const description = summaryDescription(state);
  const summary: WebDavPendingSummary = {
    requestId, tool: state.tool, ...(description ? { description } : {}), files, relatedConflicts,
    status: !sameScope(target, state.plan) || target.revision === undefined || observations.some(({ failed }) => failed) ||
      files.some(({ state }) => state === 'unreadable') ? 'unreadable' :
      relatedConflicts.length > 0 || files.some(({ state }) => state === 'conflict') ? 'conflict' : 'ready',
  };
  const revisions = observations.map(({ current, failed }) => failed ? false : current
    ? [fileRevision(current.bytes), current.etag ?? null] : null);
  return { summary, revision: fileRevision(JSON.stringify([state, target.revision, requestId, revisions])) };
}

export async function listPendingWebDavWrites(root: string, target: WebDavWriteTarget) {
  const operations: WebDavPendingSummary[] = [];
  const unreadable: string[] = [];
  const requestIds = await indexedRequests(await pendingStore(root, target, false));
  for (const requestId of [...new Set(requestIds)].sort()) {
    try {
      const state = await readEntry(await receiptStore(root, target, requestId, false));
      if (!state || !sameScope(target, state.plan)) unreadable.push(requestId);
      else if (!terminal(state)) operations.push((await inspectEntry(target, requestId, state)).summary);
    } catch { unreadable.push(requestId); }
  }
  return { operations, unreadable };
}

export async function inspectPendingWebDavWrite(root: string, target: WebDavWriteTarget, requestId: string) {
  requestId = z.uuid().parse(requestId).toLowerCase();
  const state = await readEntry(await receiptStore(root, target, requestId, false));
  if (!state || !sameScope(target, state.plan)) return { status: 'not_found' as const };
  if (state.status === 'updated') return { status: 'completed' as const };
  if (!(await indexedRequests(await pendingStore(root, target, false))).includes(requestId) || terminal(state)) {
    return { status: 'not_found' as const };
  }
  return { status: 'pending' as const, ...(await inspectEntry(target, requestId, state)) };
}

function occurrenceIndex(root: string, target: WebDavWriteTarget, archived: string, create: boolean) {
  const label = 'webdav-occurrence-' + fileRevision(JSON.stringify([target.endpoint, target.account, archived]));
  return collectionState(root, label, create);
}

async function indexOccurrence(root: string, target: WebDavWriteTarget, archived: string, receipt: string) {
  const index = await occurrenceIndex(root, target, archived, true);
  const unlock = await index?.lock();
  if (!index || !unlock) throw new Error('The WebDAV occurrence index is unavailable.');
  try {
    const previous = await index.read();
    const receipts = previous === undefined ? [] : proofIndex.parse(previous).receipts;
    if (!receipts.includes(receipt)) await index.save({ version: 1, receipts: [...receipts, receipt] });
  } finally {
    await unlock();
  }
}

export async function savedWebDavOccurrenceProofs(root: string, target: WebDavWriteTarget, archived: string): Promise<OccurrenceProof[]> {
  if (!target.active()) return [];
  const index = await occurrenceIndex(root, target, archived, false);
  const contents = await index?.read();
  if (contents === undefined) return [];
  const unique = new Map<string, OccurrenceProof>();
  for (const receipt of proofIndex.parse(contents).receipts) {
    const store = await collectionState(root, 'webdav-write-' + receipt, false);
    const entry = await store?.read();
    if (entry === undefined) continue;
    const { tool, plan, status } = journal.parse(entry);
    const occurrence = plan.occurrenceProof;
    if (status === 'updated' && tool === 'apply_record_lifecycle' && plan.account === target.account &&
        plan.endpoint === target.endpoint && occurrence?.archived === archived) {
      unique.set(JSON.stringify(occurrence.next), occurrence);
    }
  }
  return target.active() ? [...unique.values()] : [];
}

async function finish(root: string, store: Store, target: WebDavWriteTarget, state: Journal, requestId: string,
  expectedRevision?: string): Promise<WebDavJournalResult> {
  if (!sameScope(target, state.plan) || (expectedRevision === undefined && !sameTarget(target, state.plan))) return conflict(state);
  if (state.status === 'updated') return { status: 'updated', report: state.report };
  // A user can approve resuming a partial write again when every remaining resource still matches.
  if (state.status === 'dismissed' || state.status === 'rejected' && (expectedRevision === undefined || !state.confirmed)) return conflict(state);
  const unlockSettings = await target.lockSettings();
  if (!unlockSettings) return conflict(state);
  try {
    if (expectedRevision !== undefined) {
      const { revision, summary } = await inspectEntry(target, requestId, state);
      if (revision !== expectedRevision || !sameScope(target, state.plan) || target.revision === undefined) return conflict(state);
      if (summary.status === 'unreadable') return incomplete(state, 'unconfirmed');
      if (summary.status !== 'ready') return conflict(state);
      if (state.status === 'rejected') state = { ...state, status: 'pending' };
      if (state.plan.settingsRevision !== target.revision) {
        state = { ...state, plan: { ...state.plan, settingsRevision: target.revision } };
        await store.save(state);
      }
    }
    const { changes, guards } = state.plan;
    async function reject() {
      await store.save({ ...state, attempting: false, status: 'rejected' });
      if (!state.confirmed) await markIndexed(root, target, requestId, false).catch(() => undefined);
      return conflict(state);
    }
    let sent = false;
    while (true) {
      if (!sameTarget(target, state.plan)) return conflict(state);
      const current = await Promise.all([...changes, ...guards].map(({ file }) => target.storage.get(file)));
      if (!sameTarget(target, state.plan)) return conflict(state);
      const savedCount = state.confirmed;
      const versionsMatch = changes.slice(0, savedCount).every(({ after }, index) => exactAfter(current[index], after));
      const guardsMatch = guards.every(({ before }, index) => exactBefore(current[changes.length + index], before));
      if (state.attempting) {
        const attempted = changes[savedCount];
        if (exactAfter(current[savedCount], attempted.after)) {
          state = { ...state, confirmed: savedCount + 1, attempting: false };
        } else if (!sent && exactBefore(current[savedCount], attempted.before)) {
          // The approved version is still in place. Its ETag condition lets only one copy of this PUT succeed.
          state = { ...state, attempting: false };
        } else return incomplete(state, 'unconfirmed');
        await store.save(state);
      }
      if (!versionsMatch || !guardsMatch ||
          !changes.slice(state.confirmed).every(({ before }, index) => exactBefore(current[state.confirmed + index], before))) {
        return await reject();
      }
      const next = changes[state.confirmed];
      if (!next) {
        const undo: WebDavUndoStep[] = changes.flatMap(({ file, original, after }, index) => {
          const etag = current[index]?.etag;
          return original !== undefined && isStrongEtag(etag)
            ? [{ file, before: original, after: { hash: fileRevision(after), etag: etag! } }] : [];
        });
        if (undo.length === changes.length) await rememberWebDavUndo(root, target, requestId, state.plan.preview, undo);
        const occurrence = state.plan.occurrenceProof;
        // The index points to the receipt; readers ignore it until the receipt is completed.
        if (state.tool === 'apply_record_lifecycle' && occurrence) {
          await indexOccurrence(root, target, occurrence.archived, receiptKey(target, requestId));
        }
        await store.save({ ...state, status: 'updated' });
        await markIndexed(root, target, requestId, false).catch(() => undefined);
        return { status: 'updated', report: state.report };
      }
      await assertWebDavUndoAvailable(root, target);
      await clearWebDavUndo(root, target);
      state = { ...state, attempting: true };
      await store.save(state);
      if (!sameTarget(target, state.plan)) return await reject();
      const bytes = Buffer.from(next.after, 'utf8');
      sent = true;
      try {
        // DAV applies the condition to this resource; earlier resources were checked by GET.
        if (next.before) await target.storage.update(next.file, bytes, next.before.etag, 'text/plain; charset=utf-8');
        else await target.storage.create(next.file, bytes, 'text/plain; charset=utf-8');
      } catch (error) {
        const status = refusedWrite(error);
        if (status === undefined) return incomplete(state, 'unconfirmed');
        if (status === 412) {
          // An earlier PUT with a lost response may have arrived first.
          if (exactAfter(await target.storage.get(next.file), next.after)) continue;
          return await reject();
        }
        const message = refusalReason(status, next.file);
        if (!state.confirmed) {
          await reject();
          return { status: 'refused', message: message + ' Nothing was changed. Use a new request_id to try again.' };
        }
        state = { ...state, attempting: false };
        await store.save(state);
        return { ...incomplete(state, 'partial'), message: message + ' Use resume_pending_write to finish the approved change.' };
      }
    }
  } catch {
    return incomplete(state, 'unconfirmed');
  } finally {
    await unlockSettings();
  }
}

async function runWebDavWrite(root: string, target: WebDavWriteTarget, identity: WriteIdentity,
  approved?: WebDavWritePlan, report: Record<string, unknown> = {}): Promise<WebDavJournalResult | undefined> {
  const requestId = z.uuid().parse(identity.key).toLowerCase();
  const state = await receiptStore(root, target, requestId, approved !== undefined);
  if (!state) return;
  if (!approved && await state.read() === undefined) return;
  const unlock = await state.lock();
  if (!unlock) return { status: 'busy' };
  try {
    const saved = await readEntry(state);
    if (saved) {
      if (identity.tool !== saved.tool || identity.fingerprint !== saved.fingerprint ||
          (approved && fileRevision(JSON.stringify(approved)) !== fileRevision(JSON.stringify(saved.plan)))) {
        return { status: 'request_conflict' };
      }
      if (!terminal(saved) && !(await indexedRequests(await pendingStore(root, target, false))).includes(requestId)) {
        return incomplete(saved, 'unconfirmed');
      }
      return await finish(root, state, target, saved, requestId);
    }
    if (!approved) return;
    if (!sameTarget(target, approved)) return { status: 'conflict' };
    const blocked = await webDavUndoBlock(root, target);
    if (blocked) return { status: 'refused', message: blocked };
    const entry = journal.parse({ version: 1, tool: identity.tool, fingerprint: identity.fingerprint, plan: approved,
      report, confirmed: 0, attempting: false, status: 'pending' });
    await markIndexed(root, target, requestId, true);
    await state.save(entry);
    return await finish(root, state, target, entry, requestId);
  } finally {
    await unlock();
  }
}

export async function applyWebDavWrite(root: string, target: WebDavWriteTarget, identity: WriteIdentity,
  approved: WebDavWritePlan, report: Record<string, unknown>): Promise<WebDavJournalResult> {
  return (await runWebDavWrite(root, target, identity, approved, report)) ?? { status: 'conflict' };
}

export async function resumeWebDavWrite(root: string, target: WebDavWriteTarget, identity: WriteIdentity) {
  return runWebDavWrite(root, target, identity);
}

export async function resumePendingWebDavWrite(root: string, target: WebDavWriteTarget, requestId: string,
  expectedRevision: string): Promise<WebDavJournalResult | { status: 'completed' | 'not_found' }> {
  requestId = z.uuid().parse(requestId).toLowerCase();
  const store = await receiptStore(root, target, requestId, false);
  if (!store || await store.read() === undefined) return { status: 'not_found' };
  const unlock = await store.lock();
  if (!unlock) return { status: 'busy' };
  try {
    const state = await readEntry(store);
    if (!state || !sameScope(target, state.plan)) return { status: 'not_found' };
    if (state.status === 'updated') return { status: 'completed' };
    if (!(await indexedRequests(await pendingStore(root, target, false))).includes(requestId) || terminal(state)) {
      return { status: 'not_found' };
    }
    return await finish(root, store, target, state, requestId, expectedRevision);
  } finally {
    await unlock();
  }
}

/** Keeps the current WebDAV resources and stops tracking an unfinished write. */
export async function dismissPendingWebDavWrite(root: string, target: WebDavWriteTarget, requestId: string, expectedRevision: string) {
  requestId = z.uuid().parse(requestId).toLowerCase();
  const store = await receiptStore(root, target, requestId, false);
  const unlock = await store?.lock();
  if (!store || !unlock) return { status: 'busy' as const };
  try {
    const state = await readEntry(store);
    if (!state || !sameScope(target, state.plan) || terminal(state)) return { status: 'not_found' as const };
    if ((await inspectEntry(target, requestId, state)).revision !== expectedRevision) return { status: 'conflict' as const };
    await store.save({ ...state, attempting: false, status: 'dismissed' });
    await markIndexed(root, target, requestId, false);
    return { status: 'dismissed' as const };
  } finally {
    await unlock();
  }
}

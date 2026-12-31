import { isStrongEtag } from '@plaindo/dav-core';
import { matchesOpenXchangeWrite, readCalendarEvent, sameCalendarData, writeCalendarEvent } from '@plaindo/dav-core/events';
import { collectionFiles, contextsFile } from '@plaindo/gtdtxt-core';
import { z } from 'zod';

import { calendarEntries } from './calendar-accounts.js';
import type { CalendarState } from './calendar-accounts.js';
import type { WebDavWriteTarget } from './collection-selection.js';
import type { UndoStep } from './undo.js';
import { refusalReason, refusedWrite } from './dav-write-refusal.js';
import { collectionState } from './private-collection-state.js';
import { fileRevision } from './replace-local-file.js';

const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const strongTag = z.string().refine(isStrongEtag);
const snapshot = z.strictObject({ hash: digest, etag: strongTag }).nullable();
const listStep = z.strictObject({ kind: z.literal('list').optional(), file: z.enum([...collectionFiles, contextsFile]), before: z.string().nullable(), after: snapshot });
const eventStep = z.strictObject({ kind: z.literal('event'), calendarId: z.string(), calendar: z.string(), url: z.string(),
  before: z.string().nullable(), after: z.strictObject({ data: z.string(), etag: strongTag }).nullable() });
const stepSchema = z.union([listStep, eventStep]);
const latestSchema = z.strictObject({
  id: z.uuid(), description: z.string(), steps: z.array(stepSchema).min(1),
  progress: z.array(snapshot), attempting: z.boolean(),
}).refine(({ steps, progress, attempting }) => {
  const files = new Set(steps.map((step) => step.kind === 'event' ? step.url : step.file));
  return files.size === steps.length && progress.length <= steps.length && (!attempting || progress.length < steps.length);
});
const undoSchema = z.strictObject({ version: z.literal(1), latest: latestSchema.nullable() });

type Latest = z.infer<typeof latestSchema>;
type Snapshot = z.infer<typeof snapshot>;
type Store = NonNullable<Awaited<ReturnType<typeof collectionState>>>;
type Step = z.infer<typeof stepSchema>;
type Inspection = { revision: Snapshot; initial: boolean; restored: boolean; restore: () => Promise<unknown> };

export type WebDavUndoStep = { kind?: 'list'; file: string; before: string | null; after: Snapshot } | z.infer<typeof eventStep>;
export type WebDavUndoResult = { status: 'undone' | 'changed' | 'busy' | 'conflict' | 'partial'; message: string };

function undoStore(root: string, target: WebDavWriteTarget, create: boolean) {
  const scope = fileRevision(JSON.stringify([target.endpoint, target.account]));
  return collectionState(root, 'webdav-latest-undo-' + scope, create);
}

async function load(store: Store | undefined) {
  const value = await store?.read();
  return value === undefined ? null : undoSchema.parse(value).latest;
}

const interrupted = 'Finish the interrupted WebDAV Undo with undo_last_change, or use its discard option to keep the current versions, before making another change.';

function isPending(latest: Latest | null) {
  return !!latest && (latest.attempting || latest.progress.length > 0);
}

function checkPending(latest: Latest | null) {
  if (isPending(latest)) throw new Error(interrupted);
}

function previewRevision(target: WebDavWriteTarget, latest: Latest) {
  return fileRevision(JSON.stringify([target.endpoint, target.account, target.revision, latest]));
}

export async function assertWebDavUndoAvailable(root: string, target: WebDavWriteTarget) {
  const store = await undoStore(root, target, true);
  if (!store) throw new Error('Private WebDAV Undo state is unavailable.');
  checkPending(await load(store));
}

export async function webDavUndoBlock(root: string, target: WebDavWriteTarget) {
  return isPending(await load(await undoStore(root, target, false))) ? interrupted : undefined;
}

/** Keeps the current versions and forgets the latest operation, including an interrupted Undo. */
export async function discardWebDavUndo(root: string, target: WebDavWriteTarget, revision: string) {
  const store = await undoStore(root, target, false);
  const release = await store?.lock();
  if (!store || !release) return false;
  try {
    const latest = await load(store);
    if (!latest || !target.active() || previewRevision(target, latest) !== revision) return false;
    await store.save({ version: 1, latest: null });
    return true;
  } finally { await release(); }
}

export async function clearWebDavUndo(root: string, target: WebDavWriteTarget) {
  const store = await undoStore(root, target, false);
  if (!store) return;
  const release = await store.lock();
  if (!release) throw new Error('Another WebDAV Undo is active.');
  try {
    const latest = await load(store);
    checkPending(latest);
    if (latest) await store.save({ version: 1, latest: null });
  } finally { await release(); }
}

export async function rememberWebDavUndo(
  root: string, target: WebDavWriteTarget, id: string, description: string, steps: WebDavUndoStep[],
) {
  const changed = steps.filter((step) => step.before === null ? step.after !== null
    : step.kind === 'event' ? step.before !== step.after?.data : fileRevision(step.before) !== step.after?.hash);
  if (!changed.length) return;
  if (!target.active() || target.revision === undefined) throw new Error('The active WebDAV collection changed.');
  const store = await undoStore(root, target, true);
  if (!store) throw new Error('Private WebDAV Undo state is unavailable.');
  const release = await store.lock();
  if (!release) throw new Error('Another WebDAV Undo is active.');
  try {
    const latest = await load(store);
    if (latest?.id === id) return;
    checkPending(latest);
    await store.save(undoSchema.parse({ version: 1, latest: {
      id, description, steps: changed.reverse(), progress: [], attempting: false,
    } }));
  } finally { await release(); }
}

/** Records a verified calendar change as the latest one. An older change is never offered in its place. */
export async function recordCalendarUndo(root: string, target: WebDavWriteTarget | undefined, id: string, description: string, steps: UndoStep[]) {
  if (!target) return false;
  try {
    await rememberWebDavUndo(root, target, id, description, steps.flatMap((step) => step.kind === 'event' ? [step] : []));
    return (await latestWebDavUndo(root, target))?.id === id;
  } catch {
    await clearWebDavUndo(root, target).catch(() => undefined);
    return false;
  }
}

export async function latestWebDavUndo(root: string, target: WebDavWriteTarget) {
  const latest = await load(await undoStore(root, target, false));
  if (!latest || !target.active() || target.revision === undefined) return;
  return { id: latest.id, description: latest.description, revision: previewRevision(target, latest), files: latest.steps.map(describeStep),
    partial: latest.attempting || latest.progress.length > 0, includesCalendar: latest.steps.some(({ kind }) => kind === 'event') };
}

function describeStep(step: Step) {
  return step.kind === 'event' ? 'Calendar event' : step.file;
}

function sameSnapshot(first: Snapshot, second: Snapshot) {
  return first === null ? second === null : second !== null && first.hash === second.hash && first.etag === second.etag;
}

async function inspect(target: WebDavWriteTarget, step: Step, state?: CalendarState): Promise<Inspection> {
  if (step.kind === 'event') {
    const entry = state && calendarEntries(state).find(({ summary, calendar }) =>
      summary.id === step.calendarId && calendar.url === step.calendar && summary.writable && summary.active);
    if (!entry) throw new Error('Reconnect the original writable calendar before undoing this change.');
    const transport = entry.account.transport.events;
    const current = await readCalendarEvent(transport, step.calendar, step.url);
    const revision = current ? snapshot.parse({ hash: fileRevision(current.data), etag: current.etag }) : null;
    const data = current?.data ?? null;
    return {
      revision, initial: step.after === null ? current === null : current?.etag === step.after.etag && sameCalendarData(data, step.after.data),
      restored: sameCalendarData(data, step.before) || matchesOpenXchangeWrite(data, step.before),
      restore: () => writeCalendarEvent(transport, step.calendar, step.url, current, step.before),
    };
  }
  const entry = await target.storage.get(step.file);
  const revision = entry ? snapshot.parse({ hash: fileRevision(entry.bytes), etag: entry.etag }) : null;
  return {
    revision, initial: sameSnapshot(revision, step.after),
    restored: step.before === null ? revision === null : revision?.hash === fileRevision(step.before),
    async restore() {
      const type = 'text/plain; charset=utf-8';
      if (step.before === null && step.after) return target.storage.remove(step.file, step.after.etag);
      if (step.before !== null && step.after) return target.storage.update(step.file, Buffer.from(step.before, 'utf8'), step.after.etag, type);
      if (step.before !== null) return target.storage.create(step.file, Buffer.from(step.before, 'utf8'), type);
    },
  };
}

function blocked(latest: Latest, message: string): WebDavUndoResult {
  return { status: latest.attempting || latest.progress.length > 0 ? 'partial' : 'conflict', message };
}

export async function applyWebDavUndo(root: string, target: WebDavWriteTarget, revision: string, state?: CalendarState): Promise<WebDavUndoResult> {
  const changed: WebDavUndoResult = { status: 'changed', message: 'The WebDAV collection or the latest operation has changed. Review Undo again.' };
  if (target.revision === undefined || !target.active()) return changed;
  const releaseSettings = await target.lockSettings();
  if (!releaseSettings) return changed;
  try {
    const store = await undoStore(root, target, false);
    if (!store) return changed;
    const release = await store.lock();
    if (!release) return { status: 'busy', message: 'Another WebDAV Undo is in progress.' };
    try {
      const latest = await load(store);
      if (!latest || previewRevision(target, latest) !== revision || !target.active()) return changed;
      const save = () => store.save({ version: 1, latest });
      try {
        // Check the whole approved set before every step. Later writes depend on earlier restorations.
        let sent = false;
        while (true) {
          const current = await Promise.all(latest.steps.map((step) => inspect(target, step, state)));
          if (!target.active()) return blocked(latest, 'The selected WebDAV collection changed.');
          for (const [index, step] of latest.steps.entries()) {
            if (index < latest.progress.length) {
              if (!current[index].restored || !sameSnapshot(current[index].revision, latest.progress[index])) {
                return blocked(latest, `The restored ${describeStep(step)} changed before Undo finished.`);
              }
            } else if (index === latest.progress.length && latest.attempting) {
              // An unchanged original version makes the same conditional request safe to send again.
              if (!current[index].restored && (sent || !current[index].initial)) return blocked(latest, `Could not verify restoration of ${describeStep(step)}. Review the item before retrying.`);
            } else if (!current[index].initial) {
              return blocked(latest, `${describeStep(step)} changed after the original operation. The newer version was kept.`);
            }
          }
          const index = latest.progress.length;
          const step = latest.steps[index];
          if (!step) {
            await store.save({ version: 1, latest: null });
            return { status: 'undone', message: 'The previous versions were restored and verified.' };
          }
          if (latest.attempting && current[index].restored) {
            latest.progress.push(current[index].revision);
            latest.attempting = false;
            sent = false;
            await save();
            continue;
          }
          latest.attempting = true;
          await save();
          if (!target.active()) {
            latest.attempting = false;
            await save();
            return blocked(latest, 'The selected WebDAV collection changed.');
          }
          sent = true;
          try {
            await current[index].restore();
          } catch (error) {
            const status = refusedWrite(error);
            if (status !== undefined && !(status === 412 && (await inspect(target, step, state)).restored)) {
              latest.attempting = false;
              await save();
              return blocked(latest, status === 412 ? `The provider rejected the conditional restoration of ${describeStep(step)}.`
                : refusalReason(status, describeStep(step)));
            }
            // An unknown response is confirmed by the next GET. This call never sends the mutation twice.
          }
        }
      } catch {
        return blocked(latest, 'Could not verify the WebDAV resources for Undo. Review the files before retrying.');
      }
    } finally { await release(); }
  } finally { await releaseSettings(); }
}

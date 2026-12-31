import { isStrongEtag } from '@plaindo/dav-core';
import { readCalendarEvent, sameCalendarData } from '@plaindo/dav-core/events';
import { confirmCalendarDestination, matchesTransferDestination, removeVerifiedCalendarSource } from '@plaindo/gtdtxt-dav';

import { calendarEntries } from './calendar-accounts.js';
import type { CalendarState } from './calendar-accounts.js';
import type { CalendarTransfer } from './calendar-transfer-journal.js';
import type { WebDavWriteTarget } from './collection-selection.js';
import { refusalReason, refusedWrite } from './dav-write-refusal.js';
import { fileRevision } from './replace-local-file.js';
import { assertWebDavUndoAvailable, clearWebDavUndo, rememberWebDavUndo } from './webdav-undo.js';
import type { WebDavUndoStep } from './webdav-undo.js';

export type CalendarRef = Extract<CalendarTransfer, { direction: 'event_to_event' }>['source'];
type TaskTransfer = Exclude<CalendarTransfer, { direction: 'event_to_event' }>;
export type WebDavPlan = NonNullable<TaskTransfer['webDav']>;

export function matchesScope(scope: Pick<WebDavPlan, 'endpoint' | 'account'> | undefined, target?: WebDavWriteTarget) {
  return scope ? scope.endpoint === target?.endpoint && scope.account === target.account : !target;
}

export function writableCalendar(state: CalendarState, id?: string) {
  const entry = calendarEntries(state).find(({ summary }) => summary.id === id && summary.active && summary.writable);
  if (!entry) throw new Error('Choose a specific active calendar with write access.');
  return entry;
}

export function matchingCalendar(state: CalendarState, reference: CalendarRef) {
  const entry = writableCalendar(state, reference.id);
  if (entry.account.id !== reference.accountId || entry.calendar.url !== reference.calendar) {
    throw new Error('The saved calendar connection changed. Reconnect it to continue.');
  }
  return entry.account.transport.events;
}

export function eventStillMatches(current: Awaited<ReturnType<typeof readCalendarEvent>>, ref: CalendarRef) {
  return current && ref.etag && current.etag === ref.etag && sameCalendarData(current.data, ref.data);
}

export async function finishWebDavTransfer(
  root: string, state: CalendarState, transfer: TaskTransfer, plan: WebDavPlan,
  target: WebDavWriteTarget, mark: () => Promise<void>, save: () => Promise<void>,
) {
  if (!target.active() || !matchesScope(plan, target) || target.revision !== plan.settingsRevision) {
    throw new Error('The saved WebDAV connection changed. Review the transfer before continuing.');
  }
  const release = await target.lockSettings();
  if (!release) throw new Error('The WebDAV connection is busy or changed. Review the transfer before continuing.');
  try {
    await assertWebDavUndoAvailable(root, target);
    const ref = transfer.direction === 'task_to_event' ? transfer.source : transfer.destination;
    const active = () => {
      if (!target.active()) throw new Error('The active WebDAV collection changed.');
    };
    const isBefore = (current: Awaited<ReturnType<typeof target.storage.get>>) => ref.before === null
      ? current === undefined : !!current && current.etag === plan.beforeTag && fileRevision(current.bytes) === ref.revision;
    const assertAfter = async () => {
      const current = await target.storage.get(ref.file);
      if (!current || !isStrongEtag(current.etag) || fileRevision(current.bytes) !== fileRevision(plan.after) ||
        (plan.afterTag !== undefined && plan.afterTag !== current.etag)) {
        throw new Error('Could not verify the exact WebDAV result. The transfer needs review.');
      }
      return current.etag;
    };
    async function apply(verifyPeer: () => Promise<void>) {
      // An interrupted write can be sent again while the approved version is still in place.
      if (plan.phase === 'attempting' && isBefore(await target.storage.get(ref.file))) plan.phase = 'ready';
      if (plan.phase === 'ready') {
        if (!isBefore(await target.storage.get(ref.file))) throw new Error('The WebDAV list changed after approval.');
        await clearWebDavUndo(root, target);
        await verifyPeer();
        active();
        plan.phase = 'attempting';
        await save();
        active();
        try {
          const bytes = Buffer.from(plan.after, 'utf8');
          if (plan.beforeTag === null) await target.storage.create(ref.file, bytes, 'text/plain; charset=utf-8');
          else await target.storage.update(ref.file, bytes, plan.beforeTag, 'text/plain; charset=utf-8');
        } catch (error) {
          const status = refusedWrite(error);
          const arrived = status === 412 ? await target.storage.get(ref.file) : undefined;
          if (status !== undefined && (!arrived || fileRevision(arrived.bytes) !== fileRevision(plan.after))) {
            plan.phase = 'ready';
            await save();
            throw new Error(status === 412 ? 'WebDAV did not apply the approved write. Review the resource before retrying.'
              : refusalReason(status, ref.file) + ' Continue this transfer with the same request_id.');
          }
          // A lost response is reconciled by reading the approved bytes. This call never repeats the PUT.
        }
      }
      const etag = await assertAfter();
      if (plan.phase !== 'saved') {
        plan.phase = 'saved';
        plan.afterTag = etag;
        await save();
      }
    }
    async function recordUndo(event: CalendarRef, fromEvent: boolean) {
      try {
        const latest = await readCalendarEvent(matchingCalendar(state, event), event.calendar, event.url);
        const etag = await assertAfter();
        if (fromEvent ? latest !== null : !latest || latest.etag !== transfer.destinationTag ||
          !matchesTransferDestination(latest, event)) return false;
        const listStep: WebDavUndoStep = { file: ref.file, before: ref.before, after: { hash: fileRevision(plan.after), etag } };
        const calendarStep: WebDavUndoStep = { kind: 'event', calendarId: event.id, calendar: event.calendar, url: event.url,
          before: fromEvent ? event.data : null, after: latest?.etag ? { data: latest.data, etag: latest.etag } : null };
        await rememberWebDavUndo(root, target, transfer.id, transfer.preview,
          fromEvent ? [listStep, calendarStep] : [calendarStep, listStep]);
        return true;
      } catch {
        // The transfer was verified. An Undo receipt is optional when its versions can no longer be proved.
        return false;
      }
    }

    if (transfer.direction === 'task_to_event') {
      const { destination } = transfer;
      const calendar = matchingCalendar(state, destination);
      const readDestination = () => readCalendarEvent(calendar, destination.calendar, destination.url);
      const current = await readDestination();
      if (!current && transfer.status === 'destination_saved') throw new Error('The verified destination event is missing. The task was kept.');
      if (!current && !isBefore(await target.storage.get(ref.file))) throw new Error('The WebDAV task list changed. The task was kept.');
      if (!current) await clearWebDavUndo(root, target);
      active();
      const event = await confirmCalendarDestination(calendar, destination, transfer.id, current);
      if (!isStrongEtag(event.etag) || transfer.destinationTag && event.etag !== transfer.destinationTag) {
        throw new Error('The destination event changed or lacks a strong ETag. The task was kept.');
      }
      if (transfer.status === 'prepared') {
        transfer.destinationTag = event.etag;
        await mark();
      }
      const verifyDestination = async () => {
        const latest = await readDestination();
        if (!latest || latest.etag !== transfer.destinationTag || !matchesTransferDestination(latest, destination)) {
          throw new Error('The destination event changed. The task was kept.');
        }
      };
      await verifyDestination();
      await apply(verifyDestination);
      return await recordUndo(destination, false);
    }

    const { source } = transfer;
    const calendar = matchingCalendar(state, source);
    const readSource = () => readCalendarEvent(calendar, source.calendar, source.url);
    if (!isStrongEtag(source.etag)) throw new Error('The source event has no strong ETag.');
    const before = await readSource();
    if (before && !eventStillMatches(before, source)) throw new Error('The event changed. Its newer version was kept.');
    if (!before && transfer.status === 'prepared') throw new Error('The source event is no longer available.');
    await apply(async () => {
      if (!eventStillMatches(await readSource(), source)) throw new Error('The source event changed. The task was not written.');
    });
    if (transfer.status === 'prepared') await mark();
    const current = await readSource();
    await assertAfter();
    active();
    await removeVerifiedCalendarSource(calendar, source, source.etag, current);
    return await recordUndo(source, true);
  } finally { await release(); }
}

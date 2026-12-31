import { join } from 'node:path';

import { readCalendarEvent } from '@plaindo/dav-core/events';
import { deleteRecord, emptyCollection, saveRecord } from '@plaindo/gtdtxt-core';
import { appendLine } from '@plaindo/gtdtxt-core/writing/collectionEdits';
import {
  checkRemovedRecord, confirmCalendarDestination, matchesTransferDestination, removeVerifiedCalendarSource, transferableRecord,
} from '@plaindo/gtdtxt-dav';

import type { CalendarState } from './calendar-accounts.js';
import type { CalendarTransfer } from './calendar-transfer-journal.js';
import { eventStillMatches, finishWebDavTransfer, matchingCalendar } from './calendar-transfer-webdav.js';
import type { CalendarRef } from './calendar-transfer-webdav.js';
import type { SelectedCollection, WebDavWriteTarget } from './collection-selection.js';
import { applyCollectionWrite } from './collection-write.js';
import { fileRevision, readWritableList } from './replace-local-file.js';
import { loadTaskCollection } from './task-records.js';
import type { UndoStep } from './undo.js';
import { runWriteJournal, writeIdentity } from './write-journal.js';

export async function taskCollection(root: SelectedCollection) {
  const loaded = await loadTaskCollection(root);
  if (loaded.error !== null) throw new Error(loaded.error);
  return loaded.collection;
}

function transferredTaskText(ref: Extract<CalendarTransfer, { direction: 'event_to_task' }>['destination']) {
  // A journal can refer to an already-written record from an older GTD.txt schema.
  return appendLine(ref.before ?? '', ref.raw);
}

export async function transferUndoSteps(root: string, state: CalendarState, transfer: CalendarTransfer): Promise<UndoStep[]> {
  async function list(ref: Extract<CalendarTransfer, { direction: 'task_to_event' }>['source'], remove: boolean): Promise<UndoStep> {
    const snapshot = await readWritableList(join(root, ref.file));
    const before = { ...emptyCollection(), [ref.file]: ref.before ?? '' };
    const after = remove ? deleteRecord(before, transferableRecord(before, ref, true))[ref.file]
      : transferredTaskText(ref);
    if (!snapshot?.bytes.equals(Buffer.from(after))) throw new Error('The task list changed after the transfer was written.');
    return { kind: 'list', file: ref.file, before: ref.before, after: fileRevision(snapshot.bytes) };
  }
  async function event(ref: CalendarRef, before: string | null, expectedTag?: string): Promise<UndoStep> {
    const transport = matchingCalendar(state, ref);
    const current = await readCalendarEvent(transport, ref.calendar, ref.url);
    if (expectedTag ? !current || current.etag !== expectedTag || !matchesTransferDestination(current, ref) : current !== null) {
      throw new Error('A calendar changed while recording the verified transfer result.');
    }
    return { kind: 'event', calendarId: ref.id, calendar: ref.calendar, url: ref.url, before,
      after: current?.etag ? { data: current.data, etag: current.etag } : null };
  }
  if (transfer.direction === 'task_to_event') {
    return [await list(transfer.source, true), await event(transfer.destination, null, transfer.destinationTag)];
  }
  const source = await event(transfer.source, transfer.source.data);
  return [source, transfer.direction === 'event_to_task'
    ? await list(transfer.destination, false) : await event(transfer.destination, null, transfer.destinationTag)];
}

export async function finishTransfer(
  root: string, state: CalendarState, transfer: CalendarTransfer, mark: () => Promise<void>,
  target?: WebDavWriteTarget, save?: () => Promise<void>,
) {
  if (transfer.direction !== 'event_to_event' && transfer.webDav) {
    if (!target || !save) throw new Error('Reconnect the approved WebDAV collection before continuing.');
    return finishWebDavTransfer(root, state, transfer, transfer.webDav, target, mark, save);
  }
  const identity = writeIdentity('calendar_transfer', transfer.id, transfer.fingerprint);
  if (transfer.direction === 'task_to_event') {
    const { source, destination } = transfer;
    const transport = matchingCalendar(state, destination);
    const target = await readCalendarEvent(transport, destination.calendar, destination.url);
    if (!target && transfer.status === 'destination_saved') throw new Error('The verified destination event is missing. The task was kept.');
    if (!target) {
      const current = await taskCollection(root);
      if (fileRevision(current[source.file]) !== source.revision) throw new Error('The original task list changed.');
      transferableRecord(current, source, true);
    }
    const confirmed = await confirmCalendarDestination(transport, destination, transfer.id, target);
    if (!confirmed.etag || transfer.destinationTag && confirmed.etag !== transfer.destinationTag) {
      throw new Error('The destination event has no verifiable version or was changed.');
    }
    if (transfer.status === 'prepared') {
      transfer.destinationTag = confirmed.etag;
      await mark();
    }
    const latest = await readCalendarEvent(transport, destination.calendar, destination.url);
    if (!latest || latest.etag !== transfer.destinationTag || !matchesTransferDestination(latest, destination)) {
      throw new Error('The destination changed. The original task was kept.');
    }
    let result = await runWriteJournal(root, identity);
    if (!result) {
      const before = await taskCollection(root);
      if (fileRevision(before[source.file]) !== source.revision) throw new Error('The original task list changed. The task was kept.');
      const item = transferableRecord(before, source, true);
      const after = deleteRecord(before, item);
      result = await applyCollectionWrite(root, { before, after, order: [source.file] }, identity, { status: 'removed' });
    }
    if (result.status !== 'updated') throw new Error('The destination event exists. Verify the task list before continuing.');
    checkRemovedRecord((await taskCollection(root))[source.file], { record: source });
    return;
  }

  const { source } = transfer;
  const origin = matchingCalendar(state, source);
  const readOrigin = () => readCalendarEvent(origin, source.calendar, source.url);
  const current = await readOrigin();
  if (current && !eventStillMatches(current, source)) throw new Error('The source event changed. Its newer version was kept.');
  if (!current && transfer.status === 'prepared') throw new Error('The source event is no longer available.');
  if (!source.etag) throw new Error('The source event has no verified version.');
  if (transfer.direction === 'event_to_task') {
    const target = transfer.destination;
    if (transfer.status === 'prepared') {
      let result = await runWriteJournal(root, identity);
      if (!result) {
        const before = await taskCollection(root);
        if (fileRevision(before[target.file]) !== target.revision) throw new Error('The target task list changed.');
        const after = saveRecord(before, { destination: target.file, raw: target.raw });
        result = await applyCollectionWrite(root, { before, after, order: [target.file] }, identity, { status: 'created' });
      }
      if (result.status !== 'updated') throw new Error('The task write could not be verified. The source event was kept.');
    }
    const expected = Buffer.from(transferredTaskText(target));
    async function verifyDestination() {
      const snapshot = await readWritableList(join(root, target.file));
      if (!snapshot?.bytes.equals(expected)) {
        throw new Error('The destination task list changed after the transfer was prepared.');
      }
    }
    if (transfer.status === 'prepared') {
      await verifyDestination();
      await mark();
    }
    const latestSource = await readOrigin();
    await verifyDestination();
    return removeVerifiedCalendarSource(origin, source, source.etag, latestSource);
  } else {
    const target = transfer.destination;
    const transport = matchingCalendar(state, target);
    const saved = await readCalendarEvent(transport, target.calendar, target.url);
    if (!saved && transfer.status === 'destination_saved') throw new Error('The verified destination event is missing.');
    const confirmed = await confirmCalendarDestination(transport, target, transfer.id, saved);
    if (!confirmed.etag || transfer.destinationTag && confirmed.etag !== transfer.destinationTag) {
      throw new Error('The destination event changed or has no verifiable version.');
    }
    if (transfer.status === 'prepared') {
      transfer.destinationTag = confirmed.etag;
      await mark();
    }
    const latestSource = await readOrigin();
    const latest = await readCalendarEvent(transport, target.calendar, target.url);
    if (!latest || latest.etag !== transfer.destinationTag || !matchesTransferDestination(latest, target)) {
      throw new Error('The destination event changed. The source event was kept.');
    }
    return removeVerifiedCalendarSource(origin, source, source.etag, latestSource);
  }
}

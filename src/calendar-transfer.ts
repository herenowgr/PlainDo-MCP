import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { acceptedContent } from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';
import { isStrongEtag } from '@plaindo/dav-core';
import { calendarSearchEntries, isTransferableCalendarEvent, newCalendarEvent } from '@plaindo/dav-core/calendar';
import { calendarEventUrl, readCalendarEvent } from '@plaindo/dav-core/events';
import { canMoveCalendarEvent } from '@plaindo/dav-core/moves';
import {
  calendarFieldLoss, eventDraftForRecord, listDraftForEvent, matchingRecord, transferableRecord,
} from '@plaindo/gtdtxt-dav';
import { deleteRecord, indexIdentities, isCalendarDate, parseRecord, readRecords, saveRecord } from '@plaindo/gtdtxt-core';
import { newRecordId } from '@plaindo/gtdtxt-core/rules/relationships';
import { z } from 'zod';

import { requestApproval } from './approval.js';
import type { CalendarState } from './calendar-accounts.js';
import { calendarEndFromDuration } from './calendar-agenda.js';
import { readAllCalendarTransfers, readCalendarTransfers, withCalendarTransfers } from './calendar-transfer-journal.js';
import type { CalendarTransfer } from './calendar-transfer-journal.js';
import { finishTransfer, taskCollection, transferUndoSteps } from './calendar-transfer-local.js';
import { matchesScope, writableCalendar } from './calendar-transfer-webdav.js';
import type { WebDavPlan } from './calendar-transfer-webdav.js';
import { collectionDate, createCollectionDateFormatter } from './collection-date.js';
import type { CollectionSelection, SelectedCollection, WebDavWriteTarget } from './collection-selection.js';
import { readSelectedRecord, recordSource, oneLine } from './record-write-input.js';
import { fileRevision, readWritableList } from './replace-local-file.js';
import { toolError } from './tool-output.js';
import { assertUndoAvailable, rememberUndo } from './undo.js';
import { collectionRoot } from './verified-files.js';
import { assertWebDavUndoAvailable, recordCalendarUndo } from './webdav-undo.js';

export { finishTransfer } from './calendar-transfer-local.js';

const calendarId = z.string().regex(/^[a-f0-9]{64}$/u);
const day = z.string().refine(isCalendarDate, 'Use YYYY-MM-DD.');
const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u);
const sourceEvent = {
  calendarId,
  eventId: z.string().min(1).max(8192),
  etag: z.string().min(1).max(1024),
};
const transferChange = z.discriminatedUnion('direction', [
  z.strictObject({
    direction: z.literal('task_to_event'), source: recordSource, calendarId: calendarId.optional(),
    date: day, endDate: day.optional(), allDay: z.boolean(), start: clock.optional(), end: clock.optional(),
    durationMinutes: z.int().positive().max(525_600).optional(),
    timezone: z.string().max(80).optional(),
  }),
  z.strictObject({
    direction: z.literal('event_to_task'), ...sourceEvent,
    destination: z.enum(['inbox.txt', 'todo.txt', 'somedaymaybe.txt', 'reference.txt']),
    title: oneLine.trim().min(1).max(512).optional(),
  }),
  z.strictObject({ direction: z.literal('event_to_event'), ...sourceEvent, destination: calendarId }),
]);
const confirmation = z.object({ confirm: z.boolean().describe('Accept the displayed changes and any listed losses.') });
const status = z.enum(['preview', 'declined', 'pending', 'partial', 'completed']);
const report = z.object({ requestId: z.string(), status, preview: z.string().optional(), message: z.string().optional() });
type TransferReport = z.infer<typeof report>;

function webDavPlan(target: WebDavWriteTarget, beforeTag: string | null | undefined, after: string): WebDavPlan {
  if (!target.revision || beforeTag === undefined) throw new Error('Reconnect the WebDAV collection before moving tasks.');
  return { endpoint: target.endpoint, account: target.account, settingsRevision: target.revision,
    beforeTag, after, phase: 'ready' };
}

function remotePlan(transfer: CalendarTransfer) {
  return 'webDav' in transfer ? transfer.webDav : undefined;
}

async function snapshotList(root: string, file: string, revision: string, target?: WebDavWriteTarget) {
  const snapshot = target ? await target.storage.get(file) : await readWritableList(join(root, file));
  if (fileRevision(snapshot?.bytes ?? '') !== revision) throw new Error('The task list changed while preparing the transfer.');
  const before = snapshot ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(snapshot.bytes) : null;
  if (!target) return { before };
  const etag = snapshot && 'etag' in snapshot ? snapshot.etag : undefined;
  if (snapshot && !isStrongEtag(etag)) throw new Error('The WebDAV list has no strong ETag.');
  return { before, beforeTag: etag ?? null };
}

async function previewTransfer(
  root: string, state: CalendarState, change: z.infer<typeof transferChange>, id: string, fingerprint: string, timezone: string,
  active: SelectedCollection = root, webDav?: WebDavWriteTarget,
): Promise<CalendarTransfer> {
  const base = { id, fingerprint, status: 'prepared' as const };
  if (change.direction === 'task_to_event') {
    const collection = await taskCollection(active);
    const selected = readSelectedRecord(collection, change.source);
    const record = transferableRecord(collection, selected, true);
    const target = writableCalendar(state, change.calendarId ?? state.defaultCalendar ?? undefined);
    const zone = change.timezone ? createCollectionDateFormatter(change.timezone).resolvedOptions().timeZone : timezone;
    const draft = {
      ...eventDraftForRecord(record, change.date, target.calendar.url), date: change.date,
      endDate: change.endDate ?? change.date, allDay: change.allDay,
      start: change.start ?? '', end: change.end ?? '', zone,
    };
    if (change.durationMinutes !== undefined) {
      if (change.allDay || change.end || change.endDate || !change.start) {
        throw new Error('Use a duration with a timed start, or use an explicit end.');
      }
      Object.assign(draft, calendarEndFromDuration(change.date, change.start, zone, change.durationMinutes));
    }
    const data = newCalendarEvent(draft, id);
    const losses = calendarFieldLoss(record);
    if (record.record.metadata.some(({ key }) => key === 'id')) losses.push('The task ID will not carry over to the event.');
    const { before, beforeTag } = await snapshotList(root, selected.file, change.source.revision, webDav);
    const after = webDav ? deleteRecord(collection, record) : undefined;
    if (after && Object.keys(collection).some((file) => file !== selected.file &&
        collection[file as keyof typeof collection] !== after[file as keyof typeof collection])) {
      throw new Error('The transfer would also change a list outside the selected WebDAV resource.');
    }
    return {
      ...base, direction: change.direction,
      source: { file: selected.file, raw: selected.raw, revision: change.source.revision,
        before },
      ...(webDav && after ? { webDav: webDavPlan(webDav, beforeTag, after[selected.file]) } : {}),
      destination: {
        id: target.summary.id, accountId: target.account.id, calendar: target.calendar.url,
        url: calendarEventUrl(target.calendar.url, id), data,
      },
      preview: [
        `Move “${draft.title}” from ${selected.file}${webDav ? ' at ' + webDav.endpoint : ''} to ${target.summary.name} (${target.summary.account})?`,
        `${draft.date} to ${draft.endDate}, ${draft.allDay ? 'all day' : draft.start + ' to ' + draft.end + ' (' + zone + ')'}.`,
        `Keeps the title${draft.url ? ' and URL ' + draft.url : ''}. The original task will be removed after the event is verified.`,
        ...losses.map((loss) => 'Does not carry over: ' + loss),
      ].join('\n'),
    };
  }

  const origin = writableCalendar(state, change.calendarId);
  const [url] = change.eventId.split('\n');
  const event = await readCalendarEvent(origin.account.transport.events, origin.calendar.url, url);
  if (!event || event.etag !== change.etag) throw new Error('The source event changed. Preview the current version.');
  const occurrence = calendarSearchEntries(event).find(({ key }) => key === change.eventId);
  if (!occurrence) throw new Error('Select one current standalone event.');
  const source = { ...event, id: origin.summary.id, accountId: origin.account.id };
  const { draft, title } = occurrence;
  const timing = `${draft.date} to ${draft.endDate}, ${draft.allDay ? 'all day' : draft.start + ' to ' + draft.end + ' (' + draft.zone + ')'}`;
  if (change.direction === 'event_to_event') {
    if (!canMoveCalendarEvent(occurrence)) throw new Error('Only standalone editable events without invitations can move between calendars.');
    const target = writableCalendar(state, change.destination);
    if (target.calendar.url === origin.calendar.url) throw new Error('Choose a different destination calendar.');
    return {
      ...base, direction: change.direction, source,
      destination: {
        id: target.summary.id, accountId: target.account.id, calendar: target.calendar.url,
        url: calendarEventUrl(target.calendar.url, id), data: event.data,
      },
      preview: [
        `Move “${title}” from ${origin.summary.name} (${origin.summary.account}) to ${target.summary.name} (${target.summary.account})?`,
        timing, 'Keeps timing, notes, location, URL and reminders. Removes the original after verification.',
      ].join('\n'),
    };
  }
  if (!isTransferableCalendarEvent(occurrence)) {
    throw new Error('Only standalone editable events without reminders, invitations, or unsupported fields can become tasks.');
  }
  const collection = await taskCollection(active);
  const parsedTitle = change.title ? parseRecord(change.title) : undefined;
  if (change.title && (!parsedTitle || parsedTitle.description !== change.title || parsedTitle.status !== 'open' ||
    parsedTitle.contexts.length || parsedTitle.projects.length || parsedTitle.metadata.length || parsedTitle.priority || parsedTitle.creationDate)) {
    throw new Error('Use plain task title text without GTD.txt tags, dates, or metadata.');
  }
  const description = listDraftForEvent({ ...occurrence, title: change.title ?? occurrence.title });
  const { destination } = change;
  const destinationText = collection[destination];
  const raw = destination === 'todo.txt'
    ? `${description} id:${newRecordId(indexIdentities(readRecords(collection)).isReserved, destination)}`
    : description;
  if (matchingRecord(destinationText, { record: { file: destination, raw } })) {
    throw new Error('The destination list already contains this task. Choose a different title or list.');
  }
  const after = saveRecord(collection, { destination, raw });
  const revision = fileRevision(destinationText);
  const { before, beforeTag } = await snapshotList(root, destination, revision, webDav);
  return {
    ...base, direction: change.direction, source,
    destination: { file: destination, raw, revision, before },
    ...(webDav ? { webDav: webDavPlan(webDav, beforeTag, after[destination]) } : {}),
    preview: [
      `Move “${title}” from ${origin.summary.name} (${origin.summary.account}) to ${destination}${webDav ? ' at ' + webDav.endpoint : ''}?`,
      timing, `Task: ${raw}`,
      'Preserves calendar details as task text. The task has no scheduled time or due date. Removes the verified original event.',
    ].join('\n'),
  };
}

function sameSource(a: CalendarTransfer, b: CalendarTransfer) {
  return a.direction === 'task_to_event' ? b.direction === 'task_to_event' && a.source.file === b.source.file && a.source.raw === b.source.raw &&
    a.webDav?.endpoint === b.webDav?.endpoint && a.webDav?.account === b.webDav?.account
    : b.direction !== 'task_to_event' && a.source.accountId === b.source.accountId && a.source.url === b.source.url;
}

function reply(value: TransferReport) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }], structuredContent: value };
}

export function registerCalendarTransfers(server: McpServer, folder: string, getState: () => Promise<CalendarState>, formatter: Intl.DateTimeFormat,
  selection?: CollectionSelection) {
  const previews = new Map<string, { key: string; expiry: number; transfer: CalendarTransfer }>();
  const list = server.registerTool('list_calendar_transfers', {
    description: 'List interrupted calendar and task moves and their operation IDs.',
    inputSchema: z.strictObject({}),
    outputSchema: z.object({ operations: z.array(z.object({ requestId: z.string(), status, message: z.string() })) }),
    annotations: { readOnlyHint: true },
  }, async () => {
    try {
      const root = await collectionRoot(folder);
      const active = selection?.source() ?? folder;
      const target = selection?.writeTarget();
      const local = await readCalendarTransfers(root);
      const transfers = typeof active === 'string' ? local : [
        ...local.filter((item) => item.status !== 'completed' && item.direction === 'event_to_event'),
        ...(target ? await readCalendarTransfers(root, target) : []),
      ];
      const operations = transfers.filter((entry): entry is CalendarTransfer => entry.status !== 'completed').map((transfer) => ({
        requestId: transfer.id, status: transfer.status === 'prepared' ? 'pending' : 'partial', message: transfer.preview,
      }));
      return { content: [{ type: 'text' as const, text: JSON.stringify({ operations }) }], structuredContent: { operations } };
    } catch {
      return toolError('TRANSFER_JOURNAL_UNREADABLE', 'The private calendar transfer journal could not be read.');
    }
  });
  const transfer = server.registerTool('transfer_calendar_item', {
    description: 'Preview or perform a verified move between a GTD.txt task and CalDAV or between two CalDAV calendars. Ask for explicit approval of the preview and any losses. To continue a pending transfer, use its existing request ID without a new change.',
    inputSchema: z.strictObject({ request_id: z.uuid(), change: transferChange.optional(), preview_only: z.boolean().optional() }),
    outputSchema: report,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, async ({ request_id, change, preview_only: previewOnly }, context) => {
    const requestId = request_id.toLowerCase();
    try {
      const root = await collectionRoot(folder);
      const fingerprint = change ? fileRevision(JSON.stringify(change)) : undefined;
      const active = selection?.source() ?? folder;
      const target = selection?.writeTarget();
      const existing = (await readAllCalendarTransfers(root)).find(({ id }) => id === requestId);
      const direction = existing && existing.status !== 'completed' ? existing.direction : change?.direction;
      const scope = existing ? 'webDav' in existing ? existing.webDav : undefined : undefined;
      const movingTask = direction !== undefined && direction !== 'event_to_event';
      const selected = scope || movingTask && typeof active !== 'string' ? target : undefined;
      if (scope && !matchesScope(scope, selected) || movingTask && typeof active !== 'string' && !selected) {
        return toolError('WEBDAV_RECONNECT_REQUIRED', 'Reconnect the WebDAV collection for this transfer.');
      }
      if (existing && !scope && movingTask && typeof active !== 'string') throw new Error('Return to the local collection to continue this transfer.');
      if (existing && fingerprint && existing.fingerprint !== fingerprint) throw new Error('This request ID identifies another transfer.');
      if (existing?.status === 'completed') return reply({ requestId, status: 'completed' });
      if (existing && previewOnly) return reply({ requestId, status: 'preview', preview: existing.preview });
      const reapprove = scope !== undefined && scope.settingsRevision !== selected?.revision;
      let approved = existing;
      if (!approved || reapprove) {
        const keyFingerprint = approved?.fingerprint ?? fingerprint;
        if (!keyFingerprint) throw new Error('Provide a transfer to preview or an existing transfer ID.');
        for (const [id, preview] of previews) if (preview.expiry <= Date.now()) previews.delete(id);
        let preview = previews.get(requestId);
        if (preview && preview.transfer.fingerprint !== keyFingerprint) throw new Error('This request ID identifies another transfer.');
        if (preview && (!matchesScope(remotePlan(preview.transfer), selected) ||
            remotePlan(preview.transfer)?.settingsRevision !== selected?.revision)) {
          previews.delete(requestId);
          preview = undefined;
        }
        let pending = preview?.transfer;
        if (!pending) {
          if (approved && reapprove && selected?.revision && approved.direction !== 'event_to_event' && approved.webDav) {
            pending = { ...approved, webDav: { ...approved.webDav, settingsRevision: selected.revision } };
          } else if (change) {
            pending = await previewTransfer(root, await getState(), change, requestId, keyFingerprint,
              collectionDate(formatter).timezone, selected ? active : root, selected);
          } else throw new Error('Provide a transfer to preview or reconnect the original collection.');
        }
        if (previewOnly) return reply({ requestId, status: 'preview', preview: pending.preview });
        const concurrent = previews.get(requestId);
        if (concurrent && (!matchesScope(remotePlan(concurrent.transfer), selected) ||
            remotePlan(concurrent.transfer)?.settingsRevision !== selected?.revision || concurrent.transfer.fingerprint !== keyFingerprint)) {
          throw new Error('Another client changed the transfer preview. Review it again.');
        }
        preview = concurrent ?? preview;
        if (!preview && previews.size >= 256) throw new Error('Finish the other pending previews first.');
        preview ??= { key: randomUUID(), transfer: pending, expiry: Date.now() + 10 * 60_000 };
        previews.set(requestId, preview);
        if (!Object.hasOwn(context.mcpReq.inputResponses ?? {}, preview.key)) {
          const message = (reapprove ? 'Continue the approved transfer using the reconnected WebDAV account?\n\n' : '') + preview.transfer.preview;
          return requestApproval(server, context, preview.key, { message, requestedSchema: confirmation });
        }
        previews.delete(requestId);
        if (acceptedContent(context.mcpReq.inputResponses, preview.key, confirmation)?.confirm !== true) {
          return reply({ requestId, status: 'declined' });
        }
        approved = preview.transfer;
      }
      const undoTarget = typeof active === 'string' ? undefined : target;
      return await withCalendarTransfers(root, async (transfers, save) => {
        let job = transfers.find(({ id }) => id === requestId);
        if (job?.status === 'completed') return reply({ requestId, status: 'completed' });
        if (job && job.fingerprint !== approved.fingerprint) throw new Error('This request ID identifies another transfer.');
        if (job && job.direction !== 'event_to_event' && job.webDav) {
          const plan = remotePlan(approved);
          if (!plan || !matchesScope(job.webDav, selected) || plan.settingsRevision !== selected?.revision) {
            throw new Error('The saved WebDAV connection changed. Review the transfer before continuing.');
          }
          if (plan.settingsRevision !== job.webDav.settingsRevision) {
            if (!reapprove || job.webDav.settingsRevision !== scope?.settingsRevision) {
              throw new Error('Another client changed the transfer. Review it again.');
            }
            job.webDav.settingsRevision = plan.settingsRevision;
            await save(transfers);
          }
        }
        if (!job) {
          if (undoTarget) await assertWebDavUndoAvailable(root, undoTarget);
          else if (typeof active === 'string') await assertUndoAvailable(root);
          if (transfers.some((item) => item.status !== 'completed' && sameSource(item, approved))) {
            throw new Error('The source already has a pending transfer. Continue that operation.');
          }
          job = approved;
          transfers.push(job);
          await save(transfers);
        }
        const transfer = job;
        try {
          const state = await getState();
          let undoRecorded = await finishTransfer(root, state, transfer, async () => {
            transfer.status = 'destination_saved';
            await save(transfers);
          }, selected, () => save(transfers));
          const remote = remotePlan(transfer);
          if (!remote) {
            const undo = await transferUndoSteps(root, state, transfer);
            // WebDAV Undo reverses its steps, while these are already in restoration order.
            if (typeof active === 'string') await rememberUndo(root, transfer.id, transfer.preview, undo);
            else undoRecorded = await recordCalendarUndo(root, undoTarget, transfer.id, transfer.preview, undo.reverse());
          }
          transfers[transfers.indexOf(transfer)] = { id: transfer.id, fingerprint: transfer.fingerprint, status: 'completed',
            ...(remote ? { webDav: remote, verifiedTransfer: transfer } : {}) };
          await save(transfers);
          return reply({ requestId, status: 'completed', ...((remote || typeof active !== 'string') && !undoRecorded
            ? { message: 'Transfer completed. Undo versions could not be verified.' } : {}) });
        } catch (error) {
          return reply({
            requestId, status: transfer.status === 'prepared' ? 'pending' : 'partial',
            message: error instanceof Error ? error.message : 'The transfer could not be confirmed.',
          });
        }
      });
    } catch (error) {
      return toolError('TRANSFER_UNAVAILABLE', error instanceof Error ? error.message : 'Could not verify the transfer.');
    }
  });
  return [list, transfer];
}

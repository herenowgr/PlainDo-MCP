import { randomUUID } from 'node:crypto';

import { acceptedContent } from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';
import {
  calendarOccurrences, calendarSearchEntries, editCalendarEvent, emptyEventDraft, newCalendarEvent, offsetDays,
} from '@plaindo/dav-core/calendar';
import type { EventDraft, EventResource } from '@plaindo/dav-core/calendar';
import {
  calendarEventUrl, changeCalendarEvent, createCalendarEvent, matchesOpenXchangeWrite, readCalendarEvent, sameCalendarData,
} from '@plaindo/dav-core/events';
import type { EventTransport } from '@plaindo/dav-core/events';
import { isCalendarDate } from '@plaindo/gtdtxt-core';
import { z } from 'zod';

import { requestApproval } from './approval.js';
import { calendarEntries } from './calendar-accounts.js';
import type { CalendarState } from './calendar-accounts.js';
import { calendarAgenda, calendarEndFromDuration } from './calendar-agenda.js';
import { collectionDate, createCollectionDateFormatter } from './collection-date.js';
import { refusalReason, refusedWrite } from './dav-write-refusal.js';
import type { CollectionSelection } from './collection-selection.js';
import { toolError } from './tool-output.js';
import { assertUndoAvailable, rememberUndo } from './undo.js';
import type { UndoStep } from './undo.js';
import { collectionRoot } from './verified-files.js';
import { assertWebDavUndoAvailable, recordCalendarUndo } from './webdav-undo.js';

const date = z.string().refine(isCalendarDate, 'Use YYYY-MM-DD.');
const time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u);
const calendarId = z.string().regex(/^[a-f0-9]{64}$/u);
const fields = z.strictObject({
  title: z.string().trim().min(1).max(512),
  date,
  endDate: date.optional(),
  allDay: z.boolean(),
  start: time.optional(),
  end: time.optional(),
  durationMinutes: z.int().positive().max(525_600).optional(),
  timezone: z.string().max(80).optional(),
  location: z.string().max(2048).optional(),
  notes: z.string().max(16_384).optional(),
  url: z.string().max(2048).refine((value) => !value || URL.canParse(value) && /^https?:/iu.test(value), 'Use a web URL.').optional(),
  recurrence: z.strictObject({ frequency: z.enum(['daily', 'weekly', 'monthly', 'yearly']), interval: z.int().positive().max(2_147_483_647).optional() }).nullable().optional(),
  reminders: z.array(z.int().nonnegative().max(2_147_483_647)).max(3).optional()
    .describe('Minutes before start for up to three reminders. Use 0 for at start and an empty array to remove all reminders.'),
});
const selection = {
  calendarId,
  eventId: z.string().min(1).max(8192),
  etag: z.string().min(1).max(1024),
  occurrenceDate: date.optional().describe('Date shown on the agenda for the chosen instance.'),
  scope: z.enum(['instance', 'series']).optional(),
};
const input = z.strictObject({
  request_id: z.uuid().describe('Use the same UUID for the same operation when the outcome is uncertain.'),
  change: z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('create'), calendarId: calendarId.optional(), fields }),
    z.strictObject({ action: z.literal('edit'), ...selection, fields: fields.partial() }),
    z.strictObject({ action: z.literal('delete'), ...selection }),
  ]),
});
const confirmation = z.object({ confirm: z.boolean().describe('Apply exactly the displayed event change.') });
const resultSchema = z.object({
  status: z.enum(['saved', 'deleted', 'declined', 'unconfirmed', 'conflict', 'rejected']),
  requestId: z.string(), calendarId: z.string(), message: z.string().optional(), undoAvailable: z.boolean().optional(),
});
type Result = z.infer<typeof resultSchema>;
type Input = z.infer<typeof input>;
type Mutation = {
  transport: EventTransport;
  calendar: string;
  resource: EventResource | null;
  body: string | null;
  createId: string;
};
type Plan = Mutation & {
  calendarId: string;
  preview: string;
};

function draftFor(base: EventDraft, changed: Partial<z.infer<typeof fields>>, timezone: string): EventDraft {
  const { timezone: zone, recurrence, reminders, durationMinutes, ...patch } = changed;
  if (zone) createCollectionDateFormatter(zone);
  const durationDays = (Date.parse(base.endDate) - Date.parse(base.date)) / 86_400_000;
  const endDate = changed.endDate ?? (changed.date ? offsetDays(changed.date, durationDays) : base.endDate);
  const draft = {
    ...base, ...patch, endDate,
    zone: zone ?? (base.zone || timezone),
    repeat: recurrence === undefined ? base.repeat : recurrence
      ? 'FREQ=' + recurrence.frequency.toUpperCase() + ';INTERVAL=' + (recurrence.interval ?? 1)
      : '',
    alarm: reminders === undefined ? base.alarm : reminders.join(','),
  };
  if (durationMinutes !== undefined) {
    if (draft.allDay || changed.end || changed.endDate || !draft.start) {
      throw new Error('Use a duration with a timed start, or use an explicit end.');
    }
    return { ...draft, ...calendarEndFromDuration(draft.date, draft.start, draft.zone === 'floating' ? timezone : draft.zone, durationMinutes) };
  }
  return draft;
}

function describeEvent(draft: EventDraft) {
  const timing = draft.allDay ? 'all day, ' + draft.date + (draft.endDate !== draft.date ? ' through ' + draft.endDate : '')
    : draft.date + ' ' + draft.start + ' to ' + draft.endDate + ' ' + draft.end + ' (' + draft.zone + ')';
  return [draft.title + ' — ' + timing,
    draft.location && 'Location: ' + draft.location,
    draft.notes && 'Notes: ' + draft.notes,
    draft.url && 'URL: ' + draft.url,
    'Recurrence: ' + (draft.repeat || 'none'),
    'Reminders: ' + (draft.alarm === 'existing' ? 'preserve imported reminders' : draft.alarm ? draft.alarm + ' minutes before' : 'none'),
  ].filter(Boolean).join('\n');
}

async function prepare(state: CalendarState, change: Input['change'], requestId: string, timezone: string): Promise<Plan> {
  const id = change.calendarId ?? state.defaultCalendar;
  const entry = calendarEntries(state).find(({ summary }) => summary.active && summary.id === id);
  if (!entry?.summary.writable) throw new Error('Choose a specific active calendar with write access.');
  const { summary, calendar, account } = entry;
  const transport = account.transport.events;
  let resource: EventResource | null = null;
  let before: EventDraft | undefined;
  let after: EventDraft | undefined;
  let body: string | null;
  let scope: 'series' | 'instance' = 'series';
  if (change.action === 'create') {
    const base = { ...emptyEventDraft(change.fields.date, calendar.url), start: '', end: '', zone: timezone };
    after = draftFor(base, change.fields, timezone);
    body = newCalendarEvent(after, requestId);
  } else {
    const [url] = change.eventId.split('\n');
    resource = await readCalendarEvent(transport, calendar.url, url);
    if (!resource || resource.etag !== change.etag) throw new Error('The event changed. Read the calendar again and select the current version.');
    const candidates = change.occurrenceDate
      ? calendarOccurrences(resource, offsetDays(change.occurrenceDate, -2), offsetDays(change.occurrenceDate, 3))
      : calendarSearchEntries(resource);
    const occurrence = candidates.find(({ key }) => key === change.eventId);
    if (!occurrence?.writable) throw new Error('Choose one current, editable event or recurring occurrence.');
    if (occurrence.recurring && !change.scope) throw new Error('Specify whether the change applies to one occurrence or the whole series.');
    scope = change.scope ?? 'series';
    if (scope === 'instance' && !occurrence.recurrence) throw new Error('Choose a specific occurrence from the agenda.');
    if (scope === 'instance' && change.action === 'edit' && change.fields.recurrence !== undefined) {
      throw new Error('Apply recurrence changes to the whole series.');
    }
    before = scope === 'series' ? occurrence.series : occurrence.draft;
    if (change.action === 'edit') after = draftFor(before, change.fields, timezone);
    body = editCalendarEvent(occurrence, scope, after ?? null);
  }
  const preview = [
    `${change.action} ${scope === 'instance' ? 'one occurrence' : 'the event'} in ${summary.name} (${summary.account})?`,
    ...(before ? ['Before:\n' + describeEvent(before)] : []),
    ...(after ? ['After:\n' + describeEvent(after)] : []),
    ...(before?.repeat && scope === 'series' ? ['This affects the whole series. Changing its schedule can move exceptions. Removing recurrence removes later occurrences and exceptions.'] : []),
  ];
  const timingChanged = after && (!before || ['allDay', 'date', 'endDate', 'start', 'end', 'zone'].some((field) =>
    before?.[field as keyof EventDraft] !== after?.[field as keyof EventDraft]));
  if (after && timingChanged) {
    const eventZone = after.zone === 'floating' ? timezone : after.zone;
    const agenda = await calendarAgenda(state, after.date, eventZone, [summary.id], {
      start: after.allDay ? '00:00' : after.start,
      end: after.allDay ? '00:00' : after.end,
      endDate: after.allDay ? offsetDays(after.endDate, 1) : after.endDate,
    });
    const overlaps = agenda.events.filter(({ id, busy }) => busy && (!resource || !id.startsWith(resource.url + '\n')));
    if (overlaps.length) preview.push('Overlapping events:\n' + overlaps.map(({ title, start, end }) => `${title}, ${start} to ${end}`).join('\n'));
    if (agenda.unavailable.length) preview.push('Some events in the destination could not be read. Availability is uncertain.');
  }
  return {
    transport, calendar: calendar.url, resource, body, createId: requestId,
    calendarId: summary.id, preview: preview.join('\n\n'),
  };
}

async function confirmMutation(plan: Mutation) {
  const url = plan.resource?.url ?? calendarEventUrl(plan.calendar, plan.createId);
  const current = await readCalendarEvent(plan.transport, plan.calendar, url);
  return plan.body === null ? current === null : !!current &&
    (sameCalendarData(current.data, plan.body) || matchesOpenXchangeWrite(current.data, plan.body));
}

export async function executeCalendarMutation(plan: Mutation): Promise<Pick<Result, 'status' | 'message'>> {
  let refusal: number | undefined;
  try {
    if (plan.resource) await changeCalendarEvent(plan.transport, plan.resource, plan.body);
    else if (plan.body !== null) await createCalendarEvent(plan.transport, plan.calendar, plan.createId, plan.body);
  } catch (error) {
    refusal = refusedWrite(error);
  }
  try {
    if (await confirmMutation(plan)) return { status: plan.body === null ? 'deleted' : 'saved' };
  } catch { /* The remote result is still uncertain. */ }
  if (refusal === 412) return {
    status: 'conflict',
    message: 'CalDAV rejected the change because the event version no longer matches. Read the current event and use a new request to review the change.',
  };
  if (refusal !== undefined) return {
    status: 'rejected',
    message: refusal === 401 ? 'CalDAV rejected the credentials. Reconnect this account in local calendar settings.'
      : refusal === 403 ? 'CalDAV denied write access. Check the calendar permissions or choose another calendar.'
      : refusal === 404 ? 'CalDAV could not find the calendar or event. Refresh the calendar settings and read the event again.'
      : refusalReason(refusal, 'the event') + ' Use a new request to try again.',
  };
  return { status: 'unconfirmed', message: 'Could not verify the change. Read the event before starting a new request.' };
}

export function registerCalendarWrites(server: McpServer, folder: string, getState: () => Promise<CalendarState>, formatter: Intl.DateTimeFormat,
  selection?: CollectionSelection) {
  const plans = new Map<string, {
    signature: string; key: string; expiry: number; plan: Plan; result?: Promise<Result>;
  }>();
  const reply = (result: Result) => ({
    content: [{ type: 'text' as const, text: JSON.stringify(result) }],
    structuredContent: result,
    isError: ['unconfirmed', 'conflict', 'rejected'].includes(result.status),
  });
  server.registerTool('write_calendar_event', {
    description: 'Create, edit, or delete one event after the user approves the exact preview. Select a current event from today with its calendarId, id and ETag. Ask about ambiguous dates, times, destinations or recurrence scope. Reuse the request ID if the result is uncertain.',
    inputSchema: input, outputSchema: resultSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, async ({ request_id, change }, context) => {
    const requestId = request_id.toLowerCase();
    const signature = JSON.stringify(change);
    try {
      for (const [id, record] of plans) if (record.expiry <= Date.now()) plans.delete(id);
      let record = plans.get(requestId);
      if (record && record.signature !== signature) return toolError('REQUEST_ID_CONFLICT', 'This request ID identifies another calendar change.');
      if (record?.result) return reply(await record.result);
      if (!record) {
        const plan = await prepare(await getState(), change, requestId, collectionDate(formatter).timezone);
        const concurrent = plans.get(requestId);
        if (concurrent && concurrent.signature !== signature) return toolError('REQUEST_ID_CONFLICT', 'This request ID identifies another calendar change.');
        if (!concurrent && plans.size >= 256) return toolError('CALENDAR_WRITE_BUSY', 'Finish or dismiss the other calendar requests first.');
        record = concurrent ?? { signature, key: randomUUID(), expiry: Date.now() + 10 * 60_000, plan };
        plans.set(requestId, record);
      }
      const { key, plan } = record;
      if (!Object.hasOwn(context.mcpReq.inputResponses ?? {}, key)) {
        return requestApproval(server, context, key, { message: plan.preview, requestedSchema: confirmation });
      }
      if (acceptedContent(context.mcpReq.inputResponses, key, confirmation)?.confirm !== true) {
        plans.delete(requestId);
        return reply({ status: 'declined', requestId, calendarId: plan.calendarId });
      }
      const active = calendarEntries(await getState()).find(({ summary }) => summary.id === plan.calendarId && summary.active && summary.writable);
      if (!active || active.account.transport.events !== plan.transport) {
        plans.delete(requestId);
        return toolError('CALENDAR_CHANGED', 'The calendar connection changed after the preview. Read the calendar before trying again.');
      }
      record.result ??= (async () => {
        const root = await collectionRoot(folder);
        const webDav = selection !== undefined && typeof selection.source() !== 'string';
        const undoTarget = webDav ? selection.writeTarget() : undefined;
        if (undoTarget) await assertWebDavUndoAvailable(root, undoTarget);
        else if (!webDav) await assertUndoAvailable(root);
        const outcome = await executeCalendarMutation(plan);
        const result = { ...outcome, requestId, calendarId: plan.calendarId };
        if (outcome.status !== 'saved' && outcome.status !== 'deleted') return result;
        try {
          const url = plan.resource?.url ?? calendarEventUrl(plan.calendar, plan.createId);
          const after = await readCalendarEvent(plan.transport, plan.calendar, url);
          if (plan.body === null ? after !== null : !after?.etag ||
            !(sameCalendarData(after.data, plan.body) || matchesOpenXchangeWrite(after.data, plan.body))) {
            return { ...result, undoAvailable: false };
          }
          const steps: UndoStep[] = [{
            kind: 'event', calendarId: plan.calendarId, calendar: plan.calendar, url,
            before: plan.resource?.data ?? null, after: after?.etag ? { data: after.data, etag: after.etag } : null,
          }];
          if (webDav) return { ...result, undoAvailable: await recordCalendarUndo(root, undoTarget, requestId, plan.preview, steps) };
          await rememberUndo(root, requestId, plan.preview, steps);
          return { ...result, undoAvailable: true };
        } catch { return { ...result, undoAvailable: false }; }
      })();
      try { return reply(await record.result); }
      catch (error) {
        // Nothing was sent. Keep the approval usable after the blocking operation is resolved.
        record.result = undefined;
        throw error;
      }
    } catch (error) {
      return toolError('INVALID_CALENDAR_WRITE', error instanceof Error ? error.message : 'The calendar change could not be prepared.');
    }
  });
}

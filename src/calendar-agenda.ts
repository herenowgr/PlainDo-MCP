import { actionViews, recordDueDate } from '@plaindo/gtdtxt-core';
import { calendarInstant, calendarWallTime, collectCalendarFeed, offsetDays, parseCalendar } from '@plaindo/dav-core/calendar';
import type { CalendarOccurrence } from '@plaindo/dav-core/calendar';
import { CalDavError } from '@plaindo/dav-core/discovery';
import { fetchCalendarEvents } from '@plaindo/dav-core/events';

import { calendarEntries } from './calendar-accounts.js';
import type { CalendarState } from './calendar-accounts.js';
import { loadTaskRecords, taskRecord } from './task-records.js';
import type { CollectionSource } from './collection.js';

export function calendarEndFromDuration(date: string, start: string, timezone: string, minutes: number) {
  const first = calendarInstant(date, start, timezone);
  const end = calendarWallTime(new Date(first.getTime() + minutes * 60_000), timezone);
  return { endDate: end.slice(0, 10), end: end.slice(11, 16) };
}

function occurrenceInterval(event: CalendarOccurrence, timezone: string) {
  const draft = event.draft;
  if (event.allDay) return [
    calendarInstant(draft.date, '00:00', timezone),
    calendarInstant(offsetDays(draft.endDate, 1), '00:00', timezone),
  ];
  const zone = draft.zone === 'floating' ? timezone : draft.zone;
  const calendar = parseCalendar(event.source.data);
  return [
    calendarInstant(draft.date, draft.start, zone, calendar),
    calendarInstant(draft.endDate, draft.end, zone, calendar),
  ];
}

// iCalendar TRANSP: a transparent event is listed without blocking the time.
function blocksTime(event: CalendarOccurrence) {
  const instant = (value: unknown) => value instanceof Object && 'toJSDate' in value ? (value.toJSDate as () => Date)().getTime() : NaN;
  const components = parseCalendar(event.source.data).getAllSubcomponents('vevent')
    .filter((component) => component.getFirstPropertyValue('uid') === event.uid);
  const master = components.find((component) => !component.hasProperty('recurrence-id'));
  const at = event.recurrence ? instant(event.recurrence) : NaN;
  const exceptions = components.filter((component) => component.hasProperty('recurrence-id'))
    .map((component) => ({ component, start: instant(component.getFirstPropertyValue('recurrence-id')),
      following: component.getFirstProperty('recurrence-id')?.getParameter('range') === 'THISANDFUTURE' }))
    .sort((a, b) => b.start - a.start);
  const selected = exceptions.find(({ start }) => start === at) ?? exceptions.find(({ start, following }) => following && start < at);
  const component = selected?.component ?? master ?? components[0];
  return String(component?.getFirstPropertyValue('transp') ?? '').toUpperCase() !== 'TRANSPARENT';
}

export async function calendarAgenda(
  state: CalendarState, date: string, timezone: string, selected?: readonly string[],
  time = { start: '00:00', end: '00:00', endDate: offsetDays(date, 1) },
) {
  const active = calendarEntries(state).filter(({ summary }) => summary.active);
  if (selected?.some((id) => !active.some(({ summary }) => summary.id === id))) {
    throw new CalDavError('Choose an active calendar from list_calendars.');
  }
  const sources = active.filter(({ summary }) => !selected || selected.includes(summary.id));
  const start = calendarInstant(date, time.start, timezone);
  const end = calendarInstant(time.endDate, time.end, timezone);
  if (start >= end) throw new CalDavError('The interval end must be after its start.');
  const windows = await Promise.all(sources.map(async ({ account, calendar, summary }) => {
    try {
      const resources = await fetchCalendarEvents(account.transport.events, calendar.url);
      // Recurrence expansion uses the host day. Pad for every possible offset, then filter in the requested zone.
      const report = await collectCalendarFeed(resources, offsetDays(date, -2), offsetDays(time.endDate, 3), AbortSignal.timeout(15_000));
      if (!report) throw new CalDavError('Calendar event expansion timed out.');
      let incomplete = !!resources.incomplete?.length || report.invalid;
      const events = report.events.flatMap((event) => {
        try {
          const [eventStart, eventEnd] = occurrenceInterval(event, timezone);
          const overlaps = eventStart < end && (eventEnd > start || eventEnd.getTime() === eventStart.getTime() && eventStart >= start);
          if (!overlaps) return [];
          return [{
            id: event.key, uid: event.uid, recurrenceId: event.recurrence?.toString(),
            calendarId: summary.id, calendar: summary.name, account: summary.account, title: event.title,
            allDay: event.allDay, recurring: event.recurring, location: event.draft.location,
            notes: event.draft.notes, url: event.draft.url, reminders: event.reminders.map(({ minutes }) => minutes),
            recurrence: event.draft.repeat, writable: summary.writable && event.writable,
            start: event.allDay ? event.draft.date : calendarWallTime(eventStart, timezone),
            end: event.allDay ? event.draft.endDate : calendarWallTime(eventEnd, timezone),
            busy: blocksTime(event), etag: event.source.etag,
          }];
        } catch {
          incomplete = true;
          return [];
        }
      });
      return { events, unavailable: incomplete ? { ...summary, reason: 'Some calendar events could not be read.' } : null };
    } catch (error) {
      const reason = error instanceof CalDavError
        ? error.status === 403 ? 'CalDAV denied read access to this calendar.' : error.message
        : 'The calendar could not be read.';
      return { events: [], unavailable: { ...summary, reason } };
    }
  }));
  return {
    events: windows.flatMap(({ events }) => events).sort((a, b) => a.start.localeCompare(b.start)),
    unavailable: windows.flatMap(({ unavailable }) => unavailable ? [unavailable] : []),
    calendarsChecked: sources.length,
  };
}

export async function agendaTasks(folder: CollectionSource, date: string) {
  const result = await loadTaskRecords(folder);
  if (result.error !== null) return { taskError: result.error };
  const tasks = result.records.filter((row) => row.record.status === 'open' && row.file !== 'done.txt');
  const model = (row: typeof tasks[number]) => taskRecord(row, result.revisions[row.file]);
  return {
    due: tasks.filter((row) => recordDueDate(row) === date).map(model),
    overdue: tasks.filter((row) => (recordDueDate(row) ?? date) < date).map(model),
    inboxCount: tasks.filter(({ file }) => file === 'inbox.txt').length,
    nextActions: actionViews(result.records, date).next.map((row) => taskRecord(row, result.revisions[row.file], row)),
  };
}

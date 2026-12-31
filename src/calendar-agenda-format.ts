import type { agendaTasks, calendarAgenda } from './calendar-agenda.js';

type AgendaCalendarData = Awaited<ReturnType<typeof calendarAgenda>>;
type TodayReport = AgendaCalendarData & Awaited<ReturnType<typeof agendaTasks>> & {
  date: string;
  timezone: string;
};

function markdownText(value: string) {
  return value.replace(/[\r\n\u2028\u2029]+/gu, ' ')
    .replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;')
    .replace(/[\\`*_{}\[\]#|~=]/gu, '\\$&');
}

function eventTime(value: string, date: string) {
  return value.slice(0, 10) === date ? value.slice(11, 16) : value.slice(0, 16).replace('T', ' ');
}

export function formatToday(report: TodayReport) {
  const { date, timezone, events, unavailable, calendarsChecked } = report;
  const sections = [`## Agenda for ${date} · ${markdownText(timezone)}`];
  if (events.length) {
    const calendarIds = new Map<string, Set<string>>();
    for (const { calendar, calendarId } of events) {
      const ids = calendarIds.get(calendar) ?? new Set<string>();
      ids.add(calendarId);
      calendarIds.set(calendar, ids);
    }
    const ordered = [...events].sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.start.localeCompare(b.start));
    const rows = ordered.map(({ allDay, start, end, title, calendar, account }) => {
      const time = allDay ? 'All day' : `${eventTime(start, date)}–${eventTime(end, date)}`;
      const name = (calendarIds.get(calendar)?.size ?? 0) > 1 ? `${calendar} (${account})` : calendar;
      return `| ${time} | ${markdownText(title)} | ${markdownText(name)} |`;
    });
    sections.push(['| Time | Event | Calendar |', '| --- | --- | --- |', ...rows].join('\n'));
  } else if (calendarsChecked === 0) {
    sections.push('No active calendars to check.');
  } else if (unavailable.length === 0) {
    sections.push('No calendar events scheduled.');
  } else {
    sections.push('No events found in the results available.');
  }
  if (unavailable.length) {
    sections.push([
      '**Calendar results are incomplete.**',
      ...unavailable.map(({ name, account, reason }) =>
        `- ${markdownText(name)} (${markdownText(account)}) — ${markdownText(reason)}`),
    ].join('\n'));
  }

  if (report.taskError !== undefined) {
    sections.push('**Tasks could not be read.** ' + markdownText(report.taskError));
  } else {
    const groups = [
      ['Due today', report.due],
      ['Overdue', report.overdue],
      ['Next Actions', report.nextActions],
    ] as const;
    for (const [label, tasks] of groups) {
      if (tasks?.length) sections.push([`**${label}**`, ...tasks.map(({ description }) => '- ' + markdownText(description))].join('\n'));
    }
    if (report.inboxCount !== undefined) sections.push(`**Inbox** · ${report.inboxCount} ${report.inboxCount === 1 ? 'item' : 'items'}`);
  }
  return sections.join('\n\n');
}

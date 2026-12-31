import assert from 'node:assert/strict';
import { test } from 'node:test';

import { formatToday } from '../dist/calendar-agenda-format.js';

test('formats a compact agenda and preserves the meaning of partial results', () => {
  const report = formatToday({
    date: '2026-03-29', timezone: 'Europe/Athens', calendarsChecked: 3,
    events: [
      { calendarId: 'one', calendar: 'Work', account: 'Account A', title: 'Review | planning', start: '2026-03-29T11:00:00', end: '2026-03-29T11:30:00' },
      { calendarId: 'two', calendar: 'Work', account: 'Account B', title: 'Άδεια', allDay: true, start: '2026-03-29', end: '2026-03-29' },
      { calendarId: 'one', calendar: 'Work', account: 'Account A', title: '<On call>\nNight shift', start: '2026-03-29T23:00:00', end: '2026-03-30T01:00:00' },
    ],
    unavailable: [{ name: 'Private', account: 'Account C', reason: 'Reconnect this account.' }],
    due: [{ description: 'Send offer' }], overdue: [{ description: 'Pay bill' }],
    nextActions: [{ description: 'Call [Maria]' }], inboxCount: 1,
  });
  assert.equal(report, String.raw`## Agenda for 2026-03-29 · Europe/Athens

| Time | Event | Calendar |
| --- | --- | --- |
| All day | Άδεια | Work (Account B) |
| 11:00–11:30 | Review \| planning | Work (Account A) |
| 23:00–2026-03-30 01:00 | &lt;On call&gt; Night shift | Work (Account A) |

**Calendar results are incomplete.**
- Private (Account C) — Reconnect this account.

**Due today**
- Send offer

**Overdue**
- Pay bill

**Next Actions**
- Call \[Maria\]

**Inbox** · 1 item`);
});

test('distinguishes an empty schedule from calendars or tasks that could not be read', () => {
  const base = { date: '2026-03-29', timezone: 'Europe/Athens', events: [], unavailable: [], inboxCount: 0 };
  assert.match(formatToday({ ...base, calendarsChecked: 0 }), /No active calendars to check\./u);
  assert.match(formatToday({ ...base, calendarsChecked: 1 }), /No calendar events scheduled\./u);
  const incomplete = formatToday({
    ...base, calendarsChecked: 1,
    unavailable: [{ name: 'Work', account: 'Personal', reason: 'No read access.' }],
    taskError: 'The collection is unavailable.',
  });
  assert.match(incomplete, /No events found in the results available\./u);
  assert.match(incomplete, /Tasks could not be read/u);
  assert.doesNotMatch(incomplete, /No calendar events scheduled|Inbox/u);
});

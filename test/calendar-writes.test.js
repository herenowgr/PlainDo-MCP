import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { calendarSearchEntries } from '@plaindo/dav-core/calendar';

import { calendarEntries } from '../dist/calendar-accounts.js';
import { calendarAgenda } from '../dist/calendar-agenda.js';
import { calDavTransport } from '../dist/calendar-transport.js';
import { registerCalendarWrites } from '../dist/calendar-write.js';
import { createCollectionDateFormatter } from '../dist/collection-date.js';
import { registerUndo } from '../dist/undo.js';
import { latestWebDavUndo, rememberWebDavUndo } from '../dist/webdav-undo.js';
import { connectToCollection } from '../scripts/stdio-test-support.mjs';
import { testStorageBase } from '../scripts/test-storage.mjs';

const calendar = 'https://calendar.example.test/work/';

async function fixtureRoot(t) {
  const fixture = await mkdtemp(join(await testStorageBase(), 'PlainDo calendar writes '));
  const previous = process.env.PLAINDO_MCP_STATE_DIR;
  process.env.PLAINDO_MCP_STATE_DIR = join(fixture, 'Private');
  t.after(async () => {
    if (previous === undefined) delete process.env.PLAINDO_MCP_STATE_DIR;
    else process.env.PLAINDO_MCP_STATE_DIR = previous;
    await rm(fixture, { recursive: true, force: true });
  });
  await mkdir(join(fixture, 'Collection'));
  return realpath(join(fixture, 'Collection'));
}

function calendarServer(entries = []) {
  const resources = new Map(entries.map((data, index) => [`${calendar}${index}.ics`, { data, etag: `"entry-${index}"` }]));
  const server = { resources, refuse: undefined };
  let version = 0;
  const login = { endpoint: calendar, username: 'fixture', password: 'synthetic' };
  const transport = calDavTransport(login, async (input, init) => {
    const url = String(input);
    const headers = new Headers(init.headers);
    const current = resources.get(url);
    if (init.method === 'REPORT') {
      const responses = [...resources].map(([href, { data, etag }]) => `<d:response><d:href>${href}</d:href><d:propstat><d:prop>`
        + `<d:getetag>${etag.replaceAll('"', '&quot;')}</d:getetag><c:calendar-data>${data}</c:calendar-data>`
        + '</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>').join('');
      return new Response(`<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${responses}</d:multistatus>`,
        { status: 207, headers: { 'Content-Type': 'application/xml' } });
    }
    if (init.method === 'GET') return current ? new Response(current.data, { headers: { ETag: current.etag } }) : new Response(null, { status: 404 });
    if (server.refuse) return new Response(null, { status: server.refuse });
    if (current ? headers.get('If-Match') !== current.etag : headers.get('If-None-Match') !== '*') return new Response(null, { status: 412 });
    if (init.method === 'DELETE') resources.delete(url);
    else resources.set(url, { data: String(init.body), etag: `"written-${++version}"` });
    return new Response(null, { status: 204 });
  });
  server.state = { defaultCalendar: null, accounts: [{ id: randomUUID(), revision: randomUUID(), login, transport,
    calendars: [{ url: calendar, name: 'Work', access: 'writable', visible: true }] }] };
  server.id = calendarEntries(server.state)[0].summary.id;
  return server;
}

function registeredTools() {
  const tools = {};
  return { tools, server: {
    registerTool: (name, _definition, handler) => { tools[name] = handler; return { enabled: true }; },
    server: { getClientCapabilities: () => ({ elicitation: { form: {} } }) },
  } };
}

async function approve(handler, args) {
  const preview = await handler(args, { mcpReq: { inputResponses: {} } });
  const [key] = Object.keys(preview.inputRequests ?? {});
  if (!key) return preview;
  return handler(args, { mcpReq: { inputResponses: { [key]: { action: 'accept', content: { confirm: true } } } } });
}

test('Undo offers the latest calendar change while a WebDAV collection is active', async (t) => {
  const root = await fixtureRoot(t);
  const remote = calendarServer();
  const { tools, server } = registeredTools();
  const target = { endpoint: 'https://dav.example.test/gtd/', account: 'fixture', revision: randomUUID(), active: () => true,
    lockSettings: async () => async () => {}, storage: {} };
  const selection = { source: () => ({}), writeTarget: () => target };
  registerCalendarWrites(server, root, async () => remote.state, createCollectionDateFormatter('UTC'), selection);
  registerUndo(server, root, async () => remote.state, selection);
  await rememberWebDavUndo(root, target, randomUUID(), 'Older list change',
    [{ file: 'todo.txt', before: 'a', after: { hash: '0'.repeat(64), etag: '"older"' } }]);

  const created = await approve(tools.write_calendar_event, { request_id: randomUUID(), change: { action: 'create', calendarId: remote.id,
    fields: { title: 'Dentist', date: '2026-12-22', allDay: false, start: '10:00', end: '11:00' } } });
  assert.equal(created.structuredContent.status, 'saved', JSON.stringify(created));
  assert.equal(created.structuredContent.undoAvailable, true);
  const preview = await tools.undo_last_change({ preview_only: true }, { mcpReq: {} });
  assert.match(preview.structuredContent.message, /Dentist/u);
  assert.doesNotMatch(preview.structuredContent.message, /Older list change/u);

  const [[url, { data, etag }]] = remote.resources;
  const [occurrence] = calendarSearchEntries({ calendar, url, data, etag });
  remote.refuse = 423;
  const locked = await approve(tools.write_calendar_event, { request_id: randomUUID(), change: { action: 'edit', calendarId: remote.id,
    eventId: occurrence.key, etag, fields: { title: 'Changed' } } });
  assert.equal(locked.structuredContent.status, 'rejected');
  assert.match(locked.structuredContent.message, /locked/u);
  assert.match((await latestWebDavUndo(root, target)).description, /Dentist/u, 'a refused change keeps the previous Undo');
  remote.refuse = undefined;

  assert.equal((await approve(tools.undo_last_change, {})).structuredContent.status, 'undone');
  assert.equal(remote.resources.size, 0);

  await rememberWebDavUndo(root, target, randomUUID(), 'Later list change',
    [{ file: 'todo.txt', before: 'a', after: { hash: '0'.repeat(64), etag: '"later"' } }]);
  assert.equal((await approve(tools.undo_last_change, { discard: true })).structuredContent.status, 'discarded');
  assert.equal(await latestWebDavUndo(root, target), undefined);
});

test('events marked free are listed without blocking availability', async () => {
  const event = (uid, start, end, ...lines) => ['BEGIN:VEVENT', 'UID:' + uid, 'DTSTAMP:20261201T000000Z', 'DTSTART:' + start, 'DTEND:' + end,
    'SUMMARY:' + uid, ...lines, 'END:VEVENT'];
  const file = (...events) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//PlainDo Test//EN', ...events.flat(), 'END:VCALENDAR', ''].join('\r\n');
  const remote = calendarServer([
    file(event('free', '20261222T100000Z', '20261222T110000Z', 'TRANSP:TRANSPARENT')),
    file(event('opaque', '20261222T120000Z', '20261222T130000Z', 'TRANSP:OPAQUE')),
    file(event('default', '20261222T140000Z', '20261222T150000Z')),
    file(event('series', '20261222T160000Z', '20261222T170000Z', 'RRULE:FREQ=DAILY;COUNT=3', 'TRANSP:TRANSPARENT'),
      event('series', '20261223T160000Z', '20261223T170000Z', 'RECURRENCE-ID:20261223T160000Z')),
  ]);
  const busy = async (date, start, end) => (await calendarAgenda(remote.state, date, 'UTC', undefined, { start, end, endDate: date }))
    .events.map((entry) => [entry.uid, entry.busy]);
  assert.deepEqual(await busy('2026-12-22', '10:00', '11:00'), [['free', false]]);
  assert.deepEqual(await busy('2026-12-22', '12:00', '13:00'), [['opaque', true]]);
  assert.deepEqual(await busy('2026-12-22', '14:00', '15:00'), [['default', true]]);
  assert.deepEqual(await busy('2026-12-22', '16:00', '17:00'), [['series', false]]);
  assert.deepEqual(await busy('2026-12-23', '16:00', '17:00'), [['series', true]]);
  assert.deepEqual(await busy('2026-12-24', '16:00', '17:00'), [['series', false]]);
});

test('identical records without an ID can be completed or activated after a clear warning', { timeout: 20_000 }, async (t) => {
  const root = await fixtureRoot(t);
  await writeFile(join(root, 'todo.txt'), 'Drink water\nDrink water\n');
  await writeFile(join(root, 'inbox.txt'), 'Call Anna\n');
  await writeFile(join(root, 'ticklers.txt'), 'Call Anna t:2026-01-01\n');
  const prompts = [];
  const client = await connectToCollection(t, root, ({ params }) => {
    prompts.push(params.message);
    return { action: 'accept', content: { confirm: true } };
  }, [], process.env.PLAINDO_MCP_STATE_DIR);
  const lifecycle = (action) => client.callTool({ name: 'apply_record_lifecycle', arguments: { request_id: randomUUID(), action } });
  for (const repeated of [false, true]) {
    const { records } = (await client.callTool({ name: 'list_tasks', arguments: { list: 'todo' } })).structuredContent;
    const result = await lifecycle({ kind: 'complete', source: records[0].source });
    assert.equal(result.structuredContent.status, 'applied', JSON.stringify(result));
    assert.equal(/already contains an identical record/u.test(prompts.at(-1)), repeated);
  }
  const [first, second] = (await readFile(join(root, 'done.txt'), 'utf8')).trim().split(/\r?\n/u);
  assert.match(first, /Drink water/u);
  assert.equal(second, first);
  assert.equal((await lifecycle({ kind: 'activate_ticklers' })).structuredContent.status, 'applied');
  assert.equal((await readFile(join(root, 'inbox.txt'), 'utf8')).match(/Call Anna/gu).length, 2);
});

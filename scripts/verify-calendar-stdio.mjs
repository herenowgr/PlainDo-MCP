import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { unpackExtension } from '@anthropic-ai/mcpb';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import ICAL from 'ical.js';

import { systemCalendarCredentials } from '../dist/calendar-credential-store.js';
import { testStorageBase } from './test-storage.mjs';

const serverEntry = fileURLToPath(new URL('../dist/server.js', import.meta.url));
const xml = (value) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const multistatus = (body) => `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${body}</d:multistatus>`;
const success = (href, properties) => `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${properties}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
const calendarProperties = (name, privilege) =>
  `<d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>${name}</d:displayname>` +
  `<d:current-user-privilege-set><d:privilege><d:${privilege}/></d:privilege></d:current-user-privilege-set>`;

test('local HTTPS fixture exercises browser, calendar writes, both transfers, and Undo over STDIO', { timeout: 90_000 }, async (t) => {
  const parent = await testStorageBase();
  const fixtureDirectory = await mkdtemp(join(parent, 'PlainDo calendar test '));
  t.after(() => rm(fixtureDirectory, { recursive: true, force: true }));
  const folder = await mkdtemp(join(fixtureDirectory, 'Collection '));
  const privateState = await mkdtemp(join(fixtureDirectory, 'State '));
  const key = join(privateState, 'fixture.key');
  const certificate = join(privateState, 'fixture.pem');
  execFileSync(process.env.PLAINDO_TEST_OPENSSL || 'openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', key, '-out', certificate,
  ], { stdio: 'ignore' });
  const password = randomUUID();
  let auth = 'Basic ' + Buffer.from('fixture:' + password).toString('base64');
  let replacementAuth;
  const peerPassword = randomUUID();
  const peerAuth = 'Basic ' + Buffer.from('peer:' + peerPassword).toString('base64');
  const restrictedPassword = randomUUID();
  const restrictedAuth = 'Basic ' + Buffer.from('restricted:' + restrictedPassword).toString('base64');
  const resources = new Map();
  const peerEndpoint = '/peer/';
  const peerHome = '/peer/calendars/';
  const peerCalendar = peerHome + 'work/';
  const peerCalendars = new Map([[peerCalendar, 'Fixture'], [peerHome + 'personal/', 'Personal'], [peerHome + 'team/', 'Team']]);
  const writableCalendars = ['/calendar/', ...peerCalendars.keys()];
  const restrictedCalendar = '/restricted/';
  let rejectWrites = false;
  let afterPut = async () => {};
  let losePutResponse = false;
  let interruptDelete = false;
  let loseDeleteResponse = false;
  let version = 0;
  const tls = { key: await readFile(key), cert: await readFile(certificate) };
  let foreignRequests = 0;
  const secondOrigin = createServer(tls, (_req, res) => {
    foreignRequests++;
    res.writeHead(404).end();
  });
  secondOrigin.listen(0, '127.0.0.1');
  await once(secondOrigin, 'listening');
  t.after(() => { secondOrigin.close(); secondOrigin.closeAllConnections(); });
  const foreignCalendar = `https://127.0.0.1:${secondOrigin.address().port}/calendar/`;

  const fixture = createServer(tls, async (req, res) => {
    const expectedAuth = req.url?.startsWith(peerEndpoint) ? peerAuth : req.url === restrictedCalendar ? restrictedAuth : auth;
    if (req.headers.authorization !== expectedAuth && !(replacementAuth && expectedAuth === auth && req.headers.authorization === replacementAuth)) {
      res.writeHead(401).end();
      return;
    }
    if (req.method === 'PROPFIND' && req.url === '/redirect/') {
      res.writeHead(307, { Location: foreignCalendar }).end();
      return;
    }
    if (req.method === 'PROPFIND' && req.url === '/foreign-home/') {
      res.writeHead(207).end(multistatus(success(req.url, `<c:calendar-home-set><d:href>${foreignCalendar}</d:href></c:calendar-home-set>`)));
      return;
    }
    if (req.method === 'PROPFIND' && req.url === '/forbidden/') {
      res.writeHead(403).end();
      return;
    }
    if (req.method === 'PROPFIND' && req.url === '/empty/') {
      res.writeHead(207).end(multistatus(''));
      return;
    }
    if (req.method === 'PROPFIND' && req.url === '/calendar/') {
      res.writeHead(207).end(multistatus(success(req.url, calendarProperties('Fixture', 'write'))));
      return;
    }
    if (req.method === 'PROPFIND' && req.url === peerEndpoint) {
      res.writeHead(207).end(multistatus(success(peerEndpoint, `<c:calendar-home-set><d:href>${peerHome}</d:href></c:calendar-home-set>`)));
      return;
    }
    if (req.method === 'PROPFIND' && req.url === peerHome && req.headers.depth === '1') {
      res.writeHead(207).end(multistatus([...peerCalendars].map(([href, name]) =>
        success(href, calendarProperties(name, 'write'))).join('')));
      return;
    }
    if (req.method === 'PROPFIND' && req.url === restrictedCalendar) {
      res.writeHead(207).end(multistatus(success(restrictedCalendar, calendarProperties('Restricted fixture', 'read'))));
      return;
    }
    if (req.method === 'REPORT' && req.url === restrictedCalendar) {
      res.writeHead(403).end();
      return;
    }
    if (req.method === 'REPORT' && writableCalendars.includes(req.url)) {
      const entries = [...resources].filter(([href]) => href.startsWith(req.url));
      res.writeHead(207).end(multistatus(entries.map(([href, event]) => success(href,
        `<d:getetag>${event.etag}</d:getetag><c:calendar-data>${xml(event.body)}</c:calendar-data>`)).join('')));
      return;
    }
    if (!writableCalendars.some((calendar) => req.url?.startsWith(calendar))) { res.writeHead(404).end(); return; }
    const saved = resources.get(req.url);
    if (req.method === 'GET') {
      if (saved) res.writeHead(200, { ETag: saved.etag }).end(saved.body);
      else res.writeHead(404).end();
    } else if (req.method === 'PUT') {
      if (rejectWrites) { res.writeHead(403).end(); return; }
      if (req.headers['if-none-match'] === '*' ? saved : req.headers['if-match'] !== saved?.etag || !saved) {
        res.writeHead(412).end();
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const etag = '"' + ++version + '"';
      resources.set(req.url, { etag, body: Buffer.concat(chunks).toString('utf8') });
      await afterPut();
      if (losePutResponse) {
        losePutResponse = false;
        res.destroy();
      } else res.writeHead(saved ? 204 : 201, { ETag: etag }).end();
    } else if (req.method === 'DELETE') {
      if (!saved) res.writeHead(404).end();
      else if (req.headers['if-match'] !== saved.etag) res.writeHead(412).end();
      else if (interruptDelete) {
        interruptDelete = false;
        res.destroy();
      } else {
        resources.delete(req.url);
        if (loseDeleteResponse) {
          loseDeleteResponse = false;
          res.destroy();
        } else res.writeHead(204).end();
      }
    } else res.writeHead(405).end();
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  t.after(() => { fixture.close(); fixture.closeAllConnections(); });

  const endpoint = 'https://127.0.0.1:' + fixture.address().port + '/calendar/';
  let approve = () => true;
  let beforeApproval = () => {};
  const binary = process.env.PLAINDO_TEST_MCP_EXE;
  const bundle = process.env.PLAINDO_TEST_MCPB;
  const upgradeBinary = process.env.PLAINDO_TEST_MCP_UPGRADE_EXE;
  assert.ok(!(binary && bundle), 'Choose one packaged distribution per run.');
  assert.ok(!upgradeBinary || (binary && !bundle), 'An executable upgrade requires a starting executable.');
  const unpacked = join(privateState, 'Unpacked PlainDo extension');
  if (bundle) assert.ok(await unpackExtension({ mcpbPath: bundle, outputDir: unpacked, silent: true }));
  const entry = bundle ? join(unpacked, 'dist', 'server.js') : serverEntry;
  const desktopEnvironment = Object.fromEntries(['DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'XDG_DATA_HOME']
    .filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
  async function connect(executable = binary, trustFixture = true) {
    const connection = new Client({ name: 'calendar-acceptance', version: '1.0.0' }, { capabilities: { elicitation: { form: {}, url: {} } } });
    connection.setRequestHandler('elicitation/create', async ({ params }) => {
      assert.equal(params.mode, 'form', 'Calendar settings should return a link without a URL approval prompt.');
      beforeApproval(params.message);
      return approve() ? { action: 'accept', content: { confirm: true } } : { action: 'decline' };
    });
    await connection.connect(new StdioClientTransport({
      command: executable || process.execPath,
      args: [...(executable ? [] : [entry]), '--folder', folder, '--timezone', 'Europe/Athens'],
      env: { ...desktopEnvironment, NODE_EXTRA_CA_CERTS: trustFixture ? certificate : '', PLAINDO_MCP_STATE_DIR: privateState },
    }));
    return connection;
  }
  let client = await connect();
  t.after(() => client.close());
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  async function result(name, args) {
    const response = await call(name, args);
    assert.notEqual(response.isError, true, JSON.stringify(response.structuredContent));
    return response.structuredContent;
  }
  async function status(name, args, expected) {
    const response = await result(name, args);
    assert.equal(response.status, expected, JSON.stringify(response));
    return response;
  }
  const { verification, ...supportDetails } = await result('calendar_connection_help');
  assert.match(verification, /Test connection/u);
  assert.equal(supportDetails.protocol, 'CalDAV over HTTPS');
  assert.deepEqual(supportDetails.unsupported.map(({ provider }) => provider), ['Google Calendar', 'Outlook / Microsoft 365']);

  async function openSettings(args, connection = client) {
    const startup = await connection.callTool({ name: 'open_calendar_settings', arguments: args ?? {} });
    assert.equal(startup.structuredContent.status, 'link_ready');
    const link = new URL(startup.content.find(({ type }) => type === 'resource_link').uri);
    assert.equal(startup.structuredContent.url, link.href);
    assert.equal(link.hostname, '127.0.0.1');
    assert.deepEqual(startup.structuredContent.connection, supportDetails);
    const instructions = startup.content.find(({ type }) => type === 'text').text;
    assert.ok(instructions.includes('```text\n' + link.href + '\n```'));
    assert.match(instructions, /Direct sign-in is unavailable for Google Calendar and Outlook \/ Microsoft 365/u);
    return link;
  }
  async function openForm({ viaChat = false, connection = client } = {}) {
    const link = await openSettings(undefined, connection);
    if (viaChat) link.searchParams.set('utm_source', 'chatgpt.com');
    const page = await fetch(link);
    assert.equal(page.status, 200);
    let token = link.hash.slice(1);
    async function form(operation, values = {}, expected = 200) {
      const response = await fetch(link.origin + '/session', {
        method: 'POST',
        headers: { Origin: link.origin, 'Content-Type': 'application/json', 'X-PlainDo-Session': token },
        body: JSON.stringify({ operation, ...values }),
      });
      const body = await response.json();
      assert.equal(response.status, expected, body.message);
      return body;
    }
    const snapshot = await form('claim');
    token = snapshot.token;
    return { form, snapshot, origin: link.origin, page };
  }
  const untrusted = await connect(binary, false);
  try {
    const setup = await openForm({ connection: untrusted });
    const refused = await setup.form('test', { endpoint, username: 'fixture', password }, 400);
    assert.match(refused.message, /certificate could not be verified/u);
    await setup.form('cancel');
  } finally {
    await untrusted.close();
  }
  await status('calendar_setup_status', {}, 'idle');
  const previous = await openSettings({ provider: 'caldav' });
  for (const provider of ['google_calendar', 'microsoft_365']) {
    const unsupported = await call('open_calendar_settings', { provider });
    assert.equal(unsupported.isError, true);
    assert.equal(unsupported.structuredContent.code, 'CALENDAR_PROVIDER_UNSUPPORTED');
  }
  assert.equal((await fetch(previous.origin)).status, 200);
  const cancelled = await openForm();
  await assert.rejects(fetch(previous.origin));
  await status('calendar_setup_status', {}, 'open');
  await cancelled.form('cancel');
  await status('calendar_setup_status', {}, 'cancelled');
  const { form, origin, page: setupPage } = await openForm({ viaChat: true });
  assert.match(setupPage.headers.get('Content-Security-Policy'), /font-src 'self'/u);
  assert.match(await setupPage.text(), /<span>PlainDo<\/span>/u);
  for (const name of ['manrope-700.woff2', 'inter-latin-wght-normal.woff2', 'inter-greek-wght-normal.woff2']) {
    const font = await fetch(new URL('/' + name, origin));
    assert.equal(font.status, 200);
    assert.equal(font.headers.get('Content-Type'), 'font/woff2');
    assert.equal(Buffer.from(await font.arrayBuffer()).subarray(0, 4).toString('ascii'), 'wOF2');
  }
  assert.match((await form('test', { endpoint: endpoint.replace('https:', 'http:'), username: 'fixture', password }, 400)).message, /HTTPS/u);
  assert.match((await form('test', { endpoint, username: 'fixture', password: 'wrong-password' }, 400)).message, /username and password/u);
  for (const [path, message] of [
    ['/forbidden/', /does not have permission/u],
    ['/empty/', /No CalDAV calendar collection was found/u],
    ['/redirect/', /different origin/u],
    ['/foreign-home/', /No CalDAV calendar collection was found/u],
  ]) {
    const refused = await form('test', { endpoint: new URL(path, endpoint).href, username: 'fixture', password }, 400);
    assert.match(refused.message, message, path);
  }
  assert.equal(foreignRequests, 0, 'Neither a redirect nor a discovered URL may reach the second origin.');
  const tested = await form('test', { endpoint, username: 'fixture', password });
  assert.ok(!JSON.stringify(tested).includes(password));
  const calendarId = tested.accounts[0].calendars[0].id;
  const settings = await form('test', {
    endpoint: new URL(restrictedCalendar, endpoint).href, username: 'restricted', password: restrictedPassword,
  });
  const restrictedId = settings.accounts.flatMap(({ calendars }) => calendars).find(({ name }) => name === 'Restricted fixture').id;
  await form('default', { id: restrictedId }, 400);
  await form('default', { id: calendarId });
  const saved = await form('save');
  assert.match(saved.message, /You can close this page and return to your chat\./u);
  await status('calendar_setup_status', {}, 'saved');

  const today = async () => (await result('today', { date: '2026-03-29' })).events;
  await status('write_calendar_event', {
    request_id: randomUUID(), change: { action: 'create', fields: {
      title: 'Calendar standup', date: '2026-03-29', allDay: false, start: '11:00', durationMinutes: 30,
    } },
  }, 'saved');
  const [standup] = await today();
  assert.equal(standup.title, 'Calendar standup');
  beforeApproval = (preview) => assert.match(preview, /Overlapping events:[\s\S]*Calendar standup/u);
  approve = () => false;
  try {
    await status('write_calendar_event', {
      request_id: randomUUID(), change: { action: 'create', fields: {
        title: 'Overlapping draft', date: '2026-03-29', allDay: false, start: '11:15', durationMinutes: 30,
      } },
    }, 'declined');
    assert.equal(resources.size, 1);
  } finally { beforeApproval = () => {}; approve = () => true; }
  await status('transfer_calendar_item', {
    request_id: randomUUID(), change: {
      direction: 'event_to_task', calendarId, eventId: standup.id, etag: standup.etag, destination: 'todo.txt',
    },
  }, 'completed');
  assert.equal(resources.size, 0);
  assert.match(await readFile(join(folder, 'todo.txt'), 'utf8'), /Calendar standup.* id:t[0-9]+/u);
  await status('undo_last_change', { preview_only: true }, 'preview');
  await status('undo_last_change', {}, 'undone');
  assert.equal(resources.size, 1);
  await assert.rejects(readFile(join(folder, 'todo.txt')), { code: 'ENOENT' });
  await status('undo_last_change', {}, 'nothing_to_undo');

  for (const destination of ['inbox.txt', 'somedaymaybe.txt', 'reference.txt']) {
    const change = {
      direction: 'event_to_task', calendarId, eventId: standup.id, etag: (await today())[0].etag, destination,
    };
    const preview = await status('transfer_calendar_item', { request_id: randomUUID(), change, preview_only: true }, 'preview');
    const taskLine = preview.preview.match(/^Task: (.+)$/mu)?.[1];
    assert.ok(taskLine);
    await writeFile(join(folder, destination), taskLine + '\n');
    const duplicate = await call('transfer_calendar_item', { request_id: randomUUID(), change, preview_only: true });
    assert.equal(duplicate.structuredContent.code, 'TRANSFER_UNAVAILABLE');
    assert.match(duplicate.structuredContent.message, /already contains this task/u);
    assert.equal(resources.size, 1);
    await rm(join(folder, destination));
    await status('transfer_calendar_item', { request_id: randomUUID(), change }, 'completed');
    assert.equal(resources.size, 0);
    const taskText = await readFile(join(folder, destination), 'utf8');
    assert.match(taskText, /Calendar standup/u);
    assert.doesNotMatch(taskText, /\bid:/u);
    await status('undo_last_change', {}, 'undone');
    assert.equal(resources.size, 1);
    await assert.rejects(readFile(join(folder, destination)), { code: 'ENOENT' });
  }

  const todo = join(folder, 'todo.txt');
  const linked = 'Review the file path:D:/QA/Quarterly%20Notes%2520.txt\r\n';
  await writeFile(todo, linked);
  const linkedTask = (await result('list_tasks', { list: 'todo' })).records[0];
  const blockedTransfer = await call('transfer_calendar_item', {
    request_id: randomUUID(), preview_only: true, change: {
      direction: 'task_to_event', source: linkedTask.source, date: '2026-03-29', allDay: true,
    },
  });
  assert.equal(blockedTransfer.structuredContent.code, 'TRANSFER_UNAVAILABLE');
  assert.match(blockedTransfer.structuredContent.message, upgradeBinary
    ? /cannot keep external file or folder links|Remove list-only fields/u : /cannot keep external file or folder links/u);
  assert.equal(await readFile(todo, 'utf8'), linked);
  assert.equal(resources.size, 1);

  const original = 'Call the accountant @phone\r\nKeep this item\r\n';
  await writeFile(todo, original);
  const task = (await result('list_tasks', { list: 'todo' })).records[0];
  const change = {
    direction: 'task_to_event', source: task.source, date: '2026-03-29', allDay: false, start: '13:00', durationMinutes: 30,
  };
  await status('transfer_calendar_item', { request_id: randomUUID(), change, preview_only: true }, 'preview');
  assert.equal(await readFile(todo, 'utf8'), original);
  await status('transfer_calendar_item', { request_id: randomUUID(), change }, 'completed');
  assert.equal(resources.size, 2);
  assert.equal(await readFile(todo, 'utf8'), 'Keep this item\r\n');
  await status('undo_last_change', {}, 'undone');
  assert.equal(resources.size, 1);
  assert.equal(await readFile(todo, 'utf8'), original);

  await t.test('event fields, reminders, recurrence, and a competing CalDAV write', async () => {
    const write = (change) => status('write_calendar_event', { request_id: randomUUID(), change }, 'saved');
    const titledResource = (title) => [...resources].map(([href, value]) => ({
      href, value, event: new ICAL.Component(ICAL.parse(value.body)).getFirstSubcomponent('vevent'),
    })).find(({ event }) => event.getFirstPropertyValue('summary') === title);
    const reminders = (event) => event.getAllSubcomponents('valarm').map((alarm) =>
      alarm.getFirstPropertyValue('trigger').toSeconds() / -60);
    const fields = {
      title: 'Detailed meeting', date: '2026-03-30', allDay: false, start: '11:00', durationMinutes: 45,
      timezone: 'Europe/Athens', location: 'Room 21', notes: 'Bring the printed agenda',
      url: 'https://example.com/agenda', reminders: [0, 15, 2880], recurrence: { frequency: 'weekly', interval: 2 },
    };
    await write({ action: 'create', fields });
    const { href, event } = titledResource(fields.title);
    assert.equal(event.getFirstPropertyValue('location'), fields.location);
    assert.equal(event.getFirstPropertyValue('description'), fields.notes);
    assert.equal(event.getFirstPropertyValue('url'), fields.url);
    assert.equal(event.getFirstPropertyValue('rrule').freq, 'WEEKLY');
    assert.equal(event.getFirstPropertyValue('rrule').interval, 2);
    assert.deepEqual(reminders(event).map((value) => Math.abs(value)), fields.reminders);
    const eventsOn = async (date) => (await result('today', { date })).events;
    assert.ok((await eventsOn('2026-04-13')).some(({ title }) => title === fields.title));
    assert.ok(!(await eventsOn('2026-04-06')).some(({ title }) => title === fields.title));
    const current = async () => (await eventsOn(fields.date)).find(({ title }) => title === fields.title);
    const edit = async (patch) => {
      const { id, etag } = await current();
      return { action: 'edit', calendarId, eventId: id, etag, scope: 'series', occurrenceDate: fields.date, fields: patch };
    };
    await write(await edit({ location: 'Room 22' }));
    assert.deepEqual(reminders(titledResource(fields.title).event).map((value) => Math.abs(value)), fields.reminders);
    await write(await edit({ reminders: [] }));
    assert.deepEqual(reminders(titledResource(fields.title).event), []);

    const change = await edit({ location: 'Room 23' });
    let remote;
    beforeApproval = () => {
      const saved = resources.get(href);
      remote = { body: saved.body.replace('LOCATION:Room 22', 'LOCATION:Remote office'), etag: '"' + ++version + '"' };
      assert.notEqual(remote.body, saved.body);
      resources.set(href, remote);
    };
    try {
      const conflict = await call('write_calendar_event', { request_id: randomUUID(), change });
      assert.equal(conflict.isError, true);
      assert.equal(conflict.structuredContent.status, 'conflict');
      assert.match(conflict.structuredContent.message, /event version no longer matches/u);
      assert.deepEqual(resources.get(href), remote);
    } finally { beforeApproval = () => {}; }

    await write({ action: 'create', fields: { title: 'All-day fixture', date: '2026-04-02', allDay: true } });
    const allDay = titledResource('All-day fixture').event;
    assert.equal(allDay.getFirstPropertyValue('dtstart').isDate, true);
    assert.equal(allDay.getFirstPropertyValue('dtend').toString(), '2026-04-03');
    assert.ok((await eventsOn('2026-04-02')).some(({ title, allDay }) => title === 'All-day fixture' && allDay));

    const occurrenceDate = '2026-04-13';
    const occurrence = (await eventsOn(occurrenceDate)).find(({ title }) => title === fields.title);
    await write({
      action: 'edit', calendarId, eventId: occurrence.id, etag: occurrence.etag,
      scope: 'instance', occurrenceDate, fields: { title: 'One modified occurrence' },
    });
    assert.ok((await eventsOn(occurrenceDate)).some(({ title }) => title === 'One modified occurrence'));
    assert.ok((await eventsOn('2026-04-27')).some(({ title }) => title === fields.title));
    beforeApproval = (preview) => assert.match(preview, /Removing recurrence removes later occurrences and exceptions/u);
    try { await write(await edit({ recurrence: null })); }
    finally { beforeApproval = () => {}; }
    assert.ok(!(await eventsOn(occurrenceDate)).some(({ title }) => title === 'One modified occurrence'));
    assert.ok(!(await eventsOn('2026-04-27')).some(({ title }) => title === fields.title));

    for (const [frequency, nextDay] of [['daily', '2026-05-04'], ['monthly', '2026-07-02'], ['yearly', '2028-05-02']]) {
      const title = frequency + ' fixture';
      await write({
        action: 'create',
        fields: { title, date: '2026-05-02', allDay: true, recurrence: { frequency, interval: 2 } },
      });
      const rule = titledResource(title).event.getFirstPropertyValue('rrule');
      assert.equal(rule.freq, frequency.toUpperCase());
      assert.equal(rule.interval, 2);
      assert.ok((await eventsOn(nextDay)).some((item) => item.title === title));
    }

    for (const [frequency, nextDay] of [
      ['daily', '2026-06-11'], ['weekly', '2026-06-17'], ['monthly', '2026-07-10'], ['yearly', '2027-06-10'],
    ]) {
      const title = frequency + ' default interval';
      await write({ action: 'create', fields: { title, date: '2026-06-10', allDay: true, recurrence: { frequency } } });
      assert.equal(titledResource(title).event.getFirstPropertyValue('rrule').interval, 1);
      assert.ok((await eventsOn(nextDay)).some((item) => item.title === title));
    }

    await write(await edit({ reminders: [5, 10, 30] }));
    assert.deepEqual(reminders(titledResource(fields.title).event), [5, 10, 30]);
    await write(await edit({ reminders: [60, 173] }));
    await write(await edit({ start: '14:15', durationMinutes: 45 }));
    assert.equal(titledResource(fields.title).event.getFirstPropertyValue('dtstart').toString(), '2026-03-30T14:15:00');
    assert.deepEqual(reminders(titledResource(fields.title).event), [60, 173]);
    const saved = resources.get(href);
    for (const patch of [{ reminders: [0, 5, 10, 15] }, { recurrence: { frequency: 'weekly', interval: 0 } }]) {
      const invalid = await call('write_calendar_event', { request_id: randomUUID(), change: await edit(patch) });
      assert.equal(invalid.isError, true);
      assert.deepEqual(resources.get(href), saved);
    }

    const importedAlarm = 'BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER;RELATED=END:-PT5M\r\nDESCRIPTION:Imported end alert\r\nEND:VALARM\r\n';
    const imported = new ICAL.Component(ICAL.parse(saved.body));
    const importedEvent = imported.getFirstSubcomponent('vevent');
    importedEvent.addSubcomponent(new ICAL.Component(ICAL.parse(importedAlarm)));
    const importedRule = ICAL.Recur.fromString('FREQ=WEEKLY;COUNT=4;BYDAY=MO,WE');
    importedEvent.updatePropertyWithValue('rrule', importedRule);
    resources.set(href, { etag: '"' + ++version + '"', body: imported.toString() });
    await write(await edit({ location: 'Imported alarm retained' }));
    const updated = titledResource(fields.title).event;
    const storedAlarm = updated.getAllSubcomponents('valarm')
      .find((alarm) => alarm.getFirstPropertyValue('description') === 'Imported end alert');
    assert.ok(storedAlarm);
    assert.equal(storedAlarm.getFirstProperty('trigger').getParameter('related'), 'END');
    assert.equal(storedAlarm.getFirstPropertyValue('trigger').toSeconds(), -300);
    assert.equal(updated.getFirstPropertyValue('rrule').toString(), importedRule.toString());
    assert.ok((await eventsOn('2026-04-01')).some(({ title }) => title === fields.title));
    await write(await edit({ recurrence: { frequency: 'weekly', interval: 3 } }));
    assert.equal(titledResource(fields.title).event.getFirstPropertyValue('rrule').interval, 3);
    assert.ok(!(await eventsOn('2026-04-01')).some(({ title }) => title === fields.title));
    assert.ok((await eventsOn('2026-04-20')).some(({ title }) => title === fields.title));
  });

  await t.test('reports unavailable calendars and rejects writes without modifying the source', async () => {
    const agendaResponse = await call('today', { date: '2026-03-29' });
    assert.notEqual(agendaResponse.isError, true);
    const agenda = agendaResponse.structuredContent;
    assert.ok(agenda.events.some(({ title }) => title === 'Calendar standup'));
    assert.deepEqual(agenda.unavailable.map(({ id, reason }) => [id, reason]),
      [[restrictedId, 'CalDAV denied read access to this calendar.']]);
    const summary = agendaResponse.content[0].text;
    assert.match(summary, /\| Time \| Event \| Calendar \|/u);
    assert.match(summary, /\| 11:00–11:30 \| Calendar standup \| Fixture \|/u);
    assert.match(summary, /\*\*Calendar results are incomplete\.\*\*\n- Restricted fixture/u);
    assert.match(summary, /\*\*Next Actions\*\*[\s\S]*Call the accountant/u);
    assert.match(summary, /\*\*Inbox\*\* · 0 items/u);
    const interval = { date: '2026-03-29', start: '17:00', end: '18:00' };
    const slot = await result('calendar_availability', interval);
    assert.equal(slot.available, null);
    assert.equal(slot.unavailable[0].id, restrictedId);
    assert.equal((await result('calendar_availability', { ...interval, calendars: [calendarId] })).available, true);

    const fields = { title: 'Rejected test event', date: interval.date, allDay: false, start: interval.start, end: interval.end };
    const savedCount = resources.size;
    const readOnly = await call('write_calendar_event', {
      request_id: randomUUID(), change: { action: 'create', calendarId: restrictedId, fields },
    });
    assert.equal(readOnly.isError, true);
    assert.match(readOnly.structuredContent.message, /active calendar with write access/u);

    const transferId = randomUUID();
    rejectWrites = true;
    try {
      const rejected = await call('write_calendar_event', {
        request_id: randomUUID(), change: { action: 'create', calendarId, fields },
      });
      assert.equal(rejected.isError, true);
      assert.equal(rejected.structuredContent.status, 'rejected');
      assert.match(rejected.structuredContent.message, /denied write access/u);
      const source = (await result('list_tasks', { list: 'todo' })).records[0].source;
      await status('transfer_calendar_item', {
        request_id: transferId, change: { direction: 'task_to_event', source, calendarId, ...interval, allDay: false },
      }, 'pending');
      assert.equal(await readFile(todo, 'utf8'), original);
      assert.equal(resources.size, savedCount);
    } finally { rejectWrites = false; }
    await status('transfer_calendar_item', { request_id: transferId }, 'completed');
    assert.match(await readFile(todo, 'utf8'), /^Keep this item\r?\n$/u);
    assert.equal(resources.size, savedCount + 1);
    await status('undo_last_change', {}, 'undone');
    assert.equal(await readFile(todo, 'utf8'), original);
    assert.equal(resources.size, savedCount);
  });

  await t.test('retains the calendar selection after restart and requires reconnection', async () => {
    await client.close();
    client = await connect();
    const saved = await result('list_calendars', {});
    assert.equal(saved.defaultCalendar, calendarId);
    assert.equal(saved.calendars.length, 2);
    assert.ok(saved.calendars.every(({ connected }) => !connected));
    const before = await result('today', { date: '2026-03-29' });
    assert.equal(before.events.length, 0);
    assert.equal(before.unavailable.length, 2);
    assert.ok(before.unavailable.every(({ reason }) => /Reconnect this account/u.test(reason)));

    const { form: reconnect, snapshot } = await openForm();
    const { id } = snapshot.accounts.find(({ calendars }) => calendars.some((calendar) => calendar.id === calendarId));
    const pending = await reconnect('test', { id, endpoint, username: 'fixture', password });
    assert.ok(pending.accounts.flatMap(({ calendars }) => calendars).some(({ id }) => id === calendarId));
    await reconnect('save');
    assert.ok((await today()).some(({ title }) => title === 'Calendar standup'));
  });

  let peerId;
  await t.test('distinguishes and routes same-name calendars on separate accounts', async () => {
    const { form: addAccount } = await openForm();
    const settings = await addAccount('test', {
      endpoint: new URL(peerEndpoint, endpoint).href, username: 'peer', password: peerPassword,
    });
    assert.equal(settings.accounts.length, 3);
    const allCalendars = settings.accounts.flatMap(({ calendars }) => calendars);
    assert.equal(allCalendars.length, 5);
    const sameName = allCalendars.filter(({ name }) => name === 'Fixture');
    assert.equal(sameName.length, 2);
    peerId = sameName.find(({ id }) => id !== calendarId).id;
    await addAccount('save');

    await status('write_calendar_event', {
      request_id: randomUUID(), change: { action: 'create', calendarId: peerId, fields: {
        title: 'Peer standup', date: '2026-03-29', allDay: false, start: '11:00', durationMinutes: 30,
      } },
    }, 'saved');
    assert.ok([...resources].some(([href, { body }]) => href.startsWith(peerCalendar) && body.includes('SUMMARY:Peer standup')));
    const day = { date: '2026-03-29' };
    const titles = async (id) => (await result('today', { ...day, calendars: [id] })).events.map(({ title }) => title);
    assert.deepEqual(await titles(calendarId), ['Calendar standup']);
    assert.deepEqual(await titles(peerId), ['Peer standup']);
    const combined = await call('today', { ...day, calendars: [calendarId, peerId] });
    assert.equal(combined.structuredContent.calendarsChecked, 2);
    assert.match(combined.content[0].text, /Calendar standup \| Fixture \(fixture @ /u);
    assert.match(combined.content[0].text, /Peer standup \| Fixture \(peer @ /u);
  });

  await t.test('applies local midnight boundaries on 23-hour and 25-hour Athens days', async () => {
    function importEvent(title, start, end) {
      const uid = randomUUID();
      const body = [
        'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//PlainDo tests//EN', 'BEGIN:VEVENT',
        'UID:' + uid, 'DTSTAMP:20260101T000000Z', 'SUMMARY:' + title, 'DTSTART:' + start, 'DTEND:' + end,
        'END:VEVENT', 'END:VCALENDAR', '',
      ].join('\r\n');
      resources.set(peerCalendar + uid + '.ics', { etag: '"' + ++version + '"', body });
    }
    importEvent('Ends at midnight', '20260328T213000Z', '20260328T220000Z');
    importEvent('Crosses midnight', '20260328T214500Z', '20260328T221500Z');
    importEvent('Before the spring shift', '20260329T003000Z', '20260329T004500Z');
    importEvent('After the spring shift', '20260329T013000Z', '20260329T014500Z');
    importEvent('Starts at next midnight', '20260329T210000Z', '20260329T213000Z');
    importEvent('First 03:20', '20261025T002000Z', '20261025T003000Z');
    importEvent('Second 03:20', '20261025T012000Z', '20261025T013000Z');
    importEvent('Late on the long day', '20261025T214500Z', '20261025T220000Z');
    importEvent('After the long day', '20261025T220000Z', '20261025T223000Z');
    const calendars = [peerId];
    const eventsOn = async (date) => {
      const report = await result('today', { date, calendars });
      assert.deepEqual(report.unavailable, []);
      return report.events;
    };
    const spring = (await eventsOn('2026-03-29')).filter(({ title }) => title !== 'Peer standup');
    assert.deepEqual(spring.map(({ title, start, end }) => [title, start, end]), [
      ['Crosses midnight', '2026-03-28T23:45:00', '2026-03-29T00:15:00'],
      ['Before the spring shift', '2026-03-29T02:30:00', '2026-03-29T02:45:00'],
      ['After the spring shift', '2026-03-29T04:30:00', '2026-03-29T04:45:00'],
    ]);
    assert.ok((await eventsOn('2026-03-30')).some(({ title }) => title === 'Starts at next midnight'));

    const fall = await eventsOn('2026-10-25');
    assert.deepEqual(fall.map(({ title }) => title).sort(), ['First 03:20', 'Late on the long day', 'Second 03:20']);
    const repeated = fall.filter(({ start }) => start === '2026-10-25T03:20:00');
    assert.equal(new Set(repeated.map(({ id }) => id)).size, 2);
    for (const [start, end, title] of [['00:20', '00:30', 'First 03:20'], ['01:20', '01:30', 'Second 03:20']]) {
      const availability = await result('calendar_availability', { date: '2026-10-25', start, end, calendars, timezone: 'UTC' });
      assert.equal(availability.available, false);
      assert.deepEqual(availability.events.map((event) => event.title), [title]);
    }
  });

  await t.test('recovers event-to-task after interruption and a lost CalDAV response', async () => {
    for (const title of ['Interrupted delete', 'Lost delete response']) {
      const date = '2026-12-10';
      await status('write_calendar_event', {
        request_id: randomUUID(), change: { action: 'create', calendarId, fields: { title, date, allDay: true } },
      }, 'saved');
      const { id, etag } = (await result('today', { date, calendars: [calendarId] })).events.find((event) => event.title === title);
      const requestId = randomUUID();
      interruptDelete = title === 'Interrupted delete';
      loseDeleteResponse = title === 'Lost delete response';
      const move = await result('transfer_calendar_item', {
        request_id: requestId, change: { direction: 'event_to_task', calendarId, eventId: id, etag, destination: 'todo.txt' },
      });
      assert.equal(move.status, 'partial', JSON.stringify(move));
      assert.equal([...resources.values()].some(({ body }) => body.includes('SUMMARY:' + title)), title === 'Interrupted delete');
      const afterMove = await readFile(todo, 'utf8');
      assert.equal(afterMove.split(/\r?\n/u).filter((line) => line.includes(title)).length, 1);
      if (title === 'Interrupted delete') {
        await client.close();
        client = await connect(upgradeBinary);
        const { operations } = await result('list_calendar_transfers', {});
        assert.ok(operations.some(({ requestId: pending, status }) => pending === requestId && status === 'partial'));
        const { form: reconnect, snapshot } = await openForm();
        const accountId = (id) => snapshot.accounts.find(({ calendars }) => calendars.some((calendar) => calendar.id === id)).id;
        await reconnect('test', { id: accountId(calendarId), endpoint, username: 'fixture', password });
        await reconnect('test', {
          id: accountId(peerId), endpoint: new URL(peerEndpoint, endpoint).href, username: 'peer', password: peerPassword,
        });
        await reconnect('save');
        const externalEdit = afterMove + '2026-12-10 Externally added record\r\n';
        await writeFile(todo, externalEdit);
        const refused = await status('transfer_calendar_item', { request_id: requestId }, 'partial');
        assert.match(refused.message, /destination task list changed/u);
        assert.equal(await readFile(todo, 'utf8'), externalEdit);
        assert.ok([...resources.values()].some(({ body }) => body.includes('SUMMARY:' + title)));
        await writeFile(todo, afterMove);
      }
      await status('transfer_calendar_item', { request_id: requestId }, 'completed');
      assert.equal(await readFile(todo, 'utf8'), afterMove);
      assert.ok(![...resources.values()].some(({ body }) => body.includes('SUMMARY:' + title)));
    }
  });

  await t.test('recovers a lost CalDAV write response and preserves a concurrent task edit', async () => {
    const before = await readFile(todo, 'utf8');
    const records = (await result('list_tasks', { list: 'todo' })).records;
    const retained = records.find(({ description }) => description === 'Keep this item');
    const recoveryId = randomUUID();
    const recoveryChange = { direction: 'task_to_event', source: retained.source, calendarId: peerId, date: '2026-12-11', allDay: true };
    const originalCount = resources.size;
    losePutResponse = true;
    await status('transfer_calendar_item', { request_id: recoveryId, change: recoveryChange }, 'completed');
    assert.equal(losePutResponse, false);
    assert.equal(resources.size, originalCount + 1);
    const afterRecovery = await readFile(todo, 'utf8');
    assert.equal(afterRecovery, before.replace(/^Keep this item\r?\n/mu, ''));
    await status('transfer_calendar_item', { request_id: recoveryId }, 'completed');
    assert.equal(resources.size, originalCount + 1);
    assert.equal(await readFile(todo, 'utf8'), afterRecovery);

    const { source } = (await result('list_tasks', { list: 'todo' })).records[0];
    const requestId = randomUUID();
    const count = resources.size;
    const concurrentEdit = afterRecovery.replace('Call the accountant', 'Call the accountant tomorrow');
    assert.notEqual(concurrentEdit, afterRecovery);
    afterPut = () => writeFile(todo, concurrentEdit);
    try {
      const partial = await status('transfer_calendar_item', {
        request_id: requestId, change: {
          direction: 'task_to_event', source, calendarId: peerId, date: '2026-12-12', allDay: true,
        },
      }, 'partial');
      assert.match(partial.message, /original task list changed/u);
    } finally { afterPut = async () => {}; }
    assert.equal(await readFile(todo, 'utf8'), concurrentEdit);
    assert.equal(resources.size, count + 1);
    const saved = new Map(resources);
    await status('transfer_calendar_item', { request_id: requestId }, 'partial');
    assert.equal(await readFile(todo, 'utf8'), concurrentEdit);
    assert.deepEqual(resources, saved);
  });

  await t.test('remembers, replaces, forgets and removes a password in the system store', {
    skip: process.env.PLAINDO_TEST_NATIVE_CREDENTIALS !== '1',
  }, async (t) => {
    const observer = await connect();
    const written = [];
    t.after(() => Promise.all([observer.close(), ...written.map((reference) => systemCalendarCredentials.remove(reference))]));
    const settingsFile = (await readdir(privateState)).find((name) => name.startsWith('calendar-settings-'));
    const readCredentialReference = async (id, passwordToCheck) => {
      const text = await readFile(join(privateState, settingsFile), 'utf8');
      assert.ok(!text.includes(passwordToCheck));
      const { accounts } = JSON.parse(JSON.parse(text).payload);
      const { credentialRef } = accounts.find((account) => account.id === id);
      assert.ok(credentialRef);
      const reference = { id, credentialRef };
      written.push(reference);
      return reference;
    };
    const canRead = async (connection) => {
      const response = await connection.callTool({ name: 'today', arguments: { date: '2026-03-29', calendars: [calendarId] } });
      assert.notEqual(response.isError, true);
      return response.structuredContent.events.some(({ title }) => title === 'Calendar standup');
    };
    const open = await openForm();
    const { id } = open.snapshot.accounts.find(({ calendars }) => calendars.some((calendar) => calendar.id === calendarId));
    const connection = { id, endpoint, username: 'fixture', password, rememberPassword: true };
    const candidate = await open.form('test', connection);
    assert.ok(!JSON.stringify(candidate).includes(password));
    await open.form('cancel');
    assert.equal(await canRead(observer), false);

    const remember = await openForm();
    await remember.form('test', connection);
    await remember.form('save');
    const first = await readCredentialReference(id, password);
    assert.equal(await canRead(observer), true);

    const replace = await openForm();
    assert.equal(replace.snapshot.accounts.find((account) => account.id === id).rememberPassword, true);
    await replace.form('test', { ...connection, password: randomUUID() }, 400);
    assert.equal(await canRead(observer), true);
    const newPassword = randomUUID();
    replacementAuth = 'Basic ' + Buffer.from('fixture:' + newPassword).toString('base64');
    await replace.form('test', { ...connection, password: newPassword });
    await replace.form('save');
    auth = replacementAuth;
    replacementAuth = undefined;
    const second = await readCredentialReference(id, newPassword);
    assert.equal(await systemCalendarCredentials.read(first), undefined);
    assert.equal(await canRead(observer), true);
    const restarted = await connect();
    t.after(() => restarted.close());
    assert.equal(await canRead(restarted), true);

    const forget = await openForm();
    await forget.form('forget', { id });
    await forget.form('save');
    assert.equal(await systemCalendarCredentials.read(second), undefined);
    assert.equal(await canRead(observer), false);
    assert.equal(await canRead(client), true);

    const again = await openForm();
    await again.form('test', { ...connection, password: newPassword });
    await again.form('save');
    const third = await readCredentialReference(id, newPassword);
    const remove = await openForm();
    await remove.form('remove', { id });
    await remove.form('save');
    assert.equal(await systemCalendarCredentials.read(third), undefined);
    const lists = await observer.callTool({ name: 'list_calendars', arguments: {} });
    assert.ok(!lists.structuredContent.calendars.some(({ id }) => id === calendarId));
  });
});

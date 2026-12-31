import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { calendarAgenda } from '../dist/calendar-agenda.js';
import { calendarEntries, connectCalendarAccount } from '../dist/calendar-accounts.js';
import { openCalendarSetup } from '../dist/calendar-setup.js';
import { finishTransfer } from '../dist/calendar-transfer.js';
import { calDavTransport } from '../dist/calendar-transport.js';
import { registerCalendarWrites } from '../dist/calendar-write.js';
import { createCollectionDateFormatter } from '../dist/collection-date.js';
import { undoLastChange } from '../dist/undo.js';

const endpoint = 'https://calendar.example.test/work/';
const login = { endpoint, username: 'test-user', password: 'fixture-password' };
const discovery = `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:response><d:href>/work/</d:href><d:propstat><d:prop>
    <d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
    <d:displayname>Work</d:displayname>
    <d:current-user-privilege-set><d:privilege><d:write/></d:privilege></d:current-user-privilege-set>
  </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>`;
const report = `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:response><d:href>/work/late.ics</d:href><d:propstat><d:prop>
    <d:getetag>"v1"</d:getetag>
    <c:calendar-data>BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:late
SUMMARY:Late appointment
DTSTART:20260328T230000Z
DTEND:20260329T003000Z
END:VEVENT
END:VCALENDAR
</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>`;

test('CalDAV transport rejects cross-origin redirects and URLs before sending authorization', async () => {
  const requests = [];
  const transport = calDavTransport(login, async (url, options) => {
    requests.push({ url: url.href, ...options });
    return new Response(null, { status: 307, headers: { Location: 'https://other.example.test/work/' } });
  });
  await assert.rejects(transport.discover(), /different origin/u);
  await assert.rejects(transport.events({
    method: 'GET', calendar: endpoint, url: 'https://other.example.test/work/test.ics',
  }), /different origin/u);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, endpoint);
  assert.equal(requests[0].redirect, 'manual');
  assert.match(requests[0].headers.get('Authorization'), /^Basic /u);
  assert.throws(() => calDavTransport({ ...login, endpoint: 'http://calendar.example.test/work/' }), /HTTPS/u);
});

test('CalDAV transport sets version preconditions on creation and mutation', async () => {
  const headers = [];
  const transport = calDavTransport(login, async (_url, options) => {
    headers.push(options.headers);
    return new Response(null, { status: 204 });
  });
  const address = { calendar: endpoint, url: endpoint + 'event.ics' };
  await transport.events({ ...address, method: 'PUT', body: 'new', create: true });
  await transport.events({ ...address, method: 'PUT', body: 'edited', etag: '"v1"' });
  await transport.events({ ...address, method: 'DELETE', etag: '"v2"' });
  assert.equal(headers[0].get('If-None-Match'), '*');
  assert.equal(headers[1].get('If-Match'), '"v1"');
  assert.equal(headers[2].get('If-Match'), '"v2"');
});

test('calendar agenda uses the requested local day and reports unavailable sources', async () => {
  const account = await connectCalendarAccount(login, undefined, async (_url, { method }) =>
    new Response(method === 'REPORT' ? report : discovery, { status: 207 }));
  const inaccessible = await connectCalendarAccount({ ...login, username: 'other-user' }, undefined,
    async (_url, { method }) => method === 'REPORT' ? new Response(null, { status: 403 }) : new Response(discovery, { status: 207 }));
  const agenda = await calendarAgenda({ accounts: [account, inaccessible], defaultCalendar: null }, '2026-03-29', 'Europe/Athens');
  assert.deepEqual(agenda.events.map(({ title, start, end }) => [title, start, end]),
    [['Late appointment', '2026-03-29T01:00:00', '2026-03-29T02:30:00']]);
  assert.equal(agenda.calendarsChecked, 2);
  assert.equal(agenda.unavailable.length, 1);
  assert.match(agenda.unavailable[0].account, /^other-user/u);
});

test('local settings reject foreign origins and reused links, and apply secrets only after save', async (t) => {
  let saved;
  const setup = await openCalendarSetup({ accounts: [], defaultCalendar: null }, (state) => { saved = state; },
    async () => new Response(discovery, { status: 207 }));
  t.after(() => setup.close());
  const { origin, hash } = new URL(setup.url);
  const claimToken = hash.slice(1);
  const post = (token, body, requestOrigin = origin) => fetch(origin + '/session', {
    method: 'POST',
    headers: { Origin: requestOrigin, 'Content-Type': 'application/json', 'X-PlainDo-Session': token },
    body: JSON.stringify(body),
  });
  assert.equal((await fetch(origin)).status, 200);
  assert.equal((await post(claimToken, { operation: 'claim' }, 'https://other.example.test')).status, 403);
  const claimed = await post(claimToken, { operation: 'claim' }).then((response) => response.json());
  assert.ok(claimed.token);
  assert.equal((await post(claimToken, { operation: 'claim' })).status, 403);
  const candidate = await post(claimed.token, { operation: 'test', ...login }).then((response) => response.json());
  assert.equal(candidate.accounts.length, 1);
  assert.ok(!JSON.stringify(candidate).includes(login.password));
  assert.equal(saved, undefined);
  const response = await post(claimed.token, { operation: 'save' });
  assert.equal(response.status, 200);
  await response.text();
  assert.deepEqual(await setup.completion, { status: 'saved', calendarCount: 1 });
  assert.equal(saved.accounts.length, 1);
  await assert.rejects(fetch(origin));
});

test('calendar setup lets users force read-only, preserves the choice on rediscovery, and clears a blocked default', async (t) => {
  let saved;
  const send = async (_url, { method }) => new Response(method === 'REPORT' ? report : discovery, { status: 207 });
  const account = await connectCalendarAccount(login, undefined, send);
  const second = await connectCalendarAccount({ ...login, username: 'second-user' }, undefined, send);
  second.calendars[0].visible = false;
  const current = { accounts: [account, second], defaultCalendar: calendarEntries({ accounts: [account] })[0].summary.id };
  const setup = await openCalendarSetup(current, (state) => { saved = state; }, send);
  t.after(() => setup.close());
  const { origin, hash } = new URL(setup.url);
  const script = await fetch(origin + '/setup.js').then((r) => r.text());
  assert.match(script, /Respect calendar permissions/u);
  assert.match(script, /Force read-only/u);
  let token = hash.slice(1);
  const post = async (operation, values = {}, status = 200) => {
    const response = await fetch(origin + '/session', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'X-PlainDo-Session': token },
      body: JSON.stringify({ operation, ...values }),
    });
    assert.equal(response.status, status);
    return response.json();
  };
  const claimed = await post('claim');
  token = claimed.token;
  const id = claimed.accounts[0].calendars[0].id;
  assert.equal(claimed.accounts[0].calendars[0].mode, 'read-write');
  assert.equal(claimed.accounts[0].calendars[0].writable, true);
  const forced = await post('mode', { id, mode: 'read-only' });
  assert.equal(forced.accounts[0].calendars[0].access, 'writable');
  assert.equal(forced.accounts[0].calendars[0].writable, false);
  assert.equal(forced.accounts[1].calendars[0].writable, true);
  assert.equal(forced.defaultCalendar, null);
  await post('default', { id }, 400);
  await post('mode', { id, mode: 'invalid' }, 400);
  const renewed = await post('test', { ...login, id: account.id });
  assert.equal(renewed.accounts[0].calendars[0].mode, 'read-only');
  assert.equal(renewed.accounts[0].calendars[0].writable, false);
  const restored = await post('mode', { id, mode: 'read-write' });
  assert.equal(restored.accounts[0].calendars[0].writable, true);
  await post('mode', { id, mode: 'read-only' });
  assert.equal(current.accounts[0].calendars[0].mode, 'read-write');
  assert.equal(saved, undefined);
  await post('save');
  assert.equal(saved.accounts[0].calendars[0].mode, 'read-only');
  assert.equal(saved.defaultCalendar, null);
  const agenda = await calendarAgenda(saved, '2026-03-29', 'Europe/Athens');
  assert.equal(agenda.events.length, 1);
  assert.equal(agenda.events[0].writable, false);
  let handler;
  registerCalendarWrites({ registerTool: (_name, _schema, callback) => { handler = callback; } }, 'unused',
    async () => saved, createCollectionDateFormatter('Europe/Athens'));
  for (const change of [
    { action: 'create', calendarId: id, fields: { title: 'Test', date: '2026-03-29', allDay: true } },
    { action: 'edit', calendarId: id, eventId: agenda.events[0].id, etag: '"v1"', fields: { title: 'Changed' } },
    { action: 'delete', calendarId: id, eventId: agenda.events[0].id, etag: '"v1"' },
  ]) {
    const denied = await handler({ request_id: randomUUID(), change }, {});
    assert.equal(denied.isError, true);
    assert.match(denied.structuredContent.message, /write access/u);
  }
});

test('Respect calendar permissions never grants write access beyond the CalDAV server', async () => {
  const account = await connectCalendarAccount(login, undefined, async () =>
    new Response(discovery.replace('<d:write/>', '<d:read/>'), { status: 207 }));
  const [{ summary }] = calendarEntries({ accounts: [account], defaultCalendar: null });
  assert.equal(summary.mode, 'read-write');
  assert.equal(summary.access, 'read-only');
  assert.equal(summary.writable, false);
});

test('calendar-to-calendar transfer remembers its destination before removing the source and resumes without another PUT', async () => {
  const source = endpoint + 'original.ics';
  const targetCalendar = 'https://calendar.example.test/personal/';
  const id = randomUUID();
  const target = targetCalendar + id + '.ics';
  const data = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:single-event',
    'DTSTART:20260329T120000Z', 'DTEND:20260329T130000Z', 'SUMMARY:Original',
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'DESCRIPTION:Reminder', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR',
  ].join('\r\n') + '\r\n';
  const resources = new Map([[source, { data, etag: '"original"' }]]);
  const state = { accounts: [], defaultCalendar: null };
  let writes = 0;
  let interrupted = true;
  let sourceReadsBeforeTargetDisappears = 0;
  async function send(url, { method, headers, body }) {
    if (method === 'PROPFIND') {
      return new Response(url.href === endpoint ? discovery : discovery.replace('/work/', '/personal/'), { status: 207 });
    }
    if (method === 'GET') {
      if (url.href === source && sourceReadsBeforeTargetDisappears > 0) {
        sourceReadsBeforeTargetDisappears--;
        if (sourceReadsBeforeTargetDisappears === 0) resources.delete(target);
      }
      const current = resources.get(url.href);
      return current ? new Response(current.data, { headers: { ETag: current.etag } }) : new Response(null, { status: 404 });
    }
    if (method === 'PUT') {
      writes++;
      assert.equal(headers.get('If-None-Match'), '*');
      resources.set(url.href, { data: body, etag: '"destination"' });
      return new Response(null, { status: 201 });
    }
    assert.equal(method, 'DELETE');
    assert.equal(headers.get('If-Match'), '"original"');
    if (interrupted) throw new Error('test network interruption');
    resources.delete(url.href);
    return new Response(null, { status: 204 });
  }
  state.accounts.push(await connectCalendarAccount(login, undefined, send));
  state.accounts.push(await connectCalendarAccount({ ...login, endpoint: targetCalendar }, undefined, send));
  const [origin, destination] = calendarEntries(state);
  const job = {
    direction: 'event_to_event', id, fingerprint: '0'.repeat(64), status: 'prepared', preview: 'Move one event',
    source: { id: origin.summary.id, accountId: origin.account.id, calendar: endpoint, url: source, data, etag: '"original"' },
    destination: { id: destination.summary.id, accountId: destination.account.id, calendar: targetCalendar, url: target, data },
  };
  const mark = async () => { job.status = 'destination_saved'; };
  origin.calendar.mode = 'read-only';
  await assert.rejects(finishTransfer('unused', state, job, mark), /writable|write access/u);
  assert.equal(writes, 0);
  origin.calendar.mode = 'read-write';
  destination.calendar.mode = 'read-only';
  await assert.rejects(finishTransfer('unused', state, job, mark), /writable|write access/u);
  assert.equal(writes, 0);
  destination.calendar.mode = 'read-write';
  await assert.rejects(finishTransfer('unused', state, job, mark), /Could not reach/u);
  assert.equal(writes, 1);
  assert.equal(job.status, 'destination_saved');
  assert.equal(resources.get(target).data, data);
  assert.ok(resources.has(source));
  interrupted = false;
  const unchanged = resources.get(target);
  resources.set(target, { ...unchanged, etag: '"external"' });
  await assert.rejects(finishTransfer('unused', state, job, mark), /changed/u);
  assert.ok(resources.has(source));
  resources.set(target, unchanged);
  sourceReadsBeforeTargetDisappears = 2;
  await assert.rejects(finishTransfer('unused', state, job, mark), /The destination event changed\. The source event was kept\./u);
  assert.equal(resources.has(target), false);
  assert.ok(resources.has(source));

  resources.set(target, unchanged);
  await finishTransfer('unused', state, job, mark);
  assert.equal(writes, 1);
  assert.ok(!resources.has(source));
});

test('Undo restores and verifies the original event before deleting the move destination', async () => {
  const originUrl = endpoint + 'original.ics';
  const destinationUrl = endpoint + 'created.ics';
  const original = 'BEGIN:VCALENDAR\nVERSION:2.0\nBEGIN:VEVENT\nUID:fixture\nDTSTART:20260329T120000Z\nSUMMARY:Original\nEND:VEVENT\nEND:VCALENDAR\n';
  const resources = new Map([[destinationUrl, { data: original, etag: '"moved"' }]]);
  const writes = [];
  const account = await connectCalendarAccount(login, undefined, async (url, { method, headers, body }) => {
    if (method === 'PROPFIND') return new Response(discovery, { status: 207 });
    const saved = resources.get(url.href);
    if (method === 'GET') return saved ? new Response(saved.data, { headers: { ETag: saved.etag } }) : new Response(null, { status: 404 });
    writes.push({ method, url: url.href });
    if (method === 'PUT') {
      assert.equal(headers.get('If-None-Match'), '*');
      resources.set(url.href, { data: body, etag: '"restored"' });
      return new Response(null, { status: 201 });
    }
    assert.equal(headers.get('If-Match'), '"moved"');
    resources.delete(url.href);
    return new Response(null, { status: 204 });
  });
  const state = { accounts: [account], defaultCalendar: null };
  const [{ summary }] = calendarEntries(state);
  const base = { kind: 'event', calendarId: summary.id, calendar: endpoint };
  const undo = {
    id: randomUUID(), description: 'Move one event', attempting: false, progress: [],
    steps: [
      { ...base, url: originUrl, before: original, after: null },
      { ...base, url: destinationUrl, before: null, after: { data: original, etag: '"moved"' } },
    ],
  };
  account.calendars[0].mode = 'read-only';
  await assert.rejects(undoLastChange('unused', state, undo, async () => {}), /writable/u);
  assert.deepEqual(writes, []);
  account.calendars[0].mode = 'read-write';
  resources.set(destinationUrl, { data: original, etag: '"newer"' });
  await assert.rejects(undoLastChange('unused', state, undo, async () => {}), /newer version/u);
  assert.deepEqual(writes, []);
  resources.set(destinationUrl, { data: original, etag: '"moved"' });
  await undoLastChange('unused', state, undo, async () => {});
  assert.deepEqual(writes, [{ method: 'PUT', url: originUrl }, { method: 'DELETE', url: destinationUrl }]);
  assert.equal(resources.get(originUrl).data, original);
  assert.equal(resources.has(destinationUrl), false);
});
test('CalDAV accepts exactly 32 MiB and cancels a chunked body one byte over', async () => {
  const block = new Uint8Array(1024 * 1024).fill(0x41);
  const event = { method: 'GET', calendar: endpoint, url: endpoint + 'fixture.ics' };
  let extra = false;
  let cancelled = false;
  const transport = calDavTransport(login, async () => {
    let chunks = 0;
    return new Response(new ReadableStream({
      pull(controller) {
        if (chunks++ < 32) controller.enqueue(block);
        else if (extra && chunks === 33) controller.enqueue(Uint8Array.of(0x42));
        else controller.close();
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }));
  });
  const result = await transport.events(event);
  assert.equal(result.text, 'A'.repeat(32 * 1024 * 1024));
  assert.equal(cancelled, false);
  extra = true;
  await assert.rejects(transport.events(event), /The CalDAV response is too large/u);
  assert.equal(cancelled, true);
});

test('CalDAV cancels an event redirect body and does not follow the redirect', async () => {
  let cancelled = false;
  let requests = 0;
  const send = async () => {
    requests++;
    return new Response(new ReadableStream({
      cancel() { cancelled = true; },
    }), { status: 307, headers: { Location: '/work/replacement.ics' } });
  };
  const transport = calDavTransport(login, send);
  await assert.rejects(transport.events({ method: 'GET', calendar: endpoint, url: endpoint + 'fixture.ics' }),
    /The calendar request was redirected/u);
  assert.equal(cancelled, true);
  assert.equal(requests, 1);
});

test('CalDAV maps an expired request deadline to a timeout error', async (t) => {
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  const transport = calDavTransport(login, async (_url, { signal }) => {
    deadline.abort();
    signal.throwIfAborted();
  });
  await assert.rejects(transport.events({ method: 'GET', calendar: endpoint, url: endpoint + 'fixture.ics' }),
    /The CalDAV server timed out/u);
  assert.deepEqual(timeout.mock.calls.map(({ arguments: args }) => args), [[15_000]]);
});

for (const operation of ['test', 'save']) {
  test(`calendar settings reject a late ${operation} after expiry`, { timeout: 5000 }, async (t) => {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const discover = async () => {
      started.resolve();
      await release.promise;
      return new Response(discovery, { status: 207 });
    };
    let committed = false;
    const commit = async (_state, active) => {
      started.resolve();
      await release.promise;
      if (active()) committed = true;
    };
    const setup = await openCalendarSetup({ accounts: [], defaultCalendar: null }, commit, discover, 1000);
    t.after(() => {
      release.resolve();
      setup.close();
    });
    const { origin, hash } = new URL(setup.url);
    const post = (token, body) => fetch(origin + '/session', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', 'X-PlainDo-Session': token },
      body: JSON.stringify(body),
    });
    const claim = await post(hash.slice(1), { operation: 'claim' });
    assert.equal(claim.status, 200);
    const { token } = await claim.json();
    const response = post(token, operation === 'test' ? { operation, ...login } : { operation });
    await Promise.race([started.promise, response.then(() => assert.fail('The operation returned before it was released'))]);
    assert.deepEqual(await setup.completion, { status: 'expired' });
    release.resolve();
    const late = await response;
    assert.equal(late.status, 400);
    assert.deepEqual(await late.json(), { message: 'This settings session has expired.' });
    assert.equal(committed, false);
  });
}

for (const fails of [false, true]) {
  test(`calendar settings report a ${fails ? 'failed' : 'successful'} save after link expiry`, { timeout: 5000 }, async (t) => {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    let saves = 0;
    const commit = async (_state, active) => {
      assert.equal(active(true), true);
      saves++;
      started.resolve();
      await release.promise;
      if (fails) throw new Error('Fixture write failed');
    };
    const setup = await openCalendarSetup({ accounts: [], defaultCalendar: null }, commit, undefined, 1000);
    t.after(() => {
      release.resolve();
      setup.close();
    });
    const { origin, hash } = new URL(setup.url);
    const post = (token, operation) => fetch(origin + '/session', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', 'X-PlainDo-Session': token },
      body: JSON.stringify({ operation }),
    });
    const claim = await post(hash.slice(1), 'claim');
    assert.equal(claim.status, 200);
    const { token } = await claim.json();
    const saving = post(token, 'save');
    await Promise.race([started.promise, saving.then(() => assert.fail('The save returned before it was released'))]);
    const duplicate = await post(token, 'save');
    assert.equal(duplicate.status, 409);
    await duplicate.json();
    await delay(1050);
    release.resolve();
    const response = await saving;
    const message = fails ? 'The settings request could not be completed.'
      : 'Active calendars: 0. You can close this page and return to your chat.';
    assert.equal(response.status, fails ? 400 : 200);
    assert.deepEqual(await response.json(), { message });
    assert.deepEqual(await setup.completion, fails ? { status: 'cancelled', message } : { status: 'saved', calendarCount: 0 });
    assert.equal(saves, 1);
  });
}

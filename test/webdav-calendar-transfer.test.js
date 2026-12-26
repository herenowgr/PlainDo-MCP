import { DavHttpError } from '@plaindo/dav-core';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { calendarEntries, connectCalendarAccount } from '../dist/calendar-accounts.js';
import { finishTransfer, registerCalendarTransfers } from '../dist/calendar-transfer.js';
import { createCollectionDateFormatter } from '../dist/collection-date.js';
import { readAllCalendarTransfers, readCalendarTransfers, withCalendarTransfers } from '../dist/calendar-transfer-journal.js';
import { fileRevision } from '../dist/replace-local-file.js';
import { applyWebDavUndo, latestWebDavUndo } from '../dist/webdav-undo.js';
import { createFixture } from '../scripts/stdio-test-support.mjs';

const calendar = 'https://calendar.example.test/work/';
const data = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:transfer-fixture',
  'DTSTART:20260329T120000Z', 'DTEND:20260329T130000Z', 'SUMMARY:Fixture',
  'END:VEVENT', 'END:VCALENDAR', '',
].join('\r\n');
const discovery = '<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">' +
  '<d:response><d:href>/work/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/><c:calendar/></d:resourcetype>' +
  '<d:current-user-privilege-set><d:privilege><d:write/></d:privilege></d:current-user-privilege-set>' +
  '</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>';

test('WebDAV transfers verify the destination and reconcile a lost write response', async (t) => {
  const fixture = await createFixture(t);
  const root = join(fixture, 'Collection');
  await mkdir(root);
  const previous = process.env.PLAINDO_MCP_STATE_DIR;
  process.env.PLAINDO_MCP_STATE_DIR = join(fixture, 'Private');
  t.after(() => {
    if (previous === undefined) delete process.env.PLAINDO_MCP_STATE_DIR;
    else process.env.PLAINDO_MCP_STATE_DIR = previous;
  });

  await t.test('a changed WebDAV source or missing destination prevents source removal', async () => {
    const context = await setup({ list: 'Fixture\r\n' });
    const job = context.job('task_to_event', '');
    context.afterCalendarPut = () => { context.list = { text: 'Changed independently\r\n', etag: '"other"' }; };
    await assert.rejects(context.finish(root, job), /changed after approval/u);
    assert.equal(context.list.text, 'Changed independently\r\n');
    assert.equal(context.listWrites, 0);
    assert.equal(job.status, 'destination_saved');
    context.calendarItems.clear();
    await assert.rejects(context.finish(root, job), /destination event is missing/u);
    assert.equal(context.calendarPuts, 1);
  });

  await t.test('a lost WebDAV destination response is verified before removing CalDAV source', async () => {
    const context = await setup({ loseListResponse: true, failDelete: true });
    const job = context.job('event_to_task', 'Fixture\r\n');
    await assert.rejects(context.finish(root, job), /calendar.*reach|Could not reach/u);
    assert.equal(context.listWrites, 1);
    assert.ok(context.calendarItems.has(job.source.url));
    assert.equal(job.webDav.phase, 'saved');
    assert.equal(job.status, 'destination_saved');
    context.failDelete = false;
    const approvedTag = context.list.etag;
    context.list.etag = '"independent-version"';
    await assert.rejects(context.finish(root, job), /verify the exact WebDAV/u);
    assert.ok(context.calendarItems.has(job.source.url));
    context.list.etag = approvedTag;
    await context.finish(root, job);
    assert.equal(context.listWrites, 1);
    assert.equal(context.calendarItems.has(job.source.url), false);
  });

  await t.test('an unknown outcome sends the WebDAV PUT again only for the approved version', async () => {
    const context = await setup({ list: 'Fixture\r\n', loseListResponse: true, loseBeforeWrite: true });
    const job = context.job('task_to_event', '');
    await assert.rejects(context.finish(root, job), /verify the exact WebDAV/u);
    assert.equal(job.webDav.phase, 'attempting');
    assert.equal(context.list.text, 'Fixture\r\n');
    assert.ok(context.calendarItems.has(job.destination.url));
    await assert.rejects(context.finish(root, job), /verify the exact WebDAV/u);
    assert.equal(context.listWrites, 2);
    assert.equal(context.calendarPuts, 1);
    context.list = { text: 'Changed independently\r\n', etag: '"other"' };
    await assert.rejects(context.finish(root, job), /verify the exact WebDAV/u);
    assert.equal(context.listWrites, 2);
    assert.equal(context.list.text, 'Changed independently\r\n');
  });

  await t.test('a locked WebDAV list keeps the transfer resumable', async () => {
    const context = await setup({ list: 'Fixture\r\n' });
    const job = context.job('task_to_event', '');
    const { update } = context.target.storage;
    context.target.storage.update = async () => { throw new DavHttpError(423); };
    await assert.rejects(context.finish(root, job), /locked inbox\.txt/u);
    assert.equal(job.webDav.phase, 'ready');
    assert.equal(context.list.text, 'Fixture\r\n');
    context.target.storage.update = update;
    await context.finish(root, job);
    assert.equal(context.list.text, '');
    assert.equal(context.calendarPuts, 1);
  });

  await t.test('an applied WebDAV source update with a lost response completes once', async () => {
    const context = await setup({ list: 'Fixture\r\n', loseListResponse: true });
    const job = context.job('task_to_event', '');
    await context.finish(root, job);
    await context.finish(root, job);
    assert.equal(context.calendarPuts, 1);
    assert.equal(context.listWrites, 1);
    assert.equal(context.list.text, '');
    assert.ok(context.calendarItems.has(job.destination.url));
    assert.equal(job.webDav.phase, 'saved');
  });

  await t.test('mixed Undo restores the original WebDAV task before deleting its CalDAV copy', async () => {
    const context = await setup({ list: '\uFEFFFixture\r\n' });
    const job = context.job('task_to_event', '');
    assert.equal(await context.finish(root, job), true);
    const latest = await latestWebDavUndo(root, context.target);
    assert.deepEqual(latest.files, ['inbox.txt', 'Calendar event']);
    assert.equal(latest.includesCalendar, true);
    context.mutations.length = 0;
    const result = await applyWebDavUndo(root, context.target, latest.revision, context.state);
    assert.equal(result.status, 'undone', result.message);
    assert.deepEqual(context.mutations, ['WebDAV list PUT', 'CalDAV event DELETE']);
    assert.equal(context.list.text, '\uFEFFFixture\r\n');
    assert.equal(context.calendarItems.has(job.destination.url), false);
  });

  await t.test('mixed Undo recreates the original CalDAV event before removing the new WebDAV list', async () => {
    const context = await setup();
    const job = context.job('event_to_task', 'Fixture\r\n');
    assert.equal(await context.finish(root, job), true);
    const latest = await latestWebDavUndo(root, context.target);
    assert.deepEqual(latest.files, ['Calendar event', 'inbox.txt']);
    context.mutations.length = 0;
    const result = await applyWebDavUndo(root, context.target, latest.revision, context.state);
    assert.equal(result.status, 'undone', result.message);
    assert.deepEqual(context.mutations, ['CalDAV event PUT', 'WebDAV list DELETE']);
    assert.equal(context.calendarItems.get(job.source.url).data, data);
    assert.equal(context.list, undefined);
  });

  await t.test('pending transfers are visible only to their collection scope', async () => {
    const context = await setup({ list: 'Fixture\r\n' });
    const remote = context.job('task_to_event', '');
    const local = context.job('event_to_task', 'Fixture\r\n');
    delete local.webDav;
    await withCalendarTransfers(root, (entries, save) => save([...entries, remote, local]));
    assert.deepEqual((await readCalendarTransfers(root)).map(({ id }) => id), [local.id]);
    assert.deepEqual((await readCalendarTransfers(root, remote.webDav)).map(({ id }) => id), [remote.id]);
    assert.deepEqual(await readCalendarTransfers(root, { ...remote.webDav, account: 'different' }), []);
    assert.deepEqual((await readAllCalendarTransfers(root)).map(({ id }) => id), [remote.id, local.id]);
    context.target.revision = randomUUID();
    await assert.rejects(context.finish(root, remote), /saved WebDAV connection changed/u);
    assert.equal(context.calendarPuts, 0);
    assert.equal(context.listWrites, 0);
  });

  await t.test('the restarted tool requires a new approval after a WebDAV profile change', async () => {
    const restartedRoot = join(fixture, 'Restarted');
    await mkdir(restartedRoot);
    const context = await setup({ list: 'Fixture\r\n', loseListResponse: true, loseBeforeWrite: true });
    const request_id = randomUUID();
    const change = {
      direction: 'task_to_event', source: { file: 'inbox.txt', line: 0, revision: fileRevision(context.list.text) },
      date: '2026-03-29', allDay: true,
    };
    const selection = {
      source: () => ({ open: async () => async (file) => file === 'inbox.txt' && context.list ? Buffer.from(context.list.text) : undefined }),
      writeTarget: () => context.target,
    };
    const handler = () => {
      let transfer;
      const server = {
        server: { getClientCapabilities: () => ({ elicitation: { form: {} } }) },
        registerTool: (name, _definition, call) => { if (name === 'transfer_calendar_item') transfer = call; },
      };
      registerCalendarTransfers(server, restartedRoot, async () => context.state, createCollectionDateFormatter('UTC'), selection);
      return transfer;
    };
    const ask = { mcpReq: {} };
    function approve(preview) {
      assert.equal(preview.resultType, 'input_required', JSON.stringify(preview));
      const [key] = Object.keys(preview.inputRequests);
      return { mcpReq: { inputResponses: { [key]: { action: 'accept', content: { confirm: true } } } } };
    }

    const first = handler();
    const preview = await first({ request_id, change }, ask);
    const partial = await first({ request_id, change }, approve(preview));
    assert.equal(partial.structuredContent.status, 'partial', JSON.stringify(partial));
    assert.equal(context.list.text, 'Fixture\r\n');
    context.target.revision = randomUUID();
    context.list = { text: '', etag: '"late-response-version"' };
    const restarted = handler();
    const resumedPreview = await restarted({ request_id }, approve(preview));
    const completed = await restarted({ request_id }, approve(resumedPreview));
    assert.equal(completed.structuredContent.status, 'completed', JSON.stringify(completed));
    assert.equal(context.listWrites, 1);
    assert.equal(context.calendarPuts, 1);
    const saved = (await readCalendarTransfers(restartedRoot, context.target)).find(({ id }) => id === request_id);
    assert.equal(saved.verifiedTransfer.webDav.phase, 'saved');
  });
});

async function setup({ list, loseListResponse, loseBeforeWrite, failDelete } = {}) {
  const context = { list: list === undefined ? undefined : { text: list, etag: '"before"' },
    listWrites: 0, calendarPuts: 0, calendarItems: new Map(), failDelete, mutations: [],
  };
  const account = await connectCalendarAccount({ endpoint: calendar, username: 'test', password: 'synthetic' }, undefined,
    async (url, { method, headers, body }) => {
      if (method === 'PROPFIND') return new Response(discovery, { status: 207 });
      const current = context.calendarItems.get(url.href);
      if (method === 'GET') return current
        ? new Response(current.data, { headers: { ETag: current.etag } }) : new Response(null, { status: 404 });
      if (method === 'PUT') {
        assert.equal(headers.get('If-None-Match'), '*');
        context.calendarPuts++;
        context.mutations.push('CalDAV event PUT');
        context.calendarItems.set(url.href, { data: body, etag: '"calendar-version"' });
        context.afterCalendarPut?.();
        return new Response(null, { status: 201 });
      }
      assert.equal(method, 'DELETE');
      assert.equal(headers.get('If-Match'), current.etag);
      assert.ok(context.list);
      if (context.failDelete) throw new Error('test network interruption');
      context.mutations.push('CalDAV event DELETE');
      context.calendarItems.delete(url.href);
      return new Response(null, { status: 204 });
    });
  const state = { accounts: [account], defaultCalendar: null };
  const [{ summary }] = calendarEntries(state);
  state.defaultCalendar = summary.id;
  context.state = state;
  const target = {
    endpoint: 'https://dav.example.test/tasks/', account: 'fixture', revision: randomUUID(),
    active: () => true, lockSettings: async () => async () => {},
    storage: {
      get: async () => context.list && { bytes: Buffer.from(context.list.text), etag: context.list.etag },
      create: async (file, bytes) => {
        assert.equal(context.list, undefined);
        return target.storage.update(file, bytes, undefined);
      },
      update: async (file, bytes, etag) => {
        assert.equal(file, 'inbox.txt');
        assert.equal(etag, context.list?.etag);
        context.listWrites++;
        context.mutations.push('WebDAV list PUT');
        if (!loseBeforeWrite) context.list = { text: Buffer.from(bytes).toString('utf8'), etag: '"list-version"' };
        if (loseListResponse) throw new Error('test WebDAV interruption');
        return { etag: context.list.etag };
      },
      remove: async (file, etag) => {
        assert.equal(file, 'inbox.txt');
        assert.equal(etag, context.list.etag);
        assert.equal(context.calendarItems.size, 1);
        context.mutations.push('WebDAV list DELETE');
        context.list = undefined;
        return {};
      },
    },
  };
  context.target = target;
  context.job = (direction, after) => {
    const id = randomUUID();
    const event = { url: calendar + id + '.ics', id: summary.id, calendar, accountId: account.id, data, etag: '"calendar-version"' };
    if (direction === 'event_to_task') context.calendarItems.set(event.url, { data, etag: event.etag });
    const record = { file: 'inbox.txt', raw: 'Fixture', before: context.list?.text ?? null, revision: fileRevision(context.list?.text ?? '') };
    return {
      direction, id, fingerprint: '0'.repeat(64), status: 'prepared', preview: 'Fixture transfer',
      source: direction === 'task_to_event' ? record : event,
      destination: direction === 'task_to_event' ? event : record,
      webDav: { endpoint: target.endpoint, account: target.account, settingsRevision: target.revision,
        beforeTag: context.list?.etag ?? null, after, phase: 'ready' },
    };
  };
  context.finish = (root, job) => finishTransfer(root, state, job, async () => { job.status = 'destination_saved'; },
    target, async () => {});
  return context;
}

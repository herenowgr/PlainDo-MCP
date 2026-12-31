import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { DavHttpError } from '@plaindo/dav-core';

import { calendarId } from '../dist/calendar-accounts.js';
import { fileRevision } from '../dist/replace-local-file.js';
import { applyWebDavUndo, assertWebDavUndoAvailable, clearWebDavUndo, discardWebDavUndo, latestWebDavUndo, rememberWebDavUndo } from '../dist/webdav-undo.js';
import { testStorageBase } from '../scripts/test-storage.mjs';

test('WebDAV Undo is scoped, versioned and ordered', async (t) => {
  const fixture = await mkdtemp(join(await testStorageBase(), 'PlainDo WebDAV Undo '));
  const previous = process.env.PLAINDO_MCP_STATE_DIR;
  process.env.PLAINDO_MCP_STATE_DIR = join(fixture, 'Private');
  t.after(async () => {
    if (previous === undefined) delete process.env.PLAINDO_MCP_STATE_DIR;
    else process.env.PLAINDO_MCP_STATE_DIR = previous;
    await rm(fixture, { recursive: true, force: true });
  });
  const root = await realpath(await mkdtemp(join(fixture, 'Collection ')));
  const source = 'inbox.txt';
  const destination = 'todo.txt';
  const initialSource = '\uFEFFMove this action\r\n';
  const reducedSource = '\uFEFF';
  const newDestination = 'Move this action\r\n';

  async function scenario({ sourceDeleted = false } = {}) {
    const state = new Map();
    const operations = [];
    let interceptor;
    let version = 0;
    let lock = false;
    const set = (file, contents) => { state.set(file, { bytes: Buffer.from(contents), etag: `"fixture-${++version}"` }); };
    const read = (file) => state.get(file)?.bytes.toString('utf8');
    const inspect = (file) => {
      const current = state.get(file);
      return current ? { hash: fileRevision(current.bytes), etag: current.etag } : null;
    };
    const mutate = async (operation, file, etag, contents) => {
      assert.equal(lock, true, 'the active settings revision must remain locked through each mutation');
      const record = { operation, file, etag };
      operations.push(record);
      const after = await interceptor?.(record);
      if (state.get(file)?.etag !== etag) throw new DavHttpError(412);
      if (operation === 'DELETE') state.delete(file);
      else set(file, contents);
      await after?.();
      return {};
    };
    if (!sourceDeleted) set(source, reducedSource);
    set(destination, newDestination);
    const target = {
      endpoint: 'https://dav.example.test/gtd/', account: randomUUID(), revision: randomUUID(),
      active: () => true,
      async lockSettings() {
        if (lock) return undefined;
        lock = true;
        return async () => { lock = false; };
      },
      storage: {
        async get(file) {
          operations.push({ operation: 'GET', file, text: read(file) });
          return state.get(file);
        },
        update: (file, bytes, etag) => mutate('UPDATE', file, etag, bytes),
        create: (file, bytes) => mutate('CREATE', file, undefined, bytes),
        remove: (file, etag) => mutate('DELETE', file, etag),
      },
    };
    const forwardSteps = [
      { file: destination, before: null, after: inspect(destination) },
      { file: source, before: initialSource, after: inspect(source) },
    ];
    await rememberWebDavUndo(root, target, randomUUID(), 'Move the action from Inbox to Todo.', forwardSteps);
    const preview = await latestWebDavUndo(root, target);
    return { target, preview, operations, read, set, intercept: (callback) => { interceptor = callback; },
      apply: (approved = preview, originalTarget = target) => applyWebDavUndo(root, originalTarget, approved.revision),
      writes: () => operations.filter(({ operation }) => operation !== 'GET'),
    };
  }

  await t.test('verifies restoration of the source before removing a newly created destination', async () => {
    const run = await scenario();
    assert.deepEqual(run.preview.files, [source, destination]);
    assert.equal(run.preview.partial, false);
    assert.equal(run.operations.length, 0, 'preview performs no DAV writes or reads');
    assert.equal((await run.apply()).status, 'undone');
    assert.deepEqual(run.writes().map(({ operation, file }) => [operation, file]), [['UPDATE', source], ['DELETE', destination]]);
    const sourceUpdate = run.operations.findIndex(({ operation }) => operation === 'UPDATE');
    const destinationDelete = run.operations.findIndex(({ operation }) => operation === 'DELETE');
    assert.ok(run.operations.slice(sourceUpdate + 1, destinationDelete).some(({ operation, file, text }) =>
      operation === 'GET' && file === source && text === initialSource));
    assert.equal(run.read(source), initialSource);
    assert.equal(run.read(destination), undefined);
    assert.equal(await latestWebDavUndo(root, run.target), undefined);
    assert.equal((await run.apply()).status, 'changed');
  });

  await t.test('restores a forward-deleted resource using conditional creation', async () => {
    const run = await scenario({ sourceDeleted: true });
    assert.equal((await run.apply()).status, 'undone');
    assert.deepEqual(run.writes().map(({ operation }) => operation), ['CREATE', 'DELETE']);
    assert.equal(run.read(source), initialSource);
  });

  await t.test('preserves a newer destination even when its bytes are unchanged', async () => {
    const run = await scenario();
    run.set(destination, newDestination);
    assert.equal((await run.apply()).status, 'conflict');
    assert.deepEqual(run.writes(), []);
    assert.equal(run.read(source), reducedSource);
    assert.equal(run.read(destination), newDestination);
  });

  await t.test('preserves the backup copy when source restoration conflicts', async () => {
    const run = await scenario();
    run.intercept(({ file }) => { if (file === source) run.set(file, 'External source change\n'); });
    assert.equal((await run.apply()).status, 'conflict');
    assert.deepEqual(run.writes().map(({ file }) => file), [source]);
    assert.equal(run.read(source), 'External source change\n');
    assert.equal(run.read(destination), newDestination);
  });

  await t.test('keeps restored source and a newer destination when conditional removal conflicts', async () => {
    const run = await scenario();
    run.intercept(({ file }) => { if (file === destination) run.set(file, 'External destination change\n'); });
    assert.equal((await run.apply()).status, 'partial');
    assert.equal(run.read(source), initialSource);
    assert.equal(run.read(destination), 'External destination change\n');
    assert.equal((await run.apply(await latestWebDavUndo(root, run.target))).status, 'partial');
    assert.deepEqual(run.writes().map(({ file }) => file), [source, destination]);
  });

  await t.test('recognizes an applied source restore after its response is lost', async () => {
    const run = await scenario();
    run.intercept(({ file }) => file === source ? () => { throw new Error('Lost response'); } : undefined);
    assert.equal((await run.apply()).status, 'undone');
    assert.deepEqual(run.writes().map(({ file }) => file), [source, destination]);
  });

  await t.test('keeps the copy while source restoration is uncertain and finishes after the server recovers', async () => {
    const run = await scenario();
    run.intercept(() => { throw new Error('Unknown outcome'); });
    assert.equal((await run.apply()).status, 'partial');
    assert.equal(run.read(destination), newDestination);
    await assert.rejects(clearWebDavUndo(root, run.target), /interrupted WebDAV Undo/u);
    await assert.rejects(assertWebDavUndoAvailable(root, run.target), /interrupted WebDAV Undo/u);
    const preview = await latestWebDavUndo(root, run.target);
    assert.equal(preview.partial, true);
    assert.equal((await run.apply(preview)).status, 'partial');
    assert.deepEqual(run.writes().map(({ file }) => file), [source, source]);
    run.intercept(undefined);
    assert.equal((await run.apply(await latestWebDavUndo(root, run.target))).status, 'undone');
    assert.equal(run.read(source), initialSource);
    assert.equal(run.read(destination), undefined);
  });

  await t.test('a locked list does not block later changes and Undo can run after it is unlocked', async () => {
    const run = await scenario();
    run.intercept(() => { throw new DavHttpError(423); });
    const locked = await run.apply();
    assert.equal(locked.status, 'conflict');
    assert.match(locked.message, /locked inbox\.txt/u);
    await assertWebDavUndoAvailable(root, run.target);
    run.intercept(undefined);
    assert.equal((await run.apply(await latestWebDavUndo(root, run.target))).status, 'undone');
  });

  await t.test('discarding an interrupted Undo keeps the current versions and allows other changes', async () => {
    const run = await scenario();
    run.intercept(({ file }) => { if (file === destination) throw new DavHttpError(403); });
    assert.equal((await run.apply()).status, 'partial');
    await assert.rejects(assertWebDavUndoAvailable(root, run.target), /interrupted WebDAV Undo/u);
    const writes = run.writes().length;
    assert.equal(await discardWebDavUndo(root, run.target, 'stale'), false);
    assert.equal(await discardWebDavUndo(root, run.target, (await latestWebDavUndo(root, run.target)).revision), true);
    await assertWebDavUndoAvailable(root, run.target);
    assert.equal(run.writes().length, writes);
    assert.equal(run.read(destination), newDestination);
  });

  await t.test('rejects an old approval after a settings change and scopes the journal by account', async () => {
    const run = await scenario();
    assert.equal(await latestWebDavUndo(root, { ...run.target, account: 'different' }), undefined);
    assert.equal(await latestWebDavUndo(root, { ...run.target, endpoint: 'https://dav.example.test/other/' }), undefined);
    const connectedAgain = { ...run.target, revision: randomUUID() };
    assert.equal((await run.apply(run.preview, connectedAgain)).status, 'changed');
    assert.deepEqual(run.writes(), []);
    await clearWebDavUndo(root, run.target);
    assert.equal(await latestWebDavUndo(root, run.target), undefined);
  });

  await t.test('verifies restoration on either service before removing the copy on the other', async () => {
    const calendar = { url: 'https://calendar.example.test/tasks/', name: 'Test calendar', visible: true, access: 'writable' };
    const url = calendar.url + 'fixture.ics';
    const data = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//PlainDo Test//EN', 'BEGIN:VEVENT', 'UID:fixture',
      'DTSTAMP:20260901T103000Z', 'DTSTART:20260902T120000Z', 'SUMMARY:Move this action', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
    for (const restoreCalendar of [false, true]) {
      const run = await scenario();
      const account = { id: randomUUID(), login: { endpoint: calendar.url, username: 'fixture', password: 'synthetic' }, calendars: [calendar] };
      let event = restoreCalendar ? null : { text: data, etag: '"event-confirmed"' };
      const transport = async (request) => {
        assert.equal(request.url, url);
        run.operations.push({ operation: request.method, file: 'event', text: event?.text });
        if (request.method === 'GET') return event ? { status: 200, ...event } : { status: 404 };
        if (request.method === 'DELETE') {
          assert.equal(request.etag, event.etag);
          event = null;
          return { status: 204 };
        }
        assert.equal(request.method, 'PUT');
        assert.equal(request.create, true);
        assert.equal(event, null);
        event = { text: request.body, etag: '"event-restored"' };
        return { status: 201 };
      };
      account.transport = { events: transport };
      const state = { accounts: [account], defaultCalendar: null };
      const eventStep = { kind: 'event', calendarId: calendarId(account.id, calendar.url), calendar: calendar.url, url,
        before: restoreCalendar ? data : null, after: event ? { data: event.text, etag: event.etag } : null };
      const file = restoreCalendar ? destination : source;
      const saved = await run.target.storage.get(file);
      const listStep = { file, before: restoreCalendar ? null : initialSource,
        after: { hash: fileRevision(saved.bytes), etag: saved.etag } };
      await rememberWebDavUndo(root, run.target, randomUUID(), 'Transfer between the task list and calendar.',
        restoreCalendar ? [listStep, eventStep] : [eventStep, listStep]);
      const preview = await latestWebDavUndo(root, run.target);
      assert.equal(preview.includesCalendar, true);
      const disabled = { ...account, calendars: [{ ...calendar, mode: 'read-only' }] };
      assert.equal((await applyWebDavUndo(root, run.target, preview.revision, { ...state, accounts: [disabled] })).status, 'conflict');
      assert.deepEqual(run.writes(), []);
      assert.equal((await applyWebDavUndo(root, run.target, preview.revision, state)).status, 'undone');
      const restored = restoreCalendar ? 'event' : source;
      const deleted = restoreCalendar ? destination : 'event';
      const firstWrite = run.operations.findIndex(({ operation }) => operation !== 'GET');
      const copyRemoval = run.operations.findIndex(({ operation }) => operation === 'DELETE');
      assert.equal(run.operations[firstWrite].file, restored);
      assert.equal(run.operations[copyRemoval].file, deleted);
      assert.ok(run.operations.slice(firstWrite + 1, copyRemoval).some(({ operation, file, text }) =>
        operation === 'GET' && file === restored && text === (restoreCalendar ? data : initialSource)));
      assert.equal(event?.text, restoreCalendar ? data : undefined);
      assert.equal(run.read(file), restoreCalendar ? undefined : initialSource);
    }
  });
});

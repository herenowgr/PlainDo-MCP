import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { connectToCollection, createFixture } from '../scripts/stdio-test-support.mjs';
import { openCalendarSetup } from '../dist/calendar-setup.js';
import { createCollectionSetup } from '../dist/webdav-setup.js';

const fakeDav = String.raw`
const realFetch = globalThis.fetch;
const entry = (path, collection) => '<D:response><D:href>' + path + '</D:href><D:propstat><D:prop><D:resourcetype>' +
  (collection ? '<D:collection/>' : '') + '</D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>';
const root = '/gtd/Shared%20lists/';
const directories = new Set(['/gtd/', root, root + 'files/', root + 'files/Nested/', root + 'checklists/']);
const files = new Map([
  [root + 'inbox.txt', 'Read the WebDAV inbox\n'],
  [root + 'todo.txt', 'Do the weekly review file:checklists/Managed.txt id:weekly t:2026-12-14 rec:+1w plaindo-weekly:reset\n' +
    'Inspect a linked file +remote file:files/Nested/photo.png due:2026-12-14\n'],
  [root + 'projects.txt', 'Finish remote review +remote\n'],
  [root + 'files/Nested/Meeting%20notes.md', '# WebDAV notes\n'],
  [root + 'files/Nested/photo.png', null],
  [root + 'checklists/Managed.txt', 'x Review Projects\n'],
  [root + 'checklists/weekly-review.txt', 'Review Projects\nx Review Next Actions\n'],
]);
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.origin !== 'https://dav.example.test') return realFetch(input, init);
  if (new Headers(init.headers).get('authorization') !== 'Basic ' + Buffer.from('fixture:sample-password').toString('base64')) {
    return new Response(null, { status: 401 });
  }
  if (init.method === 'PROPFIND') {
    const path = url.pathname;
    const directory = path.endsWith('/') ? path : path + '/';
    const collection = directories.has(directory);
    if (!collection && !files.has(path)) return new Response(null, { status: 404 });
    const children = collection && new Headers(init.headers).get('depth') === '1'
      ? [...directories, ...files.keys()].filter((child) => child.startsWith(directory) && child !== directory &&
        !child.slice(directory.length).replace(/\/$/u, '').includes('/'))
        .map((child) => entry(child, directories.has(child))).join('') : '';
    return new Response('<D:multistatus xmlns:D="DAV:">' + entry(collection ? directory : path, collection) + children + '</D:multistatus>', { status: 207 });
  }
  if (init.method === 'GET') {
    if (url.pathname.startsWith(root + '.gtd/') || files.get(url.pathname) === null) {
      throw new Error('The WebDAV tool attempted to download private state or binary content.');
    }
    return files.has(url.pathname) ? new Response(files.get(url.pathname)) : new Response(null, { status: 404 });
  }
  throw new Error('The WebDAV setup attempted a mutation.');
};
`;

test('MCP settings connects and browses a WebDAV collection, with local-only tools disabled', { timeout: 45_000 }, async (t) => {
  const folder = await createFixture(t);
  const preload = join(await createFixture(t), 'dav.mjs');
  await writeFile(preload, fakeDav);
  const localInbox = join(folder, 'inbox.txt');
  await writeFile(localInbox, 'Local task remains\n');
  const connect = () => connectToCollection(t, folder, undefined, ['--import', pathToFileURL(preload).href]);
  let client = await connect();
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  const toolNames = async () => (await client.listTools()).tools.map(({ name }) => name);

  async function setup(args) {
    const result = await call('open_mcp_settings', args);
    assert.equal(result.isError, undefined);
    const url = new URL(result.structuredContent.url);
    assert.equal(url.hostname, '127.0.0.1');
    assert.equal(url.pathname, '/settings');
    assert.equal(url.search, '');
    const preview = await fetch(url.origin + url.pathname + '?preview=1');
    assert.equal(preview.headers.get('cache-control'), 'no-store');
    const previewHtml = await preview.text();
    assert.match(previewHtml, /MCP settings/u);
    assert.ok(!previewHtml.includes('dav.example.test'));
    assert.match(await (await fetch(new URL('/calendar', url))).text(), /Calendar settings/u);
    let token = url.hash.slice(1);
    const send = async (input, origin = url.origin) => fetch(new URL('/collection-session', url), {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'X-PlainDo-Session': token },
      body: JSON.stringify(input),
    });
    const command = async (input) => {
      const response = await send(input);
      const value = await response.json();
      assert.equal(response.status, 200, value.message);
      if (value.token) token = value.token;
      return value;
    };
    const singleUse = token;
    assert.equal((await send({ operation: 'claim' }, 'https://other.example.test')).status, 403);
    const state = await command({ operation: 'claim' });
    assert.notEqual(token, singleUse);
    assert.ok(!JSON.stringify(state).includes('sample-password'));
    return { command, state };
  }

  const invalid = await call('open_mcp_settings', { webdav_url: 'https://fixture:password@dav.example.test/' });
  assert.equal(invalid.isError, true);
  const cancelled = await setup({ webdav_url: 'https://dav.example.test/gtd' });
  assert.equal(cancelled.state.suggestedEndpoint, 'https://dav.example.test/gtd/');
  assert.equal(cancelled.state.mode, 'local');
  await cancelled.command({ operation: 'cancel' });
  assert.equal((await call('mcp_setup_status')).structuredContent.status, 'cancelled');
  assert.equal((await call('list_tasks', { list: 'inbox' })).structuredContent.records[0].description, 'Local task remains');

  const page = await setup();
  assert.equal(page.state.mode, 'local');
  const initial = await page.command({
    operation: 'test', endpoint: 'https://dav.example.test/gtd/', username: 'fixture',
    password: 'sample-password', rememberPassword: false,
  });
  const child = initial.collections.find(({ name }) => name === 'Shared lists');
  assert.ok(child);
  const nested = await page.command({ operation: 'browse', collectionId: child.id });
  const returned = await page.command({ operation: 'browse', collectionId: initial.collections[0].id });
  assert.equal(returned.collections.length, 2);
  assert.notEqual(nested.collections[0].id, child.id);
  const current = await page.command({ operation: 'browse', collectionId: returned.collections[1].id });
  await page.command({ operation: 'save', collectionId: current.collections[0].id });
  assert.equal((await call('mcp_setup_status')).structuredContent.status, 'saved');

  const remote = (await call('list_tasks', { list: 'inbox' })).structuredContent;
  assert.equal(remote.records[0].description, 'Read the WebDAV inbox');
  const diagnostics = (await call('check_collection')).structuredContent;
  assert.equal(diagnostics.folderError, null);
  assert.ok(diagnostics.found.includes('inbox.txt'));
  assert.equal((await call('search', { query: 'linked file' })).structuredContent.records[0].description, 'Inspect a linked file');
  assert.ok((await call('list_next_actions')).structuredContent.records.some(({ description }) => description === 'Inspect a linked file'));
  assert.ok((await call('list_projects')).structuredContent.projects.some(({ description }) => description === 'Finish remote review'));
  const agenda = (await call('today', { date: '2026-12-14', timezone: 'UTC' })).structuredContent;
  assert.equal(agenda.inboxCount, 1);
  assert.ok(agenda.due.some(({ description }) => description === 'Inspect a linked file'));
  const inventory = (await call('list_collection_attachments')).structuredContent;
  assert.deepEqual(inventory.files, [
    { path: 'files/Nested/Meeting notes.md', kind: 'text' }, { path: 'files/Nested/photo.png', kind: 'attachment' },
  ]);
  const catalog = (await call('read_collection_file')).structuredContent;
  assert.deepEqual(catalog.checklists, ['checklists/Managed.txt', 'checklists/weekly-review.txt']);
  assert.deepEqual(catalog.templates, []);
  const readFileTool = async (path) => (await call('read_collection_file', { path })).structuredContent;
  assert.equal((await readFileTool('file:files/Nested/Meeting%20notes.md')).text, '# WebDAV notes\n');
  assert.equal((await readFileTool('files/Nested/photo.png')).kind, 'attachment');
  assert.equal((await readFileTool('checklists/weekly-review.txt')).kind, 'checklist');
  assert.equal((await readFileTool('files/missing.txt')).code, 'COLLECTION_FILE_UNREADABLE');

  const review = async (path) => (await call('weekly_review', path ? { path } : {})).structuredContent;
  const managed = await review();
  assert.equal(managed.status, 'reset_unverified');
  assert.equal(managed.reviewDate, '2026-12-14');
  assert.ok(!('progress' in managed) && !('prepare' in managed));
  const standalone = await review('checklists/weekly-review.txt');
  assert.deepEqual(standalone.progress, { checked: 1, total: 2 });
  assert.equal(standalone.nextItem.text, 'Review Projects');
  assert.deepEqual(standalone.guidance, { read: [{ tool: 'list_projects', arguments: {} }] });
  assert.ok(!('markDone' in standalone));
  assert.deepEqual(await review('checklists/missing.txt'), { path: 'checklists/missing.txt', status: 'missing_checklist' });
  assert.ok(!(await toolNames()).includes('edit_record_relationships'));
  const cachedWriteTool = await call('edit_record_relationships')
    .catch((error) => ({ isError: true, content: [{ text: error.message }] }));
  assert.equal(cachedWriteTool.isError, true);
  assert.match(cachedWriteTool.content[0].text, /not found|disabled/u);
  assert.ok((await toolNames()).includes('transfer_calendar_item'));
  assert.ok(!(await toolNames()).includes('prepare_weekly_review'));
  assert.ok((await toolNames()).includes('open_calendar_settings'));
  assert.equal(await readFile(localInbox, 'utf8'), 'Local task remains\n');

  await client.close();
  client = await connect();
  const disconnected = await call('list_tasks', { list: 'inbox' });
  assert.equal(disconnected.isError, true);
  assert.match(disconnected.structuredContent.message, /WEBDAV_RECONNECT_REQUIRED/u);
  assert.ok(!(await toolNames()).includes('edit_record_relationships'));
  const reconnect = await setup();
  assert.equal(reconnect.state.mode, 'webdav');
  assert.ok(!('password' in reconnect.state));
  await reconnect.command({ operation: 'use_local' });
  assert.ok((await toolNames()).includes('edit_record_relationships'));
  assert.equal((await call('list_tasks', { list: 'inbox' })).structuredContent.records[0].description, 'Local task remains');
});

test('WebDAV tools apply exact approved changes and respect resource versions', { timeout: 45_000 }, async (t) => {
  const folder = await createFixture(t);
  const fixture = await createFixture(t);
  const preload = join(fixture, 'dav.mjs');
  const localInbox = join(folder, 'inbox.txt');
  const inbox = join(fixture, 'remote-inbox.txt');
  const todo = join(fixture, 'remote-todo.txt');
  const done = join(fixture, 'remote-done.txt');
  const contexts = join(fixture, 'remote-contexts.txt');
  const projects = join(fixture, 'remote-projects.txt');
  await writeFile(localInbox, 'Local Inbox stays here\n');
  await writeFile(inbox, '\uFEFFRemote Inbox\r\n');
  await writeFile(preload, fakeDav + String.raw`
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
const resources = new Map(Object.entries(${JSON.stringify({ 'inbox.txt': inbox, 'todo.txt': todo, 'done.txt': done, 'contexts.txt': contexts, 'projects.txt': projects })}));
const fixtureFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const prefix = 'https://dav.example.test/gtd/Shared%20lists/';
  const path = String(input).startsWith(prefix) && resources.get(String(input).slice(prefix.length));
  if (!path) return fixtureFetch(input, init);
  const current = await readFile(path).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  const version = current ? '"' + createHash('sha256').update(current).digest('hex') + '"' : undefined;
  if (init.method === 'GET') {
    if (!current) return new Response(null, { status: 404 });
    return new Response(current, { headers: { ETag: current.includes('Weak ETag') ? 'W/' + version : version } });
  }
  const headers = new Headers(init.headers);
  if (init.method !== 'PUT' || (current ? headers.get('if-match') !== version : headers.get('if-none-match') !== '*')) {
    return new Response(null, { status: 412 });
  }
  const bytes = new Uint8Array(await new Response(init.body).arrayBuffer());
  const next = new TextDecoder().decode(bytes);
  const attempt = async (text) => {
    if (!next.includes(text) || current?.includes(text)) return 0;
    const count = Number(await readFile(path + '.' + text, 'utf8').catch(() => '0')) + 1;
    await writeFile(path + '.' + text, String(count));
    return count;
  };
  if (next.includes('Locked Inbox')) return new Response(null, { status: 423 });
  if (await attempt('Offline capture') === 1) throw new Error('Simulate a lost connection before saving.');
  if (next.includes('Server conflict')) {
    await writeFile(path, Buffer.concat([current, Buffer.from('Independent change\r\n')]));
    return new Response(null, { status: 412 });
  }
  await writeFile(path, bytes);
  if ((next.match(/Lost response/gu)?.length ?? 0) > (current?.toString('utf8').match(/Lost response/gu)?.length ?? 0)) {
    throw new Error('Simulate a lost response after saving.');
  }
  if (String(input).endsWith('/todo.txt') && next.includes('Recoverable move') && !current?.includes('Recoverable move')) {
    throw new Error('Simulate a lost response after writing the destination.');
  }
  return new Response(null, { status: 204 });
};
`);

  let action = 'decline';
  let externalEdit = false;
  let prompts = 0;
  const approve = async ({ params }) => {
    prompts += 1;
    assert.match(params.message, /(?:(?:WebDAV Inbox|in inbox\.txt|Resume .+ request .+|Undo the latest change|Stop tracking .+ request .+) at |WebDAV collection: )https:\/\/dav\.example\.test\/gtd\/Shared%20lists\//u);
    if (externalEdit) await writeFile(inbox, '\uFEFFRemote Inbox\r\nExternal edit\r\n');
    return action === 'accept' ? { action, content: { confirm: true } } : { action };
  };
  const connect = (approval) => connectToCollection(t, folder, approval, ['--import', pathToFileURL(preload).href]);
  let client = await connect();
  const call = (name, args = {}) => client.callTool({ name, arguments: args });

  async function useWebDav() {
    const url = new URL((await call('open_mcp_settings')).structuredContent.url);
    let token = url.hash.slice(1);
    const post = async (operation, rest = {}) => {
      const response = await fetch(url.origin + '/collection-session', { method: 'POST',
        headers: { Origin: url.origin, 'Content-Type': 'application/json', 'X-PlainDo-Session': token },
        body: JSON.stringify({ operation, ...rest }) });
      const body = await response.json();
      assert.equal(response.status, 200, body.message);
      if (body.token) token = body.token;
      return body;
    };
    await post('claim');
    const { collections } = await post('test', { endpoint: 'https://dav.example.test/gtd/Shared%20lists/', username: 'fixture',
      password: 'sample-password', rememberPassword: false });
    await post('save', { collectionId: collections[0].id });
  }

  const capture = (text, request_id = randomUUID()) => call('add_to_inbox', { text, request_id });
  await useWebDav();
  assert.equal((await capture('No approval form')).structuredContent.code, 'APPROVAL_FORM_UNAVAILABLE');
  assert.equal(await readFile(inbox, 'utf8'), '\uFEFFRemote Inbox\r\n');
  await client.close();

  client = await connect(approve);
  await useWebDav();
  assert.equal((await capture('Declined item')).structuredContent.status, 'declined');
  assert.equal(await readFile(inbox, 'utf8'), '\uFEFFRemote Inbox\r\n');
  action = 'accept';
  externalEdit = true;
  assert.equal((await capture('Stale preview')).structuredContent.code, 'WEBDAV_CAPTURE_CHANGED');
  externalEdit = false;
  const approvedId = randomUUID();
  const added = await capture('Approved item', approvedId);
  assert.equal(added.structuredContent.status, 'added');
  const expected = '\uFEFFRemote Inbox\r\nExternal edit\r\n' + added.structuredContent.record + '\r\n';
  assert.equal(await readFile(inbox, 'utf8'), expected);
  assert.equal((await capture('Approved item', approvedId)).structuredContent.status, 'added');
  assert.equal((await capture('Different item', approvedId)).structuredContent.code, 'REQUEST_ID_CONFLICT');
  assert.equal(await readFile(inbox, 'utf8'), expected);
  const lostId = randomUUID();
  assert.equal((await capture('Lost response', lostId)).structuredContent.code, 'WEBDAV_CAPTURE_UNCONFIRMED');
  await client.close();
  client = await connect(approve);
  await useWebDav();
  assert.equal((await capture('Lost response', lostId)).structuredContent.status, 'added');
  assert.equal((await readFile(inbox, 'utf8')).match(/Lost response/gu).length, 1);
  const offlineId = randomUUID();
  assert.equal((await capture('Offline capture', offlineId)).structuredContent.code, 'WEBDAV_CAPTURE_UNCONFIRMED');
  assert.doesNotMatch(await readFile(inbox, 'utf8'), /Offline capture/u);
  assert.equal((await capture('Offline capture', offlineId)).structuredContent.status, 'added');
  assert.equal((await readFile(inbox, 'utf8')).match(/Offline capture/gu).length, 1);
  const locked = await capture('Locked Inbox');
  assert.equal(locked.structuredContent.code, 'WEBDAV_CAPTURE_DENIED');
  assert.match(locked.structuredContent.message, /locked the Inbox/u);
  const conflictId = randomUUID();
  assert.equal((await capture('Server conflict', conflictId)).structuredContent.code, 'WEBDAV_CAPTURE_CHANGED');
  assert.equal((await capture('Server conflict', conflictId)).structuredContent.code, 'WEBDAV_CAPTURE_CHANGED');
  assert.equal((await readFile(inbox, 'utf8')).match(/Independent change/gu).length, 1);
  assert.doesNotMatch(await readFile(inbox, 'utf8'), /Server conflict/u);
  await writeFile(inbox, 'Weak ETag\n');
  assert.equal((await capture('Require a strong ETag')).structuredContent.code, 'WEBDAV_VERSION_REQUIRED');
  assert.equal(await readFile(inbox, 'utf8'), 'Weak ETag\n');
  await unlink(inbox);
  const created = await capture('Create Inbox');
  assert.equal(created.structuredContent.status, 'added');
  assert.equal(await readFile(inbox, 'utf8'), created.structuredContent.record);

  const source = async () => (await call('list_tasks', { list: 'inbox' })).structuredContent.records[0].source;
  const edit = async (description) => call('edit_record', { source: await source(), description });
  action = 'decline';
  assert.equal((await edit('Declined edit')).structuredContent.status, 'declined');
  assert.equal(await readFile(inbox, 'utf8'), created.structuredContent.record);
  action = 'accept';
  externalEdit = true;
  assert.equal((await edit('Stale edit')).structuredContent.code, 'RECORD_CONFLICT');
  assert.doesNotMatch(await readFile(inbox, 'utf8'), /Stale edit/u);
  externalEdit = false;
  const updated = await edit('Updated remote item');
  assert.equal(updated.structuredContent.status, 'updated');
  assert.match(await readFile(inbox, 'utf8'), /Updated remote item/u);
  assert.match(await readFile(inbox, 'utf8'), /External edit/u);
  const lockedEdit = await edit('Locked Inbox edit');
  assert.equal(lockedEdit.structuredContent.code, 'WEBDAV_WRITE_REFUSED');
  assert.match(lockedEdit.structuredContent.message, /locked inbox\.txt.*not changed/u);
  assert.doesNotMatch(await readFile(inbox, 'utf8'), /Locked Inbox edit/u);
  const recoveredEdit = await edit('Lost response edit');
  assert.equal(recoveredEdit.structuredContent.status, 'updated');
  assert.equal((await readFile(inbox, 'utf8')).match(/Lost response edit/gu).length, 1);

  assert.equal((await capture('Move via WebDAV @office')).structuredContent.status, 'added');
  const selectedRecord = async (list, description) => {
    const { records } = (await call('list_tasks', { list })).structuredContent;
    return records.find((record) => record.description === description).source;
  };
  const move = { request_id: randomUUID(), source: await selectedRecord('inbox', 'Move via WebDAV'), destination: 'todo.txt' };
  const moved = (await call('organize_record', move)).structuredContent;
  assert.equal(moved.status, 'organized', JSON.stringify(moved));
  assert.equal((await call('organize_record', move)).structuredContent.status, 'organized');
  assert.doesNotMatch(await readFile(inbox, 'utf8'), /Move via WebDAV/u);
  assert.equal((await readFile(todo, 'utf8')).match(/Move via WebDAV/gu).length, 1);
  const rename = { request_id: randomUUID(), change: { kind: 'context', from: 'office', to: 'focus' } };
  assert.equal((await call('rename_tag', rename)).structuredContent.status, 'renamed');
  assert.match(await readFile(todo, 'utf8'), /@focus/u);
  assert.match(await readFile(contexts, 'utf8'), /focus/u);
  const complete = { request_id: randomUUID(), action: { kind: 'complete', source: await selectedRecord('todo', 'Move via WebDAV') } };
  assert.equal((await call('apply_record_lifecycle', complete)).structuredContent.status, 'applied');
  assert.doesNotMatch(await readFile(todo, 'utf8'), /Move via WebDAV/u);
  assert.match(await readFile(done, 'utf8'), /Move via WebDAV/u);
  const remove = { request_id: randomUUID(), source: await selectedRecord('inbox', 'Lost response edit') };
  assert.equal((await call('delete_record', remove)).structuredContent.status, 'deleted');
  assert.doesNotMatch(await readFile(inbox, 'utf8'), /Lost response edit/u);

  assert.equal((await capture('Recoverable move')).structuredContent.status, 'added');
  const interrupted = { request_id: randomUUID(), source: await selectedRecord('inbox', 'Recoverable move'), destination: 'todo.txt' };
  assert.equal((await call('organize_record', interrupted)).structuredContent.code, 'ORGANIZATION_UNCONFIRMED');
  assert.match(await readFile(inbox, 'utf8'), /Recoverable move/u);
  assert.match(await readFile(todo, 'utf8'), /Recoverable move/u);
  const pending = (await call('list_pending_writes')).structuredContent.operations;
  const pendingMove = pending.find(({ requestId }) => requestId === interrupted.request_id);
  assert.equal(pendingMove.nextAction, 'resume');
  assert.deepEqual(pendingMove.files, [{ file: 'todo.txt', state: 'saved' }, { file: 'inbox.txt', state: 'pending' }]);
  assert.equal((await call('resume_pending_write', { request_id: interrupted.request_id })).structuredContent.status, 'resumed');
  assert.doesNotMatch(await readFile(inbox, 'utf8'), /Recoverable move/u);
  assert.equal((await readFile(todo, 'utf8')).match(/Recoverable move/gu).length, 1);
  assert.deepEqual((await call('list_pending_writes')).structuredContent.operations, []);
  const undoPreview = (await call('undo_last_change', { preview_only: true })).structuredContent;
  assert.equal(undoPreview.status, 'preview');
  assert.match(undoPreview.message, /Recoverable move/u);
  assert.equal((await call('undo_last_change')).structuredContent.status, 'undone');
  assert.match(await readFile(inbox, 'utf8'), /Recoverable move/u);
  assert.doesNotMatch(await readFile(todo, 'utf8'), /Recoverable move/u);
  assert.equal(await readFile(localInbox, 'utf8'), 'Local Inbox stays here\n');
  const dismissed = { request_id: randomUUID(), source: await selectedRecord('inbox', 'Recoverable move'), destination: 'todo.txt' };
  assert.equal((await call('organize_record', dismissed)).structuredContent.code, 'ORGANIZATION_UNCONFIRMED');
  const kept = [await readFile(inbox, 'utf8'), await readFile(todo, 'utf8')];
  assert.equal((await call('resume_pending_write', { request_id: dismissed.request_id, dismiss: true })).structuredContent.status, 'dismissed');
  assert.deepEqual((await call('list_pending_writes')).structuredContent.operations, []);
  assert.deepEqual([await readFile(inbox, 'utf8'), await readFile(todo, 'utf8')], kept);
  assert.equal(prompts, 24);
});

test('an expired collection session discards the suggested endpoint and closes the temporary link', async () => {
  const noCommit = () => { throw new Error('An expired session must never commit a setting.'); };
  const setup = createCollectionSetup(undefined, false, noCommit, undefined, 'https://dav.example.test/gtd/');
  const calendar = { defaultCalendar: null, accounts: [] };
  const session = await openCalendarSetup(calendar, noCommit, undefined, 30, false, setup);
  const deadline = setTimeout(session.close, 3000);
  try {
    assert.deepEqual(await session.completion, { status: 'expired' });
    await assert.rejects(fetch(session.url));
  } finally { clearTimeout(deadline); }
});

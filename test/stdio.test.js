import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, cp, link, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { deletionImpact, emptyCollection, readRecords } from '@plaindo/gtdtxt-core';

import { readCollection } from '../dist/collection.js';
import { collectionDate, createCollectionDateFormatter } from '../dist/collection-date.js';
import { connectToCollection, createFixture, exitAtListReplacement } from '../scripts/stdio-test-support.mjs';
import { protectWindowsObject, readWindowsAccess, WindowsAccessError } from '../dist/windows-acl.js';

const entryPoint = fileURLToPath(new URL('../dist/server.js', import.meta.url));

function runCli(...args) {
  const { status, stdout, stderr, error } = spawnSync(process.execPath, [entryPoint, ...args], {
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.ifError(error);
  return { status, stdout, stderr };
}

test('POSIX writes reject shared permissions and preserve the original file mode', {
  timeout: 10_000, skip: !['darwin', 'linux'].includes(process.platform),
}, async (t) => {
  const folder = await createFixture(t);
  const inbox = join(folder, 'inbox.txt');
  await writeFile(inbox, 'Existing item\n');
  const client = await connectToCollection(t, folder, async () => ({ action: 'accept', content: { confirm: true } }));
  const capture = () => client.callTool({
    name: 'add_to_inbox', arguments: { text: 'New Linux item', request_id: randomUUID() },
  });

  await chmod(folder, 0o770);
  assert.equal((await capture()).structuredContent.status, 'write_failed');
  await chmod(folder, 0o700);
  await chmod(inbox, 0o660);
  assert.equal((await capture()).structuredContent.status, 'write_failed');
  assert.equal(await readFile(inbox, 'utf8'), 'Existing item\n');

  await chmod(inbox, 0o640);
  const saved = (await capture()).structuredContent;
  assert.equal(saved.status, 'added');
  assert.match(saved.record, /^\d{4}-\d{2}-\d{2} New Linux item$/u);
  const updated = `Existing item\n${saved.record}\n`;
  assert.equal((await stat(inbox)).mode & 0o777, 0o640);
  assert.equal(await readFile(inbox, 'utf8'), updated);

  const journal = join(folder, '.gtd', 'mcp');
  assert.equal((await stat(journal)).mode & 0o777, 0o700);
  await chmod(journal, 0o750);
  assert.equal((await capture()).structuredContent.status, 'write_failed');
  assert.equal(await readFile(inbox, 'utf8'), updated);
});

test('initializes, pings, and checks the collection over stdio', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const todo = join(folder, 'todo.txt');
  const text = 'Να γράψω σημειώσεις\r\nΝα στείλω μήνυμα\r\n';
  await writeFile(todo, text);
  await writeFile(join(folder, 'unknown.txt'), 'Outside the GTD.txt list names');

  const client = new Client({ name: 'plaindo-mcp-smoke-test', version: '0.1.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entryPoint, '--folder', folder, '--timezone', 'Europe/Athens'],
  });

  try {
    await client.connect(transport);
    assert.equal(client.getServerVersion()?.name, 'plaindo-mcp');
    const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(client.getServerVersion()?.version, version);
    const instructions = client.getInstructions();
    assert.match(instructions, /draft new GTD\.txt record lines for manual copying, call check_collection/u);
    assert.match(instructions, /creation date in YYYY-MM-DD format on every new line, including projects and tasks/u);
    assert.match(instructions, /immediately after a leading priority/u);
    assert.match(instructions, /preserve the original date \(or its absence\) on existing records/u);
    assert.match(instructions, /Do not write to the collection when the user only asks for lines/u);
    await client.ping();

    const { tools } = await client.listTools();
    assert.match(tools.find(({ name }) => name === 'check_collection').description, /Use today as the creation date for new GTD\.txt record lines drafted for manual copying/u);
    assert.deepEqual(tools.map(({ name }) => name).sort(), [
      'add_to_inbox', 'apply_record_lifecycle', 'calendar_availability', 'calendar_connection_help', 'calendar_setup_status', 'check_collection', 'create_checklist', 'delete_record', 'edit_record', 'edit_record_relationships', 'list_calendar_transfers', 'list_calendars', 'list_collection_attachments', 'list_next_actions', 'list_pending_writes', 'list_projects', 'list_tasks', 'mcp_setup_status', 'open_calendar_settings', 'open_mcp_settings', 'organize_record', 'prepare_weekly_review', 'read_collection_file', 'recover_interrupted_file', 'rename_tag', 'resume_pending_write', 'search',
      'set_checklist_item',
      'today',
      'transfer_calendar_item',
      'undo_last_change',
      'update_checklist',
      'weekly_review',
      'write_calendar_event',
      'write_collection_file',
    ]);
    assert.ok(tools.every(({ name, annotations }) => annotations.readOnlyHint ===
      !['add_to_inbox', 'apply_record_lifecycle', 'create_checklist', 'delete_record', 'edit_record', 'edit_record_relationships', 'open_calendar_settings', 'open_mcp_settings', 'organize_record', 'prepare_weekly_review', 'recover_interrupted_file', 'rename_tag', 'resume_pending_write', 'set_checklist_item', 'transfer_calendar_item', 'undo_last_change', 'update_checklist', 'write_calendar_event', 'write_collection_file'].includes(name)));
    assert.ok(tools.every(({ outputSchema }) => outputSchema?.type === 'object' &&
      (outputSchema.required?.length || outputSchema.anyOf?.length || outputSchema.oneOf?.length)));

    const { lists } = await readCollection(folder);
    assert.equal(lists.length, 9);
    assert.deepEqual(lists.find(({ file }) => file === 'todo.txt'), { file: 'todo.txt', status: 'found', text });

    const first = await client.callTool({ name: 'check_collection', arguments: {} });
    assert.equal(first.isError, false);
    assert.deepEqual(first.structuredContent.found, ['todo.txt']);
    assert.equal(first.structuredContent.missing.length, 8);
    assert.equal(first.structuredContent.timezone, 'Europe/Athens');
    assert.match(first.structuredContent.today, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(JSON.stringify(first).includes('Να γράψω'), false);

    await writeFile(join(folder, 'inbox.txt'), 'External addition\r\n');
    await mkdir(join(folder, 'projects.txt'));
    const second = await client.callTool({ name: 'check_collection', arguments: {} });
    assert.equal(second.isError, true);
    assert.deepEqual(second.structuredContent.found, ['inbox.txt', 'todo.txt']);
    assert.deepEqual(second.structuredContent.unreadable, [{ file: 'projects.txt', reason: 'NOT_A_REGULAR_FILE' }]);
    assert.equal(await readFile(todo, 'utf8'), text);

    const cli = runCli('check', '--folder', folder, '--timezone', 'Europe/Athens');
    assert.equal(cli.status, 1);
    const { today, ...cliResult } = JSON.parse(cli.stdout);
    const { today: toolDate, ...toolResult } = second.structuredContent;
    assert.match(today, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(toolDate, /^\d{4}-\d{2}-\d{2}$/);
    assert.deepEqual(cliResult, toolResult);
  } finally {
    await client.close();
  }
});

test('Undo restores only the latest supported change after restart and preserves a newer edit', { timeout: 20_000 }, async (t) => {
  const folder = await createFixture(t);
  const inbox = join(folder, 'inbox.txt');
  await writeFile(inbox, '\uFEFFOriginal capture\r\n');
  const approve = async () => ({ action: 'accept', content: { confirm: true } });
  const first = await connectToCollection(t, folder, approve);
  const capture = (client, text) => client.callTool({ name: 'add_to_inbox', arguments: { request_id: randomUUID(), text } });
  assert.equal((await capture(first, 'Keep this older item')).structuredContent.status, 'added');
  const before = await readFile(inbox);
  assert.equal((await capture(first, 'Undo only this item')).structuredContent.status, 'added');
  await first.close();
  const second = await connectToCollection(t, folder, approve);
  const undo = () => second.callTool({ name: 'undo_last_change', arguments: {} });
  await second.callTool({ name: 'today', arguments: {} });
  assert.equal((await undo()).structuredContent.status, 'undone');
  assert.deepEqual(await readFile(inbox), before);
  assert.equal((await undo()).structuredContent.status, 'nothing_to_undo');
  assert.equal((await capture(second, 'Another item')).structuredContent.status, 'added');
  const changed = Buffer.concat([await readFile(inbox), Buffer.from('Externally edited\r\n')]);
  await writeFile(inbox, changed);
  assert.equal((await undo()).structuredContent.code, 'UNDO_CONFLICT');
  assert.deepEqual(await readFile(inbox), changed);
});

test('capture prompts for approval, preserves existing bytes, and replays its result without adding a duplicate', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const inbox = join(folder, 'inbox.txt');
  const original = '\uFEFFExisting capture\r\nOne more item';
  await writeFile(inbox, original);
  const text = '(A) Να στείλω μήνυμα';
  let prompts = 0;
  const client = await connectToCollection(t, folder, async ({ params }) => {
    prompts++;
    assert.equal(await readFile(inbox, 'utf8'), original);
    assert.match(params.message, /inbox\.txt\?\n\n\(A\) \d{4}-\d{2}-\d{2} Να στείλω μήνυμα/u);
    return { action: 'accept', content: { confirm: true } };
  });
  const call = (args) => client.callTool({ name: 'add_to_inbox', arguments: args });
  const args = { text, request_id: randomUUID() };
  const first = await call(args);
  assert.equal(first.isError, false);
  assert.equal(first.structuredContent.status, 'added');
  for (const retry of await Promise.all([call(args), call(args)])) {
    assert.deepEqual(retry.structuredContent, first.structuredContent);
  }
  assert.equal((await call({ ...args, text: 'Different capture' })).isError, true);
  assert.equal((await call({ request_id: randomUUID(), text: 'One line\nAnother line' })).isError, true);
  assert.equal(prompts, 1);
  assert.equal(await readFile(inbox, 'utf8'), `${original}\r\n${first.structuredContent.record}`);
  const listed = await client.callTool({ name: 'list_tasks', arguments: { list: 'inbox' } });
  assert.equal(listed.structuredContent.records.at(-1).description, 'Να στείλω μήνυμα');
});

test('capture cannot write when the client cannot present an approval form', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const inbox = join(folder, 'inbox.txt');
  const client = await connectToCollection(t, folder);
  const result = await client.callTool({
    name: 'add_to_inbox', arguments: { text: 'Capture an item', request_id: randomUUID() },
  });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, 'APPROVAL_FORM_UNAVAILABLE');
  await assert.rejects(readFile(inbox), { code: 'ENOENT' });
  assert.deepEqual(await readdir(folder), []);
});

test('capture requires both accept and an explicit true confirmation', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const inbox = join(folder, 'inbox.txt');
  const original = 'Original inbox bytes\r\n';
  await writeFile(inbox, original);
  const responses = [
    { action: 'decline', content: { confirm: true } },
    { action: 'cancel' },
    { action: 'accept', content: { confirm: false } },
    { action: 'accept', content: {} },
  ];
  const client = await connectToCollection(t, folder, () => responses.shift());
  for (let index = 0; index < 4; index++) {
    const request = { name: 'add_to_inbox', arguments: { request_id: randomUUID(), text: 'Do not append this item' } };
    assert.equal((await client.callTool(request)).structuredContent.status, 'declined');
    assert.equal((await client.callTool(request)).structuredContent.status, 'declined');
    assert.equal(await readFile(inbox, 'utf8'), original);
    assert.deepEqual(await readdir(folder), ['inbox.txt']);
  }
  assert.deepEqual(responses, []);
});

test('defer an active project without changing its actions, waiting items or archive', { timeout: 15_000 }, async (t) => {
  const folder = await createFixture(t);
  const project = '2026-12-10 Renovate kitchen +kitchen id:k1 after:other custom:keep';
  const action = '2026-12-10 Choose tiles +kitchen\r\n';
  const waiting = '2026-12-10 Receive samples +kitchen who:Nikos\r\n';
  await writeFile(join(folder, 'projects.txt'), project);
  await writeFile(join(folder, 'todo.txt'), action);
  await writeFile(join(folder, 'waitingfor.txt'), waiting);
  let decision = 'decline';
  const client = await connectToCollection(t, folder, ({ params }) => {
    assert.match(params.message, /somedaymaybe\.txt/u);
    assert.match(params.message, /after:other/u);
    return { action: decision, content: { confirm: decision === 'accept' } };
  });
  const list = (name) => client.callTool({ name: 'list_tasks', arguments: { list: name } });
  const source = (await list('projects')).structuredContent.records[0].source;
  const move = (remove_incompatible) => client.callTool({ name: 'organize_record', arguments: {
    request_id: randomUUID(), source, destination: 'somedaymaybe.txt', remove_incompatible,
  } });
  assert.equal((await move(false)).isError, true);
  assert.equal((await move(true)).structuredContent.status, 'declined');
  assert.equal(await readFile(join(folder, 'projects.txt'), 'utf8'), project);
  await assert.rejects(readFile(join(folder, 'somedaymaybe.txt')), { code: 'ENOENT' });
  decision = 'accept';
  const moved = await move(true);
  assert.equal(moved.isError, false);
  assert.deepEqual(moved.structuredContent.changedFiles, ['somedaymaybe.txt', 'projects.txt']);
  assert.equal(moved.structuredContent.record, '2026-12-10 Renovate kitchen +kitchen id:k1 custom:keep');
  assert.equal((await list('projects')).structuredContent.records.length, 0);
  assert.equal((await list('somedaymaybe')).structuredContent.records[0].id, 'k1');
  assert.equal(await readFile(join(folder, 'todo.txt'), 'utf8'), action);
  assert.equal(await readFile(join(folder, 'waitingfor.txt'), 'utf8'), waiting);
  await assert.rejects(readFile(join(folder, 'done.txt')), { code: 'ENOENT' });
});

test('duplicate and invalid due dates warn across all record reads without blocking actions', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const todo = join(folder, 'todo.txt');
  const original = 'Audit duplicate due:2026-12-11 due:2026-12-20 after:t404\r\nAudit invalid due:2027-02-30\r\n';
  await writeFile(todo, original);
  const client = await connectToCollection(t, folder);
  for (const [name, args] of [['list_tasks', { list: 'todo' }], ['search', { query: 'Audit' }], ['list_next_actions', {}]]) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, false, JSON.stringify(result));
    const [duplicate, invalid] = result.structuredContent.records;
    assert.match(duplicate.warning, /More than one due date: 2026-12-11, 2026-12-20/u);
    assert.match(duplicate.warning, /Prerequisite no longer exists/u);
    assert.equal(invalid.warning, 'Due date does not exist: 2027-02-30');
    assert.ok([duplicate, invalid].every((row) => row.available && row.dueDate === undefined));
  }
  assert.equal(await readFile(todo, 'utf8'), original);
});

test('record reads explain the recurrence outcome when a repeat date is missing or ambiguous', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const todo = join(folder, 'todo.txt');
  const original = [
    'Water plants rec:3d',
    'Clean the filter rec:+1m',
    'Renew the parking card due:2026-12-01 due:2026-12-20 rec:+1m',
    'Pay rent due:2026-12-20 rec:+1m',
  ].join('\n');
  await writeFile(todo, original);
  const client = await connectToCollection(t, folder);
  const result = await client.callTool({ name: 'list_tasks', arguments: { list: 'todo' } });
  assert.equal(result.isError, false);
  const records = new Map(result.structuredContent.records.map((record) => [record.description, record]));
  assert.match(records.get('Water plants').recurrenceNote, /start date \(t:\) calculated from the actual completion date/u);
  assert.match(records.get('Clean the filter').recurrenceNote, /requires a start or due date.*creates no next occurrence/u);
  assert.match(records.get('Renew the parking card').recurrenceNote, /more than one start or due date.*creates no next occurrence/u);
  assert.equal(records.get('Renew the parking card').available, true);
  assert.equal(records.get('Pay rent').recurrenceNote, undefined);
  assert.equal(await readFile(todo, 'utf8'), original);
});

test('Windows capture replays through a read-only state directory grant and still requires a private receipt', {
  timeout: 20_000, skip: process.platform !== 'win32',
}, async (t) => {
  const folder = await createFixture(t);
  const state = join(await createFixture(t), 'state');
  const inbox = join(folder, 'inbox.txt');
  const argumentsForCapture = { request_id: randomUUID(), text: 'Δοκιμή ανασκόπησης MCP' };
  const capture = (client) => client.callTool({ name: 'add_to_inbox', arguments: argumentsForCapture });
  const approved = await connectToCollection(t, folder, () => ({ action: 'accept', content: { confirm: true } }), [], state);
  const first = await capture(approved);
  assert.equal(first.structuredContent.status, 'added');
  const saved = await readFile(inbox, 'utf8');

  const grant = (path, permission) => {
    const result = spawnSync(join(process.env.SystemRoot, 'System32', 'icacls.exe'), [path, '/grant:r', permission], { windowsHide: true });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr?.toString());
  };
  grant(state, '*S-1-5-32-545:(OI)(CI)RX');
  const reconnect = await connectToCollection(t, folder, undefined, [], state);
  assert.deepEqual((await capture(reconnect)).structuredContent, first.structuredContent);

  grant(state, '*S-1-5-32-545:(OI)(CI)M');
  assert.equal((await capture(reconnect)).structuredContent.status, 'write_failed');
  grant(state, '*S-1-5-32-545:(OI)(CI)RX');

  const receipt = (await readdir(state)).find((name) => name.startsWith('receipt-'));
  assert.ok(receipt);
  grant(join(state, receipt), '*S-1-5-32-545:RX');
  assert.equal((await capture(reconnect)).structuredContent.status, 'write_failed');
  assert.equal(await readFile(inbox, 'utf8'), saved);
});

test('recovers approved capture if the process exits after saving Inbox and before sending a response', { timeout: 15_000 }, async (t) => {
  const folder = await createFixture(t);
  const inbox = join(folder, 'inbox.txt');
  await writeFile(inbox, 'Existing item\r\n');
  const approve = () => ({ action: 'accept', content: { confirm: true } });
  const crashing = await connectToCollection(t, folder, approve, await exitAtListReplacement(folder, 'inbox.txt', 'after'));
  const args = { text: 'Capture after restart', request_id: randomUUID() };
  const call = (client, parameters = args) => client.callTool({ name: 'add_to_inbox', arguments: parameters });
  await assert.rejects(call(crashing));
  const written = await readFile(inbox, 'utf8');
  assert.match(written, /Existing item\r\n\d{4}-\d{2}-\d{2} Capture after restart\r\n/u);

  const reconnect = await connectToCollection(t, folder);
  const recovered = await call(reconnect);
  assert.equal(recovered.structuredContent.status, 'added', JSON.stringify(recovered.content));
  assert.equal(await readFile(inbox, 'utf8'), written);
  await writeFile(inbox, 'Externally changed after receipt\n');
  const newProcess = await connectToCollection(t, folder);
  assert.deepEqual((await call(newProcess)).structuredContent, recovered.structuredContent);
  assert.equal((await call(newProcess, { ...args, text: 'Different content' })).isError, true);
  assert.equal(await readFile(inbox, 'utf8'), 'Externally changed after receipt\n');
});

test('resumes a move after the process exits between lists, including its abandoned locks', { timeout: 15_000 }, async (t) => {
  const folder = await createFixture(t);
  const inbox = join(folder, 'inbox.txt');
  const todo = join(folder, 'todo.txt');
  const original = '2026-12-10 Request quote id:22\r\n';
  await writeFile(inbox, original);
  await writeFile(todo, 'Existing task\r\n');
  const crashing = await connectToCollection(t, folder, () => ({ action: 'accept', content: { confirm: true } }),
    await exitAtListReplacement(folder, 'inbox.txt', 'before'));
  const listed = await crashing.callTool({ name: 'list_tasks', arguments: { list: 'inbox' } });
  const args = { source: listed.structuredContent.records[0].source, destination: 'todo.txt', request_id: randomUUID() };
  const call = (client) => client.callTool({ name: 'organize_record', arguments: args });
  await assert.rejects(call(crashing));
  assert.equal(await readFile(todo, 'utf8'), `Existing task\r\n${original}`);
  assert.equal(await readFile(inbox, 'utf8'), original);

  const reconnect = await connectToCollection(t, folder);
  const recovered = await call(reconnect);
  assert.equal(recovered.structuredContent.status, 'organized', JSON.stringify(recovered.content));
  assert.equal(await readFile(todo, 'utf8'), `Existing task\r\n${original}`);
  assert.equal(await readFile(inbox, 'utf8'), '');
  assert.deepEqual((await call(reconnect)).structuredContent, recovered.structuredContent);
});

test('discovers and resumes a partial move using only its recovered ID and preserves live locks and conflicts', { timeout: 15_000 }, async (t) => {
  const folder = await createFixture(t);
  const inbox = join(folder, 'inbox.txt');
  const todo = join(folder, 'todo.txt');
  const lock = join(folder, '.gtdtxt-mcp-organize.lock');
  const original = 'Get estimate id:22\r\n';
  const external = 'Estimate updated outside MCP id:22\r\n';
  await writeFile(inbox, original);
  await writeFile(todo, 'Existing task\r\n');
  const crashing = await connectToCollection(t, folder, () => ({ action: 'accept', content: { confirm: true } }),
    await exitAtListReplacement(folder, 'inbox.txt', 'before'));
  const listed = await crashing.callTool({ name: 'list_tasks', arguments: { list: 'inbox' } });
  const originalRequest = { request_id: randomUUID(), source: listed.structuredContent.records[0].source, destination: 'todo.txt' };
  await assert.rejects(crashing.callTool({ name: 'organize_record', arguments: originalRequest }));
  const journal = join(folder, '.gtd', 'mcp', `${originalRequest.request_id}.json`);
  const pending = await readFile(journal, 'utf8');
  const abandoned = await readFile(lock, 'utf8');
  const names = (await readdir(folder)).sort();
  let choice = 'decline';
  let prompts = 0;
  const client = await connectToCollection(t, folder, async ({ params }) => {
    prompts++;
    assert.match(params.message, /todo\.txt: already saved\n- inbox\.txt: write pending/u);
    if (choice === 'external_edit') await writeFile(inbox, external);
    return { action: 'accept', content: { confirm: choice !== 'decline' } };
  });
  const list = async () => (await client.callTool({ name: 'list_pending_writes', arguments: {} })).structuredContent;
  const [discovered] = (await list()).operations;
  assert.deepEqual(discovered, { requestId: originalRequest.request_id, tool: 'organize_record', description: 'Get estimate',
    files: [{ file: 'todo.txt', state: 'saved' }, { file: 'inbox.txt', state: 'pending' }],
    relatedConflicts: [], status: 'ready', nextAction: 'resume' });
  assert.deepEqual((await readdir(folder)).sort(), names);
  assert.equal(await readFile(lock, 'utf8'), abandoned);
  assert.equal(await readFile(journal, 'utf8'), pending);
  const resume = () => client.callTool({ name: 'resume_pending_write', arguments: { request_id: discovered.requestId } });
  assert.equal((await resume()).structuredContent.status, 'declined');
  assert.equal(await readFile(journal, 'utf8'), pending);

  const active = JSON.stringify({ pid: process.pid, host: hostname(), token: randomUUID() });
  await writeFile(lock, active);
  assert.equal((await list()).operations[0].nextAction, 'wait');
  assert.equal((await resume()).structuredContent.code, 'PENDING_WRITE_BUSY');
  assert.equal(await readFile(lock, 'utf8'), active);
  assert.equal(prompts, 1);
  await writeFile(lock, abandoned);

  choice = 'external_edit';
  assert.equal((await resume()).structuredContent.code, 'PENDING_WRITE_CONFLICT');
  const review = (await list()).operations[0];
  assert.equal(review.nextAction, 'review');
  assert.deepEqual(review.files[1], { file: 'inbox.txt', state: 'conflict' });
  assert.equal(await readFile(inbox, 'utf8'), external);
  assert.equal(await readFile(journal, 'utf8'), pending);
  assert.equal((await resume()).structuredContent.code, 'PENDING_WRITE_CONFLICT');
  assert.equal(prompts, 2);

  choice = 'approve';
  await writeFile(inbox, original);
  const project = join(folder, 'projects.txt');
  await writeFile(project, 'New project +quotes after:22\r\n');
  const guarded = (await list()).operations[0];
  assert.deepEqual(guarded.relatedConflicts, ['projects.txt']);
  assert.equal((await resume()).structuredContent.code, 'PENDING_WRITE_CONFLICT');
  assert.equal(await readFile(inbox, 'utf8'), original);
  await rm(project);
  const restored = await resume();
  assert.equal(restored.structuredContent.status, 'resumed', JSON.stringify(restored.content));
  assert.equal(restored.structuredContent.result.status, 'organized');
  assert.equal(await readFile(todo, 'utf8'), `Existing task\r\n${original}`);
  assert.equal(await readFile(inbox, 'utf8'), '');
  const receipt = await readFile(journal, 'utf8');
  assert.equal((await resume()).structuredContent.status, 'already_completed');
  assert.deepEqual(await list(), { operations: [], unreadable: [] });
  assert.equal(await readFile(journal, 'utf8'), receipt);
  assert.equal(prompts, 3);
});

test('lists a fully saved pending write after a lost response and finalizes only its receipt', { timeout: 15_000 }, async (t) => {
  const folder = await createFixture(t);
  const inbox = join(folder, 'inbox.txt');
  await writeFile(inbox, 'Existing item\n');
  const crashing = await connectToCollection(t, folder, () => ({ action: 'accept', content: { confirm: true } }),
    await exitAtListReplacement(folder, 'inbox.txt', 'after'));
  await assert.rejects(crashing.callTool({ name: 'add_to_inbox', arguments: { text: 'Write once', request_id: randomUUID() } }));
  const original = await readFile(inbox, 'utf8');
  const corrupt = randomUUID();
  await writeFile(join(folder, '.gtd', 'mcp', `${corrupt}.json`), '{invalid');
  const client = await connectToCollection(t, folder, ({ params }) => {
    assert.match(params.message, /inbox\.txt: already saved/u);
    return { action: 'accept', content: { confirm: true } };
  });
  const listed = await client.callTool({ name: 'list_pending_writes', arguments: {} });
  const [entry] = listed.structuredContent.operations;
  assert.deepEqual(listed.structuredContent.unreadable, [corrupt]);
  assert.deepEqual(entry.files, [{ file: 'inbox.txt', state: 'saved' }]);
  const result = await client.callTool({ name: 'resume_pending_write', arguments: { request_id: entry.requestId } });
  assert.equal(result.structuredContent.status, 'resumed', JSON.stringify(result.content));
  assert.equal(await readFile(inbox, 'utf8'), original);
  assert.equal(await readFile(join(folder, '.gtd', 'mcp', `${corrupt}.json`), 'utf8'), '{invalid');
});

test('resumes a context rename across open records, archive and catalog without overwriting an external catalog edit', { timeout: 15_000 }, async (t) => {
  const folder = await createFixture(t);
  const catalog = join(folder, 'contexts.txt');
  const todo = join(folder, 'todo.txt');
  const done = join(folder, 'done.txt');
  const originalCatalog = '\uFEFF# Saved contexts\r\n@phone\r\n@home\r\n';
  const originalTodo = 'Call builder @phone @home custom:@phone\r\nRepair phone @phonebook\r\n';
  const originalDone = 'x 2026-12-10 Consult doctor @phone\r\n';
  await Promise.all([writeFile(catalog, originalCatalog), writeFile(todo, originalTodo), writeFile(done, originalDone)]);
  const crashing = await connectToCollection(t, folder, async ({ params }) => {
    assert.match(params.message, /contexts\.txt\n- @phone\n\+ @κλήσεις/u);
    assert.match(params.message, /done\.txt/u);
    assert.equal(await readFile(todo, 'utf8'), originalTodo);
    assert.equal(await readFile(catalog, 'utf8'), originalCatalog);
    return { action: 'accept', content: { confirm: true } };
  }, await exitAtListReplacement(folder, 'contexts.txt', 'before'));
  const change = { kind: 'context', from: '@phone', to: '@κλήσεις' };
  const args = { request_id: randomUUID(), change };
  const call = (client, parameters = args) => client.callTool({ name: 'rename_tag', arguments: parameters });
  assert.equal((await call(crashing, { ...args, change: { ...change, to: 'home' } })).structuredContent.code, 'CONTEXT_ALREADY_EXISTS');
  await assert.rejects(call(crashing));
  assert.equal(await readFile(todo, 'utf8'), originalTodo.replace(' @phone ', ' @κλήσεις '));
  assert.equal(await readFile(done, 'utf8'), originalDone.replace('@phone', '@κλήσεις'));
  const external = originalCatalog + '@errands\r\n';
  await writeFile(catalog, external);
  const reconnect = await connectToCollection(t, folder);
  const conflict = await call(reconnect);
  assert.equal(conflict.structuredContent.code, 'PARTIAL_TAG_RENAME');
  assert.deepEqual(conflict.structuredContent.saved, ['todo.txt', 'done.txt']);
  assert.equal(await readFile(catalog, 'utf8'), external);
  await writeFile(catalog, originalCatalog);
  const recovered = await call(reconnect);
  assert.equal(recovered.structuredContent.status, 'renamed', JSON.stringify(recovered.content));
  assert.equal(await readFile(catalog, 'utf8'), '\uFEFF# Saved contexts\r\n@home\r\n@κλήσεις\r\n');
  assert.deepEqual((await call(reconnect)).structuredContent, recovered.structuredContent);
});

test('project tag rename previews open references and leaves closed records and other tags intact', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const projects = join(folder, 'projects.txt');
  const waiting = join(folder, 'waitingfor.txt');
  const todo = join(folder, 'todo.txt');
  const done = join(folder, 'done.txt');
  const { version } = JSON.parse(await readFile(new URL('../node_modules/@plaindo/gtdtxt-core/package.json', import.meta.url), 'utf8'));
  const legacy = version === '0.1.0';
  const originalProjects = 'Update kitchen  +kitchen id:p10\r\nUpdate garden +garden id:p20\r\n';
  const originalTodo = 'Choose paint +kitchen +garden after:p10 custom:+kitchen\r\n' +
    'Choose tiles +kitchen after:p10 custom:+kitchen\r\nx 2026-12-10 Buy supplies +kitchen\r\n';
  const originalWaiting = 'Quote from builder +kitchen who:builder\r\n';
  const originalArchive = 'x 2026-12-09 Pick a shop +kitchen\r\n';
  await Promise.all([writeFile(projects, originalProjects), writeFile(waiting, originalWaiting),
    writeFile(todo, originalTodo), writeFile(done, originalArchive)]);
  let prompts = 0;
  const client = await connectToCollection(t, folder, async ({ params }) => {
    prompts++;
    assert.match(params.message, /\+ Choose tiles \+renovation after:p10 custom:\+kitchen/u);
    if (legacy) assert.match(params.message, /\+ Choose paint \+renovation \+garden after:p10 custom:\+kitchen/u);
    else assert.doesNotMatch(params.message, /\+ Choose paint \+renovation/u);
    assert.match(params.message, /\+ Quote from builder \+renovation who:builder/u);
    assert.equal(await readFile(projects, 'utf8'), originalProjects);
    return { action: 'accept', content: { confirm: prompts > 1 } };
  });
  const listed = await client.callTool({ name: 'list_tasks', arguments: { list: 'projects' } });
  const source = listed.structuredContent.records[0].source;
  const call = (to) => client.callTool({ name: 'rename_tag', arguments: {
    request_id: randomUUID(), change: { kind: 'project', source, to },
  } });
  assert.equal((await call('garden')).structuredContent.code, 'INVALID_PROJECT_TAG');
  assert.equal((await call('renovation')).structuredContent.status, 'declined');
  assert.equal(await readFile(todo, 'utf8'), originalTodo);
  const approved = await call('+renovation');
  assert.equal(approved.structuredContent.status, 'renamed', JSON.stringify(approved.content));
  assert.deepEqual(approved.structuredContent.changedFiles, ['todo.txt', 'waitingfor.txt', 'projects.txt']);
  assert.equal(await readFile(projects, 'utf8'), originalProjects.replace('+kitchen', '+renovation'));
  const expectedTodo = originalTodo.replace('Choose tiles +kitchen', 'Choose tiles +renovation');
  assert.equal(await readFile(todo, 'utf8'), legacy ? expectedTodo.replace('Choose paint +kitchen', 'Choose paint +renovation') : expectedTodo);
  assert.equal(await readFile(waiting, 'utf8'), originalWaiting.replace('+kitchen', '+renovation'));
  assert.equal(await readFile(done, 'utf8'), originalArchive);
  assert.equal((await call('other')).structuredContent.code, 'RECORD_CONFLICT');
  assert.equal(prompts, 2);
});

test('recovers creation of a new Inbox if the process exits after publishing the file', { timeout: 15_000 }, async (t) => {
  const folder = await createFixture(t);
  const inbox = join(folder, 'inbox.txt');
  const crashing = await connectToCollection(t, folder, () => ({ action: 'accept', content: { confirm: true } }),
    await exitAtListReplacement(folder, 'inbox.txt', 'after', 'link'));
  const args = { text: 'Create Inbox once', request_id: randomUUID() };
  const call = (connection) => connection.callTool({ name: 'add_to_inbox', arguments: args });
  await assert.rejects(call(crashing));
  const written = await readFile(inbox, 'utf8');
  const client = await connectToCollection(t, folder);
  assert.equal((await call(client)).structuredContent.status, 'added');
  assert.equal(await readFile(inbox, 'utf8'), written);
});

test('resume preserves intervening user changes and completes the approved lifecycle change when its input is restored', { timeout: 15_000 }, async (t) => {
  const folder = await createFixture(t);
  const todo = join(folder, 'todo.txt');
  const archive = join(folder, 'done.txt');
  const original = '2026-12-10 Request quote id:22\n';
  await writeFile(todo, original);
  await writeFile(archive, 'x Previous item\n');
  const crashing = await connectToCollection(t, folder, () => ({ action: 'accept', content: { confirm: true } }),
    await exitAtListReplacement(folder, 'done.txt', 'after'));
  const listed = await crashing.callTool({ name: 'list_tasks', arguments: { list: 'todo' } });
  const args = { request_id: randomUUID(), action: { kind: 'complete', source: listed.structuredContent.records[0].source, date: '2026-12-14' } };
  const call = (connection) => connection.callTool({ name: 'apply_record_lifecycle', arguments: args });
  await assert.rejects(call(crashing));
  const written = await readFile(archive, 'utf8');
  assert.match(written, /x 2026-12-14 2026-12-10 Request quote id:22/u);

  const external = '2026-12-10 Request revised quote id:22\n';
  await writeFile(todo, external);
  const client = await connectToCollection(t, folder);
  const conflict = await call(client);
  assert.equal(conflict.structuredContent.code, 'PARTIAL_LIFECYCLE');
  assert.deepEqual(conflict.structuredContent.saved, ['done.txt']);
  assert.equal(await readFile(todo, 'utf8'), external);
  assert.equal(await readFile(archive, 'utf8'), written);
  await writeFile(todo, original);
  assert.equal((await call(client)).structuredContent.status, 'applied');
  assert.equal(await readFile(todo, 'utf8'), '');
  assert.equal(await readFile(archive, 'utf8'), written);
});

test('reclaims the staging file of a dead checklist writer and leaves an active writer alone', { timeout: 15_000 }, async (t) => {
  const folder = await createFixture(t);
  await mkdir(join(folder, 'checklists'));
  const path = 'checklists/review.txt';
  const checklist = join(folder, path);
  const original = 'Review projects\r\n';
  await writeFile(checklist, original);
  const staging = join(folder, 'checklists', `.gtdtxt-mcp-${createHash('sha256').update('review.txt').digest('hex')}.tmp`);
  const lock = `${staging}.lock`;
  await writeFile(staging, 'Active work');
  await writeFile(lock, JSON.stringify({ pid: process.pid, host: hostname(), token: randomUUID() }));
  const client = await connectToCollection(t, folder);
  const args = { path, line: 0, checked: true, expected_revision: createHash('sha256').update(original).digest('hex') };
  const call = (connection) => connection.callTool({ name: 'set_checklist_item', arguments: args });
  assert.equal((await call(client)).structuredContent.code, 'CHECKLIST_BUSY');
  assert.equal(await readFile(staging, 'utf8'), 'Active work');
  await rm(staging);
  await rm(lock);

  const crashing = await connectToCollection(t, folder, undefined, await exitAtListReplacement(folder, 'review.txt', 'before'));
  await assert.rejects(call(crashing));
  assert.equal(await readFile(checklist, 'utf8'), original);
  assert.equal(await readFile(staging, 'utf8'), 'x Review projects\r\n');
  assert.equal((await call(client)).structuredContent.status, 'updated');
  assert.equal(await readFile(checklist, 'utf8'), 'x Review projects\r\n');
  await assert.rejects(readFile(lock), { code: 'ENOENT' });
});

test('capture preserves an unsafe linked Inbox and allows the same request after it is removed', { timeout: 10_000 }, async (t) => {
  const root = await createFixture(t);
  const folder = join(root, 'collection');
  const inbox = join(folder, 'inbox.txt');
  const outside = join(root, 'outside.txt');
  await mkdir(folder);
  await writeFile(outside, 'Outside the collection');
  let approve = false;
  const client = await connectToCollection(t, folder, () => approve
    ? ({ action: 'accept', content: { confirm: true } }) : ({ action: 'decline' }));
  const call = (request_id) => client.callTool({ name: 'add_to_inbox', arguments: { text: 'Capture an item', request_id } });
  const declinedId = randomUUID();
  assert.equal((await call(declinedId)).structuredContent.status, 'declined');
  await assert.rejects(readFile(inbox), { code: 'ENOENT' });

  approve = true;
  assert.equal((await call(declinedId)).structuredContent.status, 'declined');
  await link(outside, inbox);
  const blockedId = randomUUID();
  assert.equal((await call(blockedId)).structuredContent.status, 'write_failed');
  assert.equal(await readFile(outside, 'utf8'), 'Outside the collection');

  await rm(inbox);
  const created = await call(blockedId);
  assert.equal(created.structuredContent.status, 'added');
  assert.equal(await readFile(inbox, 'utf8'), created.structuredContent.record);
});

test('retries the identical capture after a live collection lock clears before journaling', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const lock = join(folder, '.gtdtxt-mcp-organize.lock');
  await writeFile(lock, JSON.stringify({ pid: process.pid, host: hostname(), token: randomUUID() }));
  const client = await connectToCollection(t, folder, () => ({ action: 'accept', content: { confirm: true } }));
  const args = { text: 'Capture after the active write', request_id: randomUUID() };
  const call = () => client.callTool({ name: 'add_to_inbox', arguments: args });
  assert.equal((await call()).structuredContent.status, 'write_failed');
  await assert.rejects(readFile(join(folder, 'inbox.txt')), { code: 'ENOENT' });
  await rm(lock);
  const added = await call();
  assert.equal(added.structuredContent.status, 'added');
  assert.deepEqual((await call()).structuredContent, added.structuredContent);
});

test('copied approval records are unreadable and never authorize a write in another collection', { timeout: 10_000 }, async (t) => {
  const original = await createFixture(t);
  const copy = await createFixture(t);
  await writeFile(join(original, 'inbox.txt'), 'Original\n');
  const approve = () => ({ action: 'accept', content: { confirm: true } });
  const crashing = await connectToCollection(t, original, approve, await exitAtListReplacement(original, 'inbox.txt', 'before'));
  const args = { text: 'Approved in the original collection', request_id: randomUUID() };
  await assert.rejects(crashing.callTool({ name: 'add_to_inbox', arguments: args }));
  await cp(join(original, '.gtd'), join(copy, '.gtd'), { recursive: true });
  await writeFile(join(copy, 'inbox.txt'), 'Copy\n');
  const copied = await connectToCollection(t, copy, approve);
  const listed = await copied.callTool({ name: 'list_pending_writes', arguments: {} });
  assert.deepEqual(listed.structuredContent, { operations: [], unreadable: [args.request_id] });
  assert.equal((await copied.callTool({ name: 'resume_pending_write', arguments: { request_id: args.request_id } })).structuredContent.code,
    'PENDING_WRITE_UNREADABLE');
  assert.equal((await copied.callTool({ name: 'add_to_inbox', arguments: args })).structuredContent.status, 'write_failed');
  assert.equal(await readFile(join(copy, 'inbox.txt'), 'utf8'), 'Copy\n');
});

test('a completed request stays consumed if the original collection journal and list are restored from backup', { timeout: 15_000 }, async (t) => {
  const folder = await createFixture(t);
  const inbox = join(folder, 'inbox.txt');
  const original = 'Original Inbox\n';
  await writeFile(inbox, original);
  const approve = () => ({ action: 'accept', content: { confirm: true } });
  const crashing = await connectToCollection(t, folder, approve, await exitAtListReplacement(folder, 'inbox.txt', 'before'));
  const requestId = randomUUID();
  const args = { text: 'Capture once across backups', request_id: requestId };
  await assert.rejects(crashing.callTool({ name: 'add_to_inbox', arguments: args }));
  const journal = join(folder, '.gtd', 'mcp', `${requestId}.json`);
  const oldPlan = await readFile(journal);
  const fresh = await connectToCollection(t, folder, approve);
  const recovered = await fresh.callTool({ name: 'resume_pending_write', arguments: { request_id: requestId } });
  assert.equal(recovered.structuredContent.status, 'resumed', JSON.stringify(recovered.content));
  await writeFile(journal, oldPlan);
  await writeFile(inbox, original);
  const current = await connectToCollection(t, folder);
  const repeated = await current.callTool({ name: 'add_to_inbox', arguments: args });
  assert.equal(repeated.structuredContent.status, 'added');
  assert.equal(await readFile(inbox, 'utf8'), original);
  const listed = await current.callTool({ name: 'list_pending_writes', arguments: {} });
  assert.deepEqual(listed.structuredContent.operations, []);
});

test('read tools reject hard-linked lists, text notes and Weekly Review files', { timeout: 12_000 }, async (t) => {
  const folder = await createFixture(t);
  const outside = await createFixture(t);
  const outsideFile = join(outside, 'sample.txt');
  await writeFile(outsideFile, 'Synthetic fixture outside collection\n');
  await mkdir(join(folder, 'files'));
  await mkdir(join(folder, 'checklists'));
  await link(outsideFile, join(folder, 'todo.txt'));
  await link(outsideFile, join(folder, 'files', 'notes.txt'));
  await link(outsideFile, join(folder, 'checklists', 'weekly-review.txt'));
  const client = await connectToCollection(t, folder);
  for (const [name, args] of [
    ['list_tasks', { list: 'todo' }],
    ['read_collection_file', { path: 'files/notes.txt' }],
    ['read_collection_file', { path: 'checklists/weekly-review.txt' }],
    ['weekly_review', { path: 'checklists/weekly-review.txt' }],
  ]) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true, name);
    assert.doesNotMatch(JSON.stringify(result.content), /Synthetic fixture outside collection/u);
  }
  const attachments = await client.callTool({ name: 'list_collection_attachments', arguments: {} });
  assert.deepEqual(attachments.structuredContent.files, []);
});

test('Windows refuses a write into a fixture whose directory grants other users modify access', {
  timeout: 20_000, skip: process.platform !== 'win32',
}, async (t) => {
  const folder = await createFixture(t);
  const inbox = join(folder, 'inbox.txt');
  await writeFile(inbox, 'Original Inbox\n');
  const icacls = join(process.env.SystemRoot, 'System32', 'icacls.exe');
  const acl = spawnSync(icacls, [folder, '/grant', '*S-1-5-32-545:(OI)(CI)M'], { windowsHide: true });
  assert.ifError(acl.error);
  assert.equal(acl.status, 0);
  try {
    const client = await connectToCollection(t, folder, () => ({ action: 'accept', content: { confirm: true } }));
    const result = await client.callTool({ name: 'add_to_inbox', arguments: {
      request_id: randomUUID(), text: 'Capture into a protected collection only',
    } });
    assert.equal(result.structuredContent.status, 'write_failed');
    const write = () => client.callTool({ name: 'write_collection_file', arguments: {
      change: { kind: 'contexts', expected_revision: null, add: ['@office'] },
    } });
    const denied = await write();
    assert.equal(denied.isError, true);
    assert.equal(denied.structuredContent.code, 'WINDOWS_WRITE_ACCESS_FAILED');
    assert.equal(denied.structuredContent.path, 'contexts.txt');
    assert.match(denied.structuredContent.message, /Write directory or ancestor is externally writable/u);
    assert.doesNotMatch(denied.structuredContent.message, /[A-Za-z]:\\/u);
    assert.equal(await readFile(inbox, 'utf8'), 'Original Inbox\n');
    assert.deepEqual(await readdir(folder), ['inbox.txt']);
  } finally {
    await protectWindowsObject(folder, true);
  }
});

test('Windows access diagnostics never expose unexpected exception details', () => {
  assert.equal(new WindowsAccessError('Write directory or ancestor is externally writable.').message,
    'Write directory or ancestor is externally writable.');
  assert.equal(new WindowsAccessError('Unexpected sensitive exception details').message, 'Windows ACL API error.');
});

test('creates a missing context catalog in a Windows collection with trusted directory access', {
  timeout: 20_000, skip: process.platform !== 'win32',
}, async (t) => {
  const folder = await createFixture(t);
  await protectWindowsObject(folder, true);
  const client = await connectToCollection(t, folder, () => ({ action: 'accept', content: { confirm: true } }));
  const result = await client.callTool({ name: 'write_collection_file', arguments: {
    change: { kind: 'contexts', expected_revision: null, add: ['@office'] },
  } });
  assert.equal(result.structuredContent.status, 'created', JSON.stringify(result.content));
  assert.deepEqual((await client.callTool({ name: 'read_collection_file', arguments: {} })).structuredContent.savedContexts, ['office']);
});

test('an approved recovery restores a direct edit interrupted after displacement and preserves its explicit DACL', {
  timeout: 20_000, skip: process.platform !== 'win32',
}, async (t) => {
  const folder = await createFixture(t);
  const todo = join(folder, 'todo.txt');
  const initial = 'Review the samples\r\n';
  await writeFile(todo, initial);
  await protectWindowsObject(todo);
  const access = await readWindowsAccess(todo);
  const approve = () => ({ action: 'accept', content: { confirm: true } });
  const crashed = await connectToCollection(t, folder, approve, await exitAtListReplacement(folder, 'todo.txt', 'displaced'));
  const readSource = async (client) => (await client.callTool({ name: 'list_tasks', arguments: { list: 'todo' } })).structuredContent.records[0].source;
  const edit = (client, source) => client.callTool({ name: 'edit_record', arguments: { source, description: 'Review the updated samples' } });
  const source = await readSource(crashed);
  await assert.rejects(edit(crashed, source));
  await assert.rejects(readFile(todo), { code: 'ENOENT' });
  let allowed = false;
  const client = await connectToCollection(t, folder, () => allowed ? approve() : { action: 'decline' });
  const recover = () => client.callTool({ name: 'recover_interrupted_file', arguments: { path: 'todo.txt' } });
  assert.equal((await recover()).structuredContent.status, 'declined');
  await assert.rejects(readFile(todo), { code: 'ENOENT' });
  allowed = true;
  const restored = await recover();
  assert.equal(restored.structuredContent.status, 'restored', JSON.stringify(restored.content));
  assert.equal(await readFile(todo, 'utf8'), initial);
  const updated = await edit(client, await readSource(client));
  assert.equal(updated.structuredContent.status, 'updated', JSON.stringify(updated.content));
  assert.equal(await readWindowsAccess(todo), access);
});

test('an edit preserves the actual external version even when it arrives at the final replacement boundary', { timeout: 10_000 }, async (t) => {
  const root = await createFixture(t);
  const folder = join(root, 'collection');
  await mkdir(folder);
  const todo = join(folder, 'todo.txt');
  const external = 'Customer updated the quote\n';
  await writeFile(todo, 'Check the quote\n');
  const preload = join(root, 'external-edit.mjs');
  await writeFile(preload, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { basename } from 'node:path';
    const rename = fs.rename;
    fs.rename = async (before, after) => {
      if (basename(before) === 'todo.txt' && basename(after) === 'previous') {
        await fs.writeFile(before, ${JSON.stringify(external)});
      }
      return rename(before, after);
    };
    syncBuiltinESMExports();
  `);
  const client = await connectToCollection(t, folder, () => ({ action: 'accept', content: { confirm: true } }),
    ['--import', pathToFileURL(preload).href]);
  const listed = await client.callTool({ name: 'list_tasks', arguments: { list: 'todo' } });
  const result = await client.callTool({ name: 'edit_record', arguments: {
    source: listed.structuredContent.records[0].source, description: 'MCP updated the quote',
  } });
  assert.equal(result.structuredContent.code, 'RECORD_CONFLICT');
  assert.equal(await readFile(todo, 'utf8'), external);
  assert.deepEqual(await readdir(folder), ['todo.txt']);
});

test('a stopped file exchange is discoverable and its displaced source is recovered before retry', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const inbox = join(folder, 'inbox.txt');
  await writeFile(inbox, 'Original Inbox\n');
  const approve = () => ({ action: 'accept', content: { confirm: true } });
  const crashing = await connectToCollection(t, folder, approve, await exitAtListReplacement(folder, 'inbox.txt', 'displaced'));
  const args = { text: 'Capture recovered after displacement', request_id: randomUUID() };
  await assert.rejects(crashing.callTool({ name: 'add_to_inbox', arguments: args }));
  await assert.rejects(readFile(inbox), { code: 'ENOENT' });
  const client = await connectToCollection(t, folder, approve);
  const read = await client.callTool({ name: 'list_tasks', arguments: { list: 'inbox' } });
  assert.equal(read.isError, true);
  const listing = await client.callTool({ name: 'list_pending_writes', arguments: {} });
  assert.equal(listing.structuredContent.operations[0].status, 'ready');
  const recovered = await client.callTool({ name: 'resume_pending_write', arguments: { request_id: args.request_id } });
  assert.equal(recovered.structuredContent.status, 'resumed', JSON.stringify(recovered.content));
  assert.equal(await readFile(inbox, 'utf8'), `Original Inbox\n${recovered.structuredContent.result.record}\n`);
  assert.ok(!(await readdir(folder)).some((entry) => entry.includes('.swap')));
});

test('a move puts the source back if the destination changes immediately before source publication', { timeout: 10_000 }, async (t) => {
  const root = await createFixture(t);
  const folder = join(root, 'collection');
  await mkdir(folder);
  const inbox = join(folder, 'inbox.txt');
  const todo = join(folder, 'todo.txt');
  const original = 'Check the quote\n';
  const external = 'Customer changed the destination list\n';
  await writeFile(inbox, original);
  await writeFile(todo, 'Other work\n');
  const preload = join(root, 'external-destination.mjs');
  await writeFile(preload, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { basename, dirname, join } from 'node:path';
    const rename = fs.rename;
    fs.rename = async (before, after) => {
      if (basename(before) === 'inbox.txt' && basename(after) === 'previous') {
        await fs.writeFile(join(dirname(before), 'todo.txt'), ${JSON.stringify(external)});
      }
      return rename(before, after);
    };
    syncBuiltinESMExports();
  `);
  const client = await connectToCollection(t, folder, () => ({ action: 'accept', content: { confirm: true } }),
    ['--import', pathToFileURL(preload).href]);
  const listed = await client.callTool({ name: 'list_tasks', arguments: { list: 'inbox' } });
  const result = await client.callTool({ name: 'organize_record', arguments: {
    request_id: randomUUID(), source: listed.structuredContent.records[0].source, destination: 'todo.txt',
  } });
  assert.equal(result.structuredContent.code, 'PARTIAL_ORGANIZATION');
  assert.equal(await readFile(inbox, 'utf8'), original);
  assert.equal(await readFile(todo, 'utf8'), external);
});

test('a filesystem without atomic link publication fails closed before creating a lock or changing a list', { timeout: 10_000 }, async (t) => {
  const root = await createFixture(t);
  const folder = join(root, 'collection');
  await mkdir(folder);
  const inbox = join(folder, 'inbox.txt');
  await writeFile(inbox, 'Original\n');
  const preload = join(root, 'unsupported-link.mjs');
  await writeFile(preload, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    fs.link = async () => { throw Object.assign(new Error('Unsupported publication'), { code: 'ENOTSUP' }); };
    syncBuiltinESMExports();
  `);
  const client = await connectToCollection(t, folder, () => ({ action: 'accept', content: { confirm: true } }),
    ['--import', pathToFileURL(preload).href]);
  const result = await client.callTool({ name: 'add_to_inbox', arguments: { request_id: randomUUID(), text: 'Do not write here' } });
  assert.equal(result.structuredContent.status, 'write_failed');
  assert.equal(await readFile(inbox, 'utf8'), 'Original\n');
  assert.deepEqual(await readdir(folder), ['inbox.txt']);
});

test('lists unlinked local attachments and notes without opening files or traversing directory links', { timeout: 10_000 }, async (t) => {
  const root = await createFixture(t);
  const folder = join(root, 'collection');
  const outside = join(root, 'outside');
  await Promise.all([mkdir(folder), mkdir(outside)]);
  const client = await connectToCollection(t, folder);
  const list = () => client.callTool({ name: 'list_collection_attachments', arguments: {} });
  assert.deepEqual((await list()).structuredContent, { directory: 'files', files: [] });

  await mkdir(join(folder, 'files/Project notes'), { recursive: true });
  const displaced = `files/.gtdtxt-mcp-${'b'.repeat(64)}.tmp.swap`;
  await mkdir(join(folder, displaced));
  const note = Buffer.from([255]);
  await Promise.all([
    writeFile(join(folder, 'files/Project notes/50% ideas.MD'), note),
    writeFile(join(folder, 'files/Brief.pdf'), 'PDF content stays in storage'),
    writeFile(join(folder, 'files', `.gtdtxt-mcp-${'a'.repeat(64)}.tmp`), 'Temporary write'),
    writeFile(join(folder, displaced, 'plan.json'), 'Recovered internal state'),
    writeFile(join(folder, 'reference.txt'), 'Reference item'),
    writeFile(join(outside, 'outside.txt'), 'Outside file'),
    symlink(outside, join(folder, 'files/outside'), 'junction'),
  ]);
  const result = await list();
  assert.equal(result.isError, false);
  assert.deepEqual(result.structuredContent, { directory: 'files', files: [
    { path: 'files/Brief.pdf', kind: 'attachment' },
    { path: 'files/Project notes/50% ideas.MD', kind: 'text' },
  ] });
  assert.equal(result.content[0].text.includes('PDF content'), false);
  const readInternal = await client.callTool({ name: 'read_collection_file', arguments: { path: `${displaced}/plan.json` } });
  assert.equal(readInternal.isError, true);
  assert.deepEqual(await readFile(join(folder, 'files/Project notes/50% ideas.MD')), note);

  const linkedRoot = join(root, 'linked-root');
  await mkdir(linkedRoot);
  await symlink(outside, join(linkedRoot, 'files'), 'junction');
  const linkedClient = await connectToCollection(t, linkedRoot);
  assert.deepEqual((await linkedClient.callTool({ name: 'list_collection_attachments', arguments: {} })).structuredContent,
    { directory: 'files', files: [] });
});

test('reads contexts, checklists, templates, and linked notes without changing the collection', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  await Promise.all(['checklists/templates', 'files'].map((path) => mkdir(join(folder, path), { recursive: true })));
  const checklistPath = join(folder, 'checklists/review%20.txt');
  const checklist = 'x Έλεγχος Inbox\r\n\r\nΈλεγχος έργων\r\n';
  const todo = 'Review notes @home file:files/Review%20notes.md file:files/brief.pdf';
  const note = 'Σημειώσεις για την ανασκόπηση\r\n';
  await Promise.all([
    writeFile(checklistPath, checklist),
    writeFile(join(folder, 'checklists/templates/review.txt'), 'Review projects\n'),
    writeFile(join(folder, 'contexts.txt'), '@errands\r\n@home\r\n'),
    writeFile(join(folder, 'todo.txt'), todo),
    writeFile(join(folder, 'files/Review notes.md'), note),
    writeFile(join(folder, 'files/brief.pdf'), Buffer.from([255])),
  ]);
  const client = await connectToCollection(t, folder);

  async function read(args = {}) {
    const result = await client.callTool({ name: 'read_collection_file', arguments: args });
    assert.equal(result.isError, false, JSON.stringify(result.content));
    return result.structuredContent;
  }

  assert.deepEqual(await read(), {
    catalog: 'contexts.txt', contexts: ['errands', 'home'], savedContexts: ['errands', 'home'],
    catalogRevision: createHash('sha256').update('@errands\r\n@home\r\n').digest('hex'), checklists: ['checklists/review%20.txt'],
    templates: ['checklists/templates/review.txt'], builtInTemplates: ['weekly-review-template'],
  });
  const review = await read({ path: 'checklists/review%20.txt' });
  assert.deepEqual(review, {
    kind: 'checklist', path: 'checklists/review%20.txt', revision: createHash('sha256').update(checklist).digest('hex'), entries: [
      { kind: 'item', item: { line: 0, text: 'Έλεγχος Inbox', checked: true } },
      { kind: 'gap' },
      { kind: 'item', item: { line: 2, text: 'Έλεγχος έργων', checked: false } },
    ],
  });
  assert.deepEqual(await read({ path: 'file:checklists/review%2520.txt' }), review);
  assert.equal((await read({ path: 'checklists/templates/review.txt' })).kind, 'template');
  const builtIn = await read({ path: 'weekly-review-template' });
  assert.equal(builtIn.kind, 'template');
  assert.ok(builtIn.entries.some(({ item }) => item?.text.includes('Review Projects')));
  assert.ok(builtIn.entries.every(({ item }) => !item?.checked));
  assert.deepEqual(await read({ path: 'file:files/Review%20notes.md' }), {
    kind: 'text', path: 'files/Review notes.md', text: note, revision: createHash('sha256').update(note).digest('hex'),
  });
  assert.deepEqual(await read({ path: 'files/brief.pdf' }), { kind: 'attachment', path: 'files/brief.pdf' });
  assert.equal(await readFile(checklistPath, 'utf8'), checklist);
  assert.equal(await readFile(join(folder, 'todo.txt'), 'utf8'), todo);

  await writeFile(checklistPath, checklist.replace('Έλεγχος έργων', 'x Έλεγχος έργων'));
  const updated = await read({ path: 'checklists/review%20.txt' });
  assert.equal(updated.entries.at(-1).item.checked, true);
});

test('creates independent unchecked checklists from saved and built-in templates', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  await mkdir(join(folder, 'checklists/templates'), { recursive: true });
  const template = 'checklists/templates/travel.txt';
  const original = 'x Έλεγξε εισιτήρια\r\n\r\nx Διαβατήριο';
  const target = 'checklists/travel.txt';
  await writeFile(join(folder, template), original);
  await writeFile(join(folder, target), 'Existing checklist');
  const clients = await Promise.all([connectToCollection(t, folder), connectToCollection(t, folder)]);
  const create = (client, args) => client.callTool({ name: 'create_checklist', arguments: args });
  const results = await Promise.all(clients.map((client) => create(client, { template })));
  assert.deepEqual(results.map(({ structuredContent }) => structuredContent.path).sort(), [
    'checklists/travel-2.txt', 'checklists/travel-3.txt',
  ]);
  for (const result of results) {
    assert.equal(result.isError, false);
    assert.equal(await readFile(join(folder, result.structuredContent.path), 'utf8'), 'Έλεγξε εισιτήρια\r\n\r\nΔιαβατήριο');
  }
  assert.equal(await readFile(join(folder, target), 'utf8'), 'Existing checklist');
  assert.equal(await readFile(join(folder, template), 'utf8'), original);

  const [client] = clients;
  const created = await create(client, { template: 'weekly-review-template', name: 'Review December' });
  assert.equal(created.isError, false);
  assert.equal(created.structuredContent.path, 'checklists/Review-December.txt');
  assert.ok(created.structuredContent.entries.some(({ item }) => item?.text.includes('Review Projects')));
  assert.ok(created.structuredContent.entries.every(({ item }) => !item?.checked));
  const reopened = await client.callTool({ name: 'read_collection_file', arguments: { path: created.structuredContent.path } });
  assert.deepEqual(reopened.structuredContent, created.structuredContent);
  assert.equal((await create(client, { template, name: 'CON' })).structuredContent.code, 'INVALID_CHECKLIST_NAME');
  assert.equal((await create(client, { template: 'checklists/templates/../travel.txt' })).isError, true);
});

test('creates the checklist folder when missing and refuses an external directory link', { timeout: 10_000 }, async (t) => {
  const root = await createFixture(t);
  const fresh = join(root, 'fresh');
  const linked = join(root, 'linked');
  const outside = join(root, 'outside');
  await Promise.all([fresh, linked, outside].map((path) => mkdir(path)));
  await symlink(outside, join(linked, 'checklists'), 'junction');
  const open = async (folder) => (await connectToCollection(t, folder)).callTool({
    name: 'create_checklist', arguments: { template: 'weekly-review-template' },
  });
  const result = await open(fresh);
  assert.equal(result.isError, false);
  assert.equal(result.structuredContent.path, 'checklists/weekly-review.txt');
  const forbidden = await open(linked);
  assert.equal(forbidden.structuredContent.code, 'UNSAFE_CHECKLIST');
  await assert.rejects(readFile(join(outside, 'weekly-review.txt')), { code: 'ENOENT' });
});

test('creates empty checklists and user-authored unchecked templates without overwriting existing files', { timeout: 15_000 }, async (t) => {
  const folder = await createFixture(t);
  const client = await connectToCollection(t, folder);
  const create = (connection, args) => connection.callTool({ name: 'create_checklist', arguments: args });
  const blank = await create(client, { name: 'Travel notes', request_id: randomUUID() });
  assert.equal(blank.isError, false);
  assert.equal(blank.structuredContent.path, 'checklists/Travel-notes.txt');
  assert.deepEqual(blank.structuredContent.entries, []);
  assert.equal(await readFile(join(folder, blank.structuredContent.path), 'utf8'), '');

  const args = { kind: 'template', name: 'Travel notes', items: ['x Check train', '', 'Pack charger'], request_id: randomUUID() };
  const result = await create(client, args);
  assert.equal(result.isError, false, JSON.stringify(result.content));
  const template = result.structuredContent;
  assert.equal(template.path, 'checklists/templates/Travel-notes.txt');
  assert.equal(template.kind, 'template');
  assert.equal(await readFile(join(folder, template.path), 'utf8'), 'Check train\n\nPack charger');
  assert.ok(template.entries.every(({ item }) => !item?.checked));
  const read = await client.callTool({ name: 'read_collection_file', arguments: { path: template.path } });
  assert.deepEqual(read.structuredContent, template);
  assert.equal((await create(client, { ...args, items: ['Different item'] })).structuredContent.code, 'REQUEST_ID_CONFLICT');

  const copy = await create(client, { template: template.path, request_id: randomUUID() });
  assert.equal(copy.structuredContent.path, 'checklists/Travel-notes-2.txt');
  assert.equal(await readFile(join(folder, blank.structuredContent.path), 'utf8'), '');
  assert.equal(await readFile(join(folder, template.path), 'utf8'), 'Check train\n\nPack charger');
});

test('retries checklist creation after an interrupted response and reserves the pending name', { timeout: 15_000 }, async (t) => {
  const folder = await createFixture(t);
  const args = { name: 'Travel', request_id: randomUUID() };
  const call = (connection, input = args) => connection.callTool({ name: 'create_checklist', arguments: input });
  const crashing = await connectToCollection(t, folder, undefined, await exitAtListReplacement(folder, 'Travel.txt', 'before', 'link'));
  await assert.rejects(call(crashing));
  await assert.rejects(readFile(join(folder, 'checklists/Travel.txt')), { code: 'ENOENT' });

  const firstRecovery = await connectToCollection(t, folder);
  const separate = await call(firstRecovery, { ...args, request_id: randomUUID() });
  assert.equal(separate.structuredContent.path, 'checklists/Travel-2.txt');
  const saved = await call(firstRecovery);
  assert.equal(saved.structuredContent.path, 'checklists/Travel.txt');
  const secondRecovery = await connectToCollection(t, folder);
  assert.deepEqual((await call(secondRecovery)).structuredContent, saved.structuredContent);
  await assert.rejects(readFile(join(folder, 'checklists/Travel-3.txt')), { code: 'ENOENT' });
});

test('returns the original template after the process exits immediately after saving it', { timeout: 15_000 }, async (t) => {
  const folder = await createFixture(t);
  const args = { kind: 'template', name: 'Travel', items: ['Check train'], request_id: randomUUID() };
  const call = (connection) => connection.callTool({ name: 'create_checklist', arguments: args });
  const crashing = await connectToCollection(t, folder, undefined, await exitAtListReplacement(folder, 'Travel.txt', 'after', 'link'));
  await assert.rejects(call(crashing));
  const path = 'checklists/templates/Travel.txt';
  assert.equal(await readFile(join(folder, path), 'utf8'), 'Check train');
  const recovered = await call(await connectToCollection(t, folder));
  assert.equal(recovered.isError, false);
  assert.equal(recovered.structuredContent.path, path);
  await assert.rejects(readFile(join(folder, 'checklists/templates/Travel-2.txt')), { code: 'ENOENT' });
});

test('writes the context catalog with PlainDo rules and preserves comments, tags in use, and BOM', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const catalog = join(folder, 'contexts.txt');
  const initial = '\uFEFF@retired\r\nNotes with @example\r\n@home\r\n';
  await writeFile(catalog, initial);
  await writeFile(join(folder, 'todo.txt'), 'Call supplier @home\r\n');
  const client = await connectToCollection(t, folder, async ({ params }) => {
    assert.equal(await readFile(catalog, 'utf8'), initial);
    assert.match(params.message, /\+ @office\n- @retired/u);
    return { action: 'accept', content: { confirm: true } };
  });
  const read = () => client.callTool({ name: 'read_collection_file', arguments: {} });
  const before = (await read()).structuredContent;
  assert.deepEqual(before.savedContexts, ['retired', 'home']);
  assert.ok(!before.contexts.includes('example'));
  const write = (request) => client.callTool({ name: 'write_collection_file', arguments: {
    change: { kind: 'contexts', expected_revision: before.catalogRevision, ...request },
  } });
  assert.equal((await write({ remove: ['home'] })).structuredContent.code, 'CONTEXT_IN_USE');
  const saved = await write({ add: ['@office'], remove: ['retired'] });
  assert.equal(saved.isError, false);
  assert.deepEqual(await readFile(catalog), Buffer.from('\uFEFFNotes with @example\r\n@home\r\n@office\r\n'));
  assert.deepEqual((await read()).structuredContent.savedContexts, ['home', 'office']);
  assert.equal((await write({ add: ['stale'] })).structuredContent.code, 'FILE_CONFLICT');
});

test('creates and updates a local note and changes one record link at a time', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  await mkdir(join(folder, 'checklists'));
  const note = 'files/Project 50%20.md';
  const checklist = 'checklists/review.txt';
  await writeFile(join(folder, checklist), 'Review actions\n');
  const todo = join(folder, 'todo.txt');
  const original = '2026-12-10 Review the project file:checklists/review.txt unknown:preserved\r\n';
  await writeFile(todo, original);
  let editedExternally = false;
  const client = await connectToCollection(t, folder, async ({ params }) => {
    if (editedExternally) {
      assert.match(params.message, /Replace files\/Project/u);
      await writeFile(join(folder, note), 'From a text editor\n');
    }
    return { action: 'accept', content: { confirm: true } };
  });
  const write = (text, expected_revision) => client.callTool({ name: 'write_collection_file', arguments: {
    change: { kind: 'note', path: note, text, expected_revision },
  } });
  const create = await write('Πρώτη σημείωση\n', null);
  assert.equal(create.structuredContent.status, 'created');
  const file = await client.callTool({ name: 'read_collection_file', arguments: { path: note } });
  assert.equal(file.structuredContent.text, 'Πρώτη σημείωση\n');
  assert.equal(file.structuredContent.revision, create.structuredContent.revision);
  const replacement = await write('Νέα σημείωση\n', file.structuredContent.revision);
  assert.equal(replacement.structuredContent.status, 'updated');
  assert.equal((await write('Would overwrite', null)).structuredContent.code, 'FILE_CONFLICT');

  const findSource = async () => (await client.callTool({ name: 'list_tasks', arguments: { list: 'todo' } })).structuredContent.records[0].source;
  const edit = (source, action, path) => client.callTool({ name: 'edit_record', arguments: { source, file_link: { action, path } } });
  assert.equal((await edit(await findSource(), 'link', note)).structuredContent.status, 'updated');
  assert.match(await readFile(todo, 'utf8'), /file:files\/Project%2050%2520\.md/u);
  assert.equal((await edit(await findSource(), 'unlink', checklist)).structuredContent.status, 'updated');
  assert.equal(await readFile(todo, 'utf8'), '2026-12-10 Review the project unknown:preserved file:files/Project%2050%2520.md\r\n');
  assert.equal(await readFile(join(folder, checklist), 'utf8'), 'Review actions\n');

  editedExternally = true;
  assert.equal((await write('Outdated note', replacement.structuredContent.revision)).structuredContent.code, 'FILE_CONFLICT');
  assert.equal(await readFile(join(folder, note), 'utf8'), 'From a text editor\n');
});

test('reads external locations as metadata and edits only the selected record with approval', { timeout: 30_000 }, async (t) => {
  const folder = await createFixture(t);
  const outside = await createFixture(t);
  const externalFile = join(outside, 'Σχέδιο 50%20.md');
  const externalPath = externalFile.replaceAll(sep, '/');
  const encoded = externalPath.replaceAll('%', '%25').replaceAll(' ', '%20');
  const localFile = 'files/note.md';
  const todo = join(folder, 'todo.txt');
  const first = '2026-12-10 Review notes path:/sample/keep path:relative path:/sample/keep unknown:keep file:files/note.md';
  const added = first + ' path:' + encoded;
  const removed = added.replace(' path:relative', '');
  const removedDuplicate = removed.replace(' path:/sample/keep', '');
  const asList = (raw) => Buffer.from('\uFEFF' + raw + '\r\n2026-12-11 Another record\r\n');
  await mkdir(join(folder, 'files'));
  await writeFile(join(folder, localFile), 'Collection note\n');
  await writeFile(externalFile, 'External fixture\n');
  await writeFile(todo, asList(first));

  const previews = [];
  let confirm = false;
  const client = await connectToCollection(t, folder, ({ params }) => {
    previews.push(params.message);
    return { action: 'accept', content: { confirm } };
  });
  const current = async () => (await client.callTool({ name: 'list_tasks', arguments: { list: 'todo' } })).structuredContent.records[0];
  const edit = (source, external_location) => client.callTool({ name: 'edit_record', arguments: { source, external_location } });
  const readFileTool = (path) => client.callTool({ name: 'read_collection_file', arguments: { path } });

  const initial = await current();
  assert.deepEqual(initial.externalLocations, [
    { index: 0, value: '/sample/keep', path: '/sample/keep' },
    { index: 1, value: 'relative', path: null },
    { index: 2, value: '/sample/keep', path: '/sample/keep' },
  ]);
  const link = { action: 'link', path: externalFile };
  for (const path of [externalFile, 'path:' + encoded, 'file:' + encoded]) {
    const result = await readFileTool(path);
    assert.equal(result.structuredContent.code, 'INVALID_COLLECTION_PATH');
  }
  assert.equal((await readFileTool(localFile)).structuredContent.text, 'Collection note\n');
  assert.equal((await edit(initial.source, link)).structuredContent.status, 'declined');
  assert.deepEqual(await readFile(todo), asList(first));
  assert.equal((await edit(initial.source, { action: 'link', path: 'relative' })).structuredContent.code, 'INVALID_RECORD_EDIT');
  assert.equal((await edit(initial.source, { action: 'unlink', index: 3 })).structuredContent.code, 'INVALID_RECORD_EDIT');
  assert.equal(previews.length, 1);

  confirm = true;
  const updated = (await edit(initial.source, link)).structuredContent;
  assert.equal(updated.status, 'updated', updated.code);
  assert.ok(previews.at(-1).includes('After: ' + added));
  assert.deepEqual(await readFile(todo), asList(added));
  const saved = await current();
  assert.deepEqual(saved.externalLocations[3], { index: 3, value: encoded, path: externalPath });
  assert.equal((await readFileTool('path:' + saved.externalLocations[3].value)).structuredContent.code, 'INVALID_COLLECTION_PATH');
  assert.equal((await edit(initial.source, { action: 'unlink', index: 1 })).structuredContent.code, 'RECORD_CONFLICT');
  assert.equal((await edit(saved.source, { action: 'unlink', index: 1 })).structuredContent.status, 'updated');
  assert.ok(previews.at(-1).includes('Before: ' + added));
  assert.ok(previews.at(-1).includes('After: ' + removed));
  assert.deepEqual(await readFile(todo), asList(removed));
  const unlink = { action: 'unlink', index: 0 };
  const beforeUnlink = await current();
  confirm = false;
  assert.equal((await edit(beforeUnlink.source, unlink)).structuredContent.status, 'declined');
  assert.deepEqual(await readFile(todo), asList(removed));
  confirm = true;
  assert.equal((await edit(beforeUnlink.source, unlink)).structuredContent.status, 'updated');
  assert.deepEqual(await readFile(todo), asList(removedDuplicate));
  const beforeMove = await current();
  assert.deepEqual(beforeMove.externalLocations, [
    { index: 0, value: '/sample/keep', path: '/sample/keep' },
    { index: 1, value: encoded, path: externalPath },
  ]);
  const moved = await client.callTool({ name: 'organize_record', arguments: {
    request_id: randomUUID(), source: beforeMove.source, destination: 'somedaymaybe.txt',
  } });
  assert.equal(moved.structuredContent.status, 'organized', JSON.stringify(moved.structuredContent));
  const destination = await client.callTool({ name: 'list_tasks', arguments: { list: 'somedaymaybe' } });
  assert.deepEqual(destination.structuredContent.records[0].externalLocations, beforeMove.externalLocations);
  assert.deepEqual(await readFile(todo), Buffer.from('\uFEFF2026-12-11 Another record\r\n'));
  assert.equal(await readFile(externalFile, 'utf8'), 'External fixture\n');
});

test('guides a Weekly Review step at a time and resumes checked items in a new server', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const client = await connectToCollection(t, folder, () => ({ action: 'accept', content: { confirm: true } }));
  const review = (connection, args = {}) => connection.callTool({ name: 'weekly_review', arguments: args });
  const missing = await review(client);
  assert.equal(missing.structuredContent.status, 'missing_checklist');
  await assert.rejects(readFile(join(folder, 'checklists/weekly-review.txt')), { code: 'ENOENT' });
  const first = await client.callTool({ name: missing.structuredContent.start.tool, arguments: missing.structuredContent.start.arguments });
  assert.equal(first.isError, false);
  const initial = (await review(client)).structuredContent;
  assert.equal(initial.progress.checked, 0);
  assert.deepEqual(initial.guidance.writes, ['add_to_inbox']);
  const firstCheck = await client.callTool({ name: initial.markDone.tool, arguments: initial.markDone.arguments });
  assert.equal(firstCheck.isError, false);
  const inboxStep = (await review(client)).structuredContent;
  assert.equal(inboxStep.progress.checked, 1);
  assert.deepEqual(inboxStep.guidance.read, [{ tool: 'list_tasks', arguments: { list: 'inbox' } }]);
  assert.deepEqual(inboxStep.guidance.writes, ['organize_record']);
  const captured = await client.callTool({ name: 'add_to_inbox', arguments: { text: 'Follow up with the supplier', request_id: randomUUID() } });
  assert.equal(captured.structuredContent.status, 'added');
  const inbox = await client.callTool({ name: 'list_tasks', arguments: { list: 'inbox' } });
  const organized = await client.callTool({ name: 'organize_record', arguments: {
    request_id: randomUUID(), source: inbox.structuredContent.records[0].source, destination: 'todo.txt',
  } });
  assert.equal(organized.structuredContent.status, 'organized');
  assert.equal(await readFile(join(folder, 'inbox.txt'), 'utf8'), '');
  assert.equal((await client.callTool({ name: inboxStep.markDone.tool, arguments: inboxStep.markDone.arguments })).isError, false);

  const resumedClient = await connectToCollection(t, folder);
  const resumed = (await review(resumedClient, { path: inboxStep.path })).structuredContent;
  assert.equal(resumed.progress.checked, 2);
  assert.match(resumed.nextItem.text, /Empty your head/u);
  const unchecked = await resumedClient.callTool({ name: 'set_checklist_item', arguments: {
    path: resumed.path, checked: false, line: resumed.items[1].line, expected_revision: resumed.revision,
  } });
  assert.equal(unchecked.isError, false);
  assert.equal((await review(resumedClient)).structuredContent.nextItem.text, inboxStep.nextItem.text);
});

test('a managed Weekly Review preserves spaces and literal percent escapes in its checklist path', { timeout: 20_000 }, async (t) => {
  const folder = await createFixture(t);
  const path = 'checklists/Trip Plan%20.txt';
  const encoded = 'checklists/Trip%20Plan%2520.txt';
  const differentPath = 'checklists/Trip Plan .txt';
  const receipt = join(folder, '.gtd', 'weekly-review-weekly.json');
  const original = '\uFEFFx Empty the inbox\r\n\r\nx Review Projects\r\n';
  await mkdir(join(folder, 'checklists'));
  await writeFile(join(folder, path), original);
  await writeFile(join(folder, differentPath), original);
  await writeFile(join(folder, 'todo.txt'),
    `Do the weekly review file:${encoded} id:weekly t:2026-12-14 rec:+1w plaindo-weekly:reset`);
  let allowed = false;
  const client = await connectToCollection(t, folder, ({ params }) => {
    assert.match(params.message, /Uncheck 2 checked item/u);
    return { action: 'accept', content: { confirm: allowed } };
  });
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  const listed = await call('list_tasks', { list: 'todo' });
  assert.deepEqual(listed.structuredContent.records[0].fileLinks, [
    { value: encoded, path, kind: 'checklist' },
  ]);
  assert.ok((await call('read_collection_file')).structuredContent.checklists.includes(path));
  const linked = (await call('read_collection_file', { path: `file:${encoded}` })).structuredContent;
  assert.equal(linked.kind, 'checklist');
  assert.equal(linked.path, path);
  const initial = (await call('weekly_review')).structuredContent;
  assert.equal(initial.status, 'reset_required');
  assert.equal(initial.markDone, undefined);
  await assert.rejects(readFile(receipt), { code: 'ENOENT' });
  assert.equal((await call('set_checklist_item', { path, line: 0, checked: false, expected_revision: initial.revision })).structuredContent.code,
    'WEEKLY_REVIEW_RESET_REQUIRED');
  assert.equal((await call(initial.prepare.tool, initial.prepare.arguments)).structuredContent.status, 'declined');
  assert.equal(await readFile(join(folder, path), 'utf8'), original);
  allowed = true;
  const prepared = await call(initial.prepare.tool, initial.prepare.arguments);
  assert.equal(prepared.structuredContent.status, 'prepared', JSON.stringify(prepared.content));
  assert.equal(await readFile(join(folder, path), 'utf8'), '\uFEFFEmpty the inbox\r\n\r\nReview Projects\r\n');
  assert.deepEqual(JSON.parse(await readFile(receipt, 'utf8')), { path, status: 'done' });
  const active = (await call('weekly_review', { path })).structuredContent;
  assert.equal(active.nextItem.text, 'Empty the inbox');
  assert.equal((await call(active.markDone.tool, active.markDone.arguments)).structuredContent.status, 'updated');
  assert.equal((await call(initial.prepare.tool, initial.prepare.arguments)).structuredContent.status, 'already_prepared');
  const restarted = await connectToCollection(t, folder);
  const resumed = (await restarted.callTool({ name: 'weekly_review', arguments: {} })).structuredContent;
  assert.equal(resumed.path, path);
  assert.equal(resumed.progress.checked, 1);
  assert.equal(resumed.nextItem.text, 'Review Projects');
  assert.equal(await readFile(join(folder, differentPath), 'utf8'), original);
});

test('continues a PlainDo device-folder reset receipt and preserves changed bytes on an older receipt', { timeout: 20_000 }, async (t) => {
  const folder = await createFixture(t);
  const path = 'checklists/weekly-review.txt';
  const checklist = join(folder, path);
  const todo = join(folder, 'todo.txt');
  const row = `Do the weekly review file:${path} id:weekly t:2026-12-14 rec:+1w plaindo-weekly:reset`;
  const initial = 'x Review projects\n';
  const pending = { path, status: 'pending', source: `"sha256-${createHash('sha256').update(initial).digest('hex')}"`, target: 'Review projects\n' };
  await mkdir(join(folder, 'checklists'));
  await mkdir(join(folder, '.gtd'));
  await writeFile(todo, row);
  await writeFile(checklist, initial);
  await writeFile(join(folder, '.gtd', 'weekly-review-weekly.json'), JSON.stringify(pending));
  const client = await connectToCollection(t, folder, () => ({ action: 'accept', content: { confirm: true } }));
  const read = async () => (await client.callTool({ name: 'weekly_review', arguments: { path } })).structuredContent;
  const prepare = async () => {
    const response = await read();
    assert.equal(response.status, 'reset_required');
    return client.callTool({ name: response.prepare.tool, arguments: response.prepare.arguments });
  };
  const prepared = await prepare();
  assert.equal(prepared.structuredContent.status, 'prepared', JSON.stringify(prepared.content));
  assert.equal(await readFile(checklist, 'utf8'), pending.target);
  const latest = 'x Review projects\nNew item\n';
  const run = 'a'.repeat(32);
  const nextReceipt = join(folder, '.gtd', `weekly-review-${run}.json`);
  await writeFile(todo, `${row} plaindo-weekly-run:${run}`);
  await writeFile(checklist, latest);
  await writeFile(nextReceipt, JSON.stringify(pending));
  const resumed = await prepare();
  assert.equal(resumed.structuredContent.status, 'prepared', JSON.stringify(resumed.content));
  assert.match(resumed.structuredContent.warning, /latest checks were kept/u);
  assert.equal(await readFile(checklist, 'utf8'), latest);
  assert.deepEqual(JSON.parse(await readFile(nextReceipt, 'utf8')), { path, status: 'done' });
});

test('Weekly Review finds the checklist linked by PlainDo and reports complete when all items are checked', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const path = 'checklists/custom-review.txt';
  await mkdir(join(folder, 'checklists'));
  await writeFile(join(folder, 'todo.txt'), `Do the weekly review file:${path} id:weekly t:2026-12-14 rec:+1w plaindo-weekly:keep`);
  await writeFile(join(folder, path), 'x Empty the inbox\r\nReview Projects\r\n');
  const client = await connectToCollection(t, folder);
  const response = await client.callTool({ name: 'weekly_review', arguments: {} });
  assert.equal(response.structuredContent.path, path);
  assert.deepEqual(response.structuredContent.guidance.read, [{ tool: 'list_projects', arguments: {} }]);
  await client.callTool({ name: response.structuredContent.markDone.tool, arguments: response.structuredContent.markDone.arguments });
  const finished = await client.callTool({ name: 'weekly_review', arguments: {} });
  assert.equal(finished.structuredContent.status, 'complete');
  assert.equal(finished.structuredContent.nextItem, null);
  assert.equal(finished.structuredContent.markDone, undefined);
});

test('checklist updates change only one prefix and detect an external edit', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const path = 'checklists/review.txt';
  const file = join(folder, path);
  const original = '\uFEFFΈλεγχος Inbox  \r\n\r\nx Έλεγχος έργων\r\nLater';
  const task = 'Review the week file:checklists/review.txt\r\n';
  await mkdir(join(folder, 'checklists/templates'), { recursive: true });
  await Promise.all([
    writeFile(file, original), writeFile(join(folder, 'todo.txt'), task),
    writeFile(join(folder, 'checklists/templates/review.txt'), original),
  ]);
  const client = await connectToCollection(t, folder);
  const read = () => client.callTool({ name: 'read_collection_file', arguments: { path } });
  const write = (args) => client.callTool({ name: 'set_checklist_item', arguments: { path, ...args } });
  const before = (await read()).structuredContent;
  const first = await write({ line: 0, checked: true, expected_revision: before.revision });
  assert.equal(first.isError, false);
  assert.deepEqual(first.structuredContent.item, { line: 0, text: 'Έλεγχος Inbox  ', checked: true });
  const checked = original.replace('Έλεγχος Inbox', 'x Έλεγχος Inbox');
  assert.deepEqual(await readFile(file), Buffer.from(checked));
  assert.equal((await read()).structuredContent.revision, first.structuredContent.revision);

  const noop = await write({ line: 0, checked: true, expected_revision: first.structuredContent.revision });
  assert.equal(noop.structuredContent.status, 'unchanged');
  const blank = await write({ line: 1, checked: true, expected_revision: first.structuredContent.revision });
  assert.equal(blank.structuredContent.code, 'INVALID_ITEM');
  const template = await write({ path: 'checklists/templates/review.txt', line: 0, checked: true, expected_revision: before.revision });
  assert.equal(template.isError, true);
  assert.deepEqual(await readFile(join(folder, 'checklists/templates/review.txt')), Buffer.from(original));

  const external = checked.replace('Later', 'Externally edited');
  await writeFile(file, external);
  const stale = await write({ line: 2, checked: false, expected_revision: first.structuredContent.revision });
  assert.equal(stale.isError, true);
  assert.equal(stale.structuredContent.code, 'CHECKLIST_CONFLICT');
  assert.deepEqual(await readFile(file), Buffer.from(external));

  const current = (await read()).structuredContent;
  const unchecked = await write({ line: 2, checked: false, expected_revision: current.revision });
  assert.equal(unchecked.structuredContent.status, 'updated');
  assert.deepEqual(await readFile(file), Buffer.from(external.replace('x Έλεγχος έργων', 'Έλεγχος έργων')));
  assert.equal(await readFile(join(folder, 'todo.txt'), 'utf8'), task);
});

test('appends an unchecked item and resets checks while preserving checklist text and encoding', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const path = 'checklists/review.txt';
  const file = join(folder, path);
  await mkdir(join(folder, 'checklists'));
  const original = '\uFEFFx Έλεγχος Inbox  \r\n\r\nΕπόμενο βήμα\r\n';
  await writeFile(file, original);
  const client = await connectToCollection(t, folder);
  const update = (expected_revision, change) => client.callTool({ name: 'update_checklist', arguments: { path, expected_revision, change } });
  const revision = createHash('sha256').update(original).digest('hex');
  const appended = await update(revision, { kind: 'append', text: 'x literal prefix' });
  assert.equal(appended.isError, false);
  const addedItem = appended.structuredContent.entries.at(-1).item;
  assert.equal(addedItem.checked, false);
  assert.deepEqual(await readFile(file), Buffer.from(`${original} x literal prefix\r\n`));
  assert.equal((await update(revision, { kind: 'append', text: 'Stale item' })).structuredContent.code, 'CHECKLIST_CONFLICT');

  const reset = await update(appended.structuredContent.revision, { kind: 'uncheck_all' });
  assert.equal(reset.structuredContent.status, 'updated');
  assert.deepEqual(await readFile(file), Buffer.from(`${original.replace('x Έλεγχος', 'Έλεγχος')} x literal prefix\r\n`));
  assert.equal((await update(reset.structuredContent.revision, { kind: 'uncheck_all' })).structuredContent.status, 'unchanged');
});

test('previews checklist deletion and leaves linked records and other files exactly as they were', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  await mkdir(join(folder, 'checklists/templates'), { recursive: true });
  const path = 'checklists/review.txt';
  const template = 'checklists/templates/review.txt';
  const todo = join(folder, 'todo.txt');
  const original = 'x Review Inbox\nReview Projects\n';
  const linked = 'Do the review file:checklists/review.txt\r\n';
  await Promise.all([
    writeFile(join(folder, path), original), writeFile(join(folder, template), 'Template item\n'),
    writeFile(todo, linked), writeFile(join(folder, 'checklists/other.txt'), 'Other file\n'),
  ]);
  let disposition = 'decline';
  const client = await connectToCollection(t, folder, async ({ params }) => {
    assert.match(params.message, /Permanently delete the checklist checklists\/review\.txt\?\n\nItems in this file: 2/u);
    assert.equal(await readFile(join(folder, path), 'utf8'), original);
    if (disposition === 'edit') await writeFile(join(folder, path), 'External edit\n');
    return disposition === 'decline' ? { action: 'decline' } : { action: 'accept', content: { confirm: true } };
  });
  const remove = (connection, selected, revision) => connection.callTool({ name: 'update_checklist', arguments: {
    path: selected, expected_revision: revision, change: { kind: 'delete' },
  } });
  const revision = createHash('sha256').update(original).digest('hex');
  assert.equal((await remove(client, path, revision)).structuredContent.status, 'declined');
  disposition = 'edit';
  assert.equal((await remove(client, path, revision)).structuredContent.code, 'CHECKLIST_CONFLICT');
  assert.equal(await readFile(join(folder, path), 'utf8'), 'External edit\n');
  await writeFile(join(folder, path), original);
  disposition = 'accept';
  assert.equal((await remove(client, path, revision)).structuredContent.status, 'deleted');
  await assert.rejects(readFile(join(folder, path)), { code: 'ENOENT' });
  assert.equal(await readFile(todo, 'utf8'), linked);
  assert.equal(await readFile(join(folder, template), 'utf8'), 'Template item\n');
  assert.equal(await readFile(join(folder, 'checklists/other.txt'), 'utf8'), 'Other file\n');

  await writeFile(join(folder, template), Buffer.from([255]));
  const invalid = await client.callTool({ name: 'read_collection_file', arguments: { path: template } });
  assert.equal(invalid.isError, true);
  assert.equal(invalid.structuredContent.code, 'INVALID_UTF8');
  const approvesTemplate = await connectToCollection(t, folder, ({ params }) => {
    assert.match(params.message, /Permanently delete the template checklists\/templates\/review\.txt/u);
    return { action: 'accept', content: { confirm: true } };
  });
  assert.equal((await remove(approvesTemplate, template, invalid.structuredContent.revision)).structuredContent.status, 'deleted');
  await assert.rejects(readFile(join(folder, template)), { code: 'ENOENT' });
});

test('competing checklist writers cannot both apply the same revision', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const path = 'checklists/review.txt';
  const file = join(folder, path);
  await mkdir(dirname(file));
  const original = 'First\nSecond\n';
  await writeFile(file, original);
  const clients = await Promise.all([connectToCollection(t, folder), connectToCollection(t, folder)]);
  const read = await clients[0].callTool({ name: 'read_collection_file', arguments: { path } });
  const results = await Promise.all(clients.map((client, line) => client.callTool({
    name: 'set_checklist_item', arguments: { path, line, checked: true, expected_revision: read.structuredContent.revision },
  })));
  assert.equal(results.filter(({ isError }) => !isError).length, 1);
  const rejected = results.find(({ isError }) => isError);
  assert.match(rejected.structuredContent.code, /^(CHECKLIST_BUSY|CHECKLIST_CONFLICT)$/u);
  const line = results.find(({ isError }) => !isError).structuredContent.item.line;
  assert.equal(await readFile(file, 'utf8'), line === 0 ? 'x First\nSecond\n' : 'First\nx Second\n');
});

test('optional file reads reject linked escapes, unlinked notes, and invalid UTF-8', { timeout: 10_000 }, async (t) => {
  const root = await createFixture(t);
  const folder = join(root, 'collection');
  const outside = join(root, 'outside');
  await Promise.all([mkdir(join(folder, 'files'), { recursive: true }), mkdir(outside)]);
  await Promise.all([
    writeFile(join(outside, 'note.txt'), 'Outside the collection'),
    writeFile(join(folder, 'unlinked.txt'), 'Unlinked'),
    writeFile(join(folder, 'files/invalid.txt'), Buffer.from([255])),
    writeFile(join(folder, 'todo.txt'), 'Read file:files/external/note.txt file:files/invalid.txt file:files/missing.txt'),
    symlink(outside, join(folder, 'files/external'), 'junction'),
  ]);
  const client = await connectToCollection(t, folder);
  const call = (path) => client.callTool({ name: 'read_collection_file', arguments: { path } });
  const catalog = await client.callTool({ name: 'read_collection_file', arguments: {} });
  assert.equal(catalog.isError, false);
  assert.deepEqual(catalog.structuredContent.checklists, []);
  assert.deepEqual(catalog.structuredContent.templates, []);
  assert.deepEqual(catalog.structuredContent.contexts, []);

  for (const [path, reason] of [
    ['file:%2e%2e/outside/note.txt', /collection-relative/u],
    ['files/external/note.txt', /OUTSIDE_COLLECTION/u],
    ['unlinked.txt', /not linked/u],
    ['files/invalid.txt', /INVALID_UTF8/u],
    ['files/missing.txt', /ENOENT/u],
  ]) {
    const result = await call(path);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, reason);
  }
});

test('list_tasks reads one list in file order using the shared parser', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const listPath = join(folder, 'waitingfor.txt');
  const text = '\uFEFF' + [
    '(B) 2026-12-10 Περιμένω απάντηση +trip @phone due:2026-12-18 who:Alex custom:value',
    '',
    'x 2026-12-12 2026-12-11 Reply received +trip',
    'x 2026-12-13 2026-12-12 Call cancelled status:cancelled',
    'Ambiguous date due:2026-12-18 due:2026-12-19',
    'Invalid date due:2026-02-30',
  ].join('\r\n');
  await writeFile(listPath, text);
  await mkdir(join(folder, 'projects.txt'));
  const client = await connectToCollection(t, folder);

  const { tools } = await client.listTools();
  const tool = tools.find(({ name }) => name === 'list_tasks');
  assert.deepEqual(tool.inputSchema.properties.list.enum, [
    'inbox', 'todo', 'projects', 'waitingfor', 'somedaymaybe', 'ticklers', 'reference', 'horizons', 'done',
  ]);
  assert.deepEqual(tool.inputSchema.required, ['list']);

  const request = { name: 'list_tasks', arguments: { list: 'waitingfor' } };
  const first = await client.callTool(request);
  assert.equal(first.isError, false);
  const { list, file, records } = first.structuredContent;
  assert.equal(list, 'waitingfor');
  assert.equal(file, 'waitingfor.txt');
  assert.deepEqual(records.map(({ description }) => description), [
    'Περιμένω απάντηση', 'Reply received', 'Call cancelled', 'Ambiguous date', 'Invalid date',
  ]);
  assert.deepEqual(records.map(({ status }) => status), ['open', 'completed', 'cancelled', 'open', 'open']);
  assert.deepEqual(records[0], {
    description: 'Περιμένω απάντηση', status: 'open', priority: 'B', creationDate: '2026-12-10',
    source: { file: 'waitingfor.txt', line: 0, revision: createHash('sha256').update(text).digest('hex') },
    projects: ['trip'], contexts: ['phone'], dueDate: '2026-12-18', waitingFor: ['Alex'], metadata: [
      { key: 'due', value: '2026-12-18' }, { key: 'who', value: 'Alex' }, { key: 'custom', value: 'value' },
    ],
  });
  assert.equal(records[1].closureDate, '2026-12-12');
  assert.equal(records[3].dueDate, undefined);
  assert.equal(records[4].dueDate, undefined);
  assert.equal(await readFile(listPath, 'utf8'), text);

  await writeFile(listPath, 'External update\r\n');
  const updated = await client.callTool(request);
  assert.deepEqual(updated.structuredContent.records.map(({ description }) => description), ['External update']);
});

test('record tools expose interpreted metadata and preserve the parsed fields', { timeout: 10_000 }, async (t) => {
  const { version } = JSON.parse(await readFile(new URL('../node_modules/@plaindo/gtdtxt-core/package.json', import.meta.url), 'utf8'));
  const folder = await createFixture(t);
  const todo = [
    'Inspect equipment id:t12 parent:t10 after:t21,w22 t:2026-12-15 due:2026-12-20 est:2h rec:+1w',
    '  file:checklists/inspection.txt file:files/Test%20notes.txt file:../outside.txt url:https://example.org/report custom:one custom:two',
  ].join('') + '\nAmbiguous id:t1 id:t2 parent:t3 parent:t4 t:2026-12-15 t:2026-12-16 rec:1w rec:2w' +
    '\nLegacy task rec:5b rec:+1m h:3';
  await writeFile(join(folder, 'todo.txt'), todo);
  await writeFile(join(folder, 'waitingfor.txt'), 'Await confirmation who:Team_Lead who:Supplier');
  await writeFile(join(folder, 'horizons.txt'), 'Protect focus time h:2 h:4\nLegacy statement h:1 h:5');
  await writeFile(join(folder, 'done.txt'), 'x 2026-12-13 Purchase equipment from:waitingfor pri:B\nx Legacy closure\nx (C) 2026-12-13 Calibration complete pri:D');
  const client = await connectToCollection(t, folder);

  async function list(name) {
    const result = await client.callTool({ name: 'list_tasks', arguments: { list: name } });
    assert.equal(result.isError, false);
    return result.structuredContent.records;
  }

  const [record, ambiguous, legacyTask] = await list('todo');
  assert.equal(record.id, 't12');
  assert.equal(record.parentId, 't10');
  assert.deepEqual(record.prerequisiteIds, ['t21', 'w22']);
  assert.equal(record.startDate, '2026-12-15');
  assert.equal(record.dueDate, '2026-12-20');
  assert.equal(record.estimateMinutes, 120);
  assert.deepEqual(record.recurrence, { interval: 1, unit: 'w', scheduled: true });
  assert.deepEqual(record.urls, ['https://example.org/report']);
  assert.deepEqual(record.fileLinks, [
    { value: 'checklists/inspection.txt', path: 'checklists/inspection.txt', kind: 'checklist' },
    { value: 'files/Test%20notes.txt', path: 'files/Test notes.txt', kind: 'file' },
    { value: '../outside.txt', path: null, kind: 'file' },
  ]);
  assert.deepEqual(record.metadata.filter(({ key }) => key === 'custom'), [
    { key: 'custom', value: 'one' }, { key: 'custom', value: 'two' },
  ]);
  for (const field of ['id', 'parentId', 'startDate']) assert.equal(Object.hasOwn(ambiguous, field), false);
  assert.equal(ambiguous.metadata.length, 8);
  assert.deepEqual(ambiguous.recurrence, { interval: 1, unit: 'w', scheduled: false });
  assert.deepEqual(ambiguous.metadata.filter(({ key }) => key === 'rec').map(({ value }) => value), ['1w', '2w']);
  assert.equal(legacyTask.recurrence, undefined);
  assert.equal(legacyTask.horizon, undefined);
  const legacyMetadata = [{ key: 'rec', value: '5b' }, { key: 'rec', value: '+1m' }];
  if (version === '0.1.0') legacyMetadata.push({ key: 'h', value: '3' });
  else assert.equal(legacyTask.description, 'Legacy task h:3');
  assert.deepEqual(legacyTask.metadata, legacyMetadata);

  const result = await client.callTool({ name: 'search', arguments: { query: 'Inspect equipment' } });
  assert.equal(result.isError, false);
  assert.deepEqual(result.structuredContent.records, [{ file: 'todo.txt', ...record }]);
  assert.deepEqual((await list('waitingfor'))[0].waitingFor, ['Team Lead', 'Supplier']);
  const [horizon, legacyHorizon] = await list('horizons');
  assert.equal(horizon.horizon, undefined);
  assert.deepEqual(horizon.metadata.map(({ value }) => value), ['2', '4']);
  assert.equal(legacyHorizon.horizon, undefined);
  const [archived, legacy, prioritized] = await list('done');
  assert.equal(archived.archiveSource, 'waitingfor.txt');
  assert.equal(archived.originalPriority, 'B');
  assert.equal(legacy.archiveSource, 'todo.txt');
  assert.equal(legacy.closureDate, undefined);
  assert.equal(prioritized.originalPriority, version === '0.1.0' ? 'D' : 'C');
  assert.equal(await readFile(join(folder, 'todo.txt'), 'utf8'), todo);
});

test('record editing previews a shared PlainDo edit and preserves the other bytes', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const file = join(folder, 'todo.txt');
  const original = '\uFEFF(A) 2026-12-10 Call  vendor +kitchen @phone custom:one due:2026-12-18\r\n\r\nOther task';
  const edited = original.replace('Call  vendor', 'Call supplier').replace('due:2026-12-18', 'due:2026-12-20');
  await writeFile(file, original);
  let disposition = 'decline';
  const client = await connectToCollection(t, folder, async ({ params }) => {
    assert.equal(await readFile(file, 'utf8'), original);
    assert.match(params.message, /Before:.*Call  vendor.*\nAfter:.*Call supplier.*due:2026-12-20/u);
    return disposition === 'accept' ? { action: 'accept', content: { confirm: true } } : { action: 'decline' };
  });
  const listed = await client.callTool({ name: 'list_tasks', arguments: { list: 'todo' } });
  const source = listed.structuredContent.records[0].source;
  const call = (changes) => client.callTool({ name: 'edit_record', arguments: { source, ...changes } });
  const changes = { description: 'Call supplier', fields: { due: '2026-12-20' } };
  assert.equal((await call(changes)).structuredContent.status, 'declined');
  assert.equal(await readFile(file, 'utf8'), original);
  assert.equal((await call({ fields: { due: '2026-02-30' } })).structuredContent.code, 'INVALID_RECORD_EDIT');
  disposition = 'accept';
  assert.equal((await call(changes)).structuredContent.status, 'updated');
  assert.deepEqual(await readFile(file), Buffer.from(edited));
  assert.equal((await call(changes)).structuredContent.code, 'RECORD_CONFLICT');
});

test('record editing cannot apply a preview after the file changes during approval', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const file = join(folder, 'todo.txt');
  const external = 'Externally updated task\n';
  await writeFile(file, 'Original task\n');
  const client = await connectToCollection(t, folder, async () => {
    await writeFile(file, external);
    return { action: 'accept', content: { confirm: true } };
  });
  const listed = await client.callTool({ name: 'list_tasks', arguments: { list: 'todo' } });
  const result = await client.callTool({ name: 'edit_record', arguments: {
    source: listed.structuredContent.records[0].source, description: 'A stale edit',
  } });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, 'RECORD_CONFLICT');
  assert.equal(await readFile(file, 'utf8'), external);
});

test('organizes an Inbox capture with the shared rules, creating links and retaining its ID', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const inbox = join(folder, 'inbox.txt');
  const todo = join(folder, 'todo.txt');
  const capture = '2026-12-10 Request quote id:22 custom:keep';
  const inboxBefore = `${capture}\r\nAnother capture\r\n`;
  await writeFile(inbox, inboxBefore);
  await writeFile(todo, '2026-12-09 Renovate room +home\r\n');
  let promptCount = 0;
  const client = await connectToCollection(t, folder, async ({ params }) => {
    promptCount++;
    if (promptCount === 1) {
      assert.equal(await readFile(inbox, 'utf8'), inboxBefore);
      assert.match(params.message, /Move from inbox\.txt to todo\.txt/u);
      assert.match(params.message, /\+ 2026-12-09 Renovate room \+home id:/u);
      assert.match(params.message, /- 2026-12-10 Request quote id:22 custom:keep/u);
    }
    return { action: 'accept', content: { confirm: true } };
  });
  const read = async (list) => (await client.callTool({ name: 'list_tasks', arguments: { list } })).structuredContent.records;
  const source = (await read('inbox'))[0].source;
  const parent = (await read('todo'))[0].source;
  const args = { request_id: randomUUID(), source, destination: 'todo.txt', parent, fields: { projects: 'home', contexts: 'phone' } };
  const call = (parameters) => client.callTool({ name: 'organize_record', arguments: parameters });
  const moved = await call(args);
  assert.equal(moved.isError, false, JSON.stringify(moved.content));
  assert.deepEqual(moved.structuredContent.changedFiles, ['todo.txt', 'inbox.txt']);
  assert.equal(await readFile(inbox, 'utf8'), 'Another capture\r\n');
  const records = await read('todo');
  assert.equal(records[1].id, '22');
  assert.equal(records[1].parentId, records[0].id);
  assert.deepEqual(records[1].contexts, ['phone']);
  assert.deepEqual(records[1].projects, ['home']);
  assert.ok(records[1].metadata.some(({ key, value }) => key === 'custom' && value === 'keep'));
  assert.deepEqual((await call(args)).structuredContent, moved.structuredContent);
  assert.equal(promptCount, 1);

  const created = await call({ request_id: randomUUID(), destination: 'waitingfor.txt', description: 'Receive the quote', fields: { who: 'Supplier' } });
  assert.equal(created.isError, false, JSON.stringify(created.content));
  assert.deepEqual((await read('waitingfor'))[0].waitingFor, ['Supplier']);
});

test('reports malformed imported parent and area values without changing list text', { timeout: 10_000 }, async (t) => {
  const { version } = JSON.parse(await readFile(new URL('../node_modules/@plaindo/gtdtxt-core/package.json', import.meta.url), 'utf8'));
  const folder = await createFixture(t);
  const lists = {
    todo: 'Legacy action id:abc\nUnlinked child parent:abc\n',
    projects: 'Move +move area:oldarea\n',
    horizons: 'Home id:oldarea parent:oldvision h:2\nOld vision id:oldvision h:5\n',
  };
  await Promise.all(Object.entries(lists).map(([list, text]) => writeFile(join(folder, `${list}.txt`), text)));
  const client = await connectToCollection(t, folder);
  const read = async (list) => (await client.callTool({ name: 'list_tasks', arguments: { list } })).structuredContent.records;
  const [parent, child] = await read('todo');
  const [project] = await read('projects');
  const [horizon] = await read('horizons');
  assert.equal(child.parentId, 'abc');
  assert.ok(project.metadata.some(({ key, value }) => key === 'area' && value === 'oldarea'));
  if (version === '0.1.0') assert.equal(parent.available, false);
  else {
    assert.equal(parent.available, true);
    assert.equal(child.warning, 'Invalid parent ID: abc');
    assert.equal(project.warning, 'Invalid area ID: oldarea');
    assert.equal(horizon.warning, 'Invalid parent ID: oldvision');
  }
  for (const [list, text] of Object.entries(lists)) assert.equal(await readFile(join(folder, `${list}.txt`), 'utf8'), text);
});

test('relationship edits preview assigned IDs, preserve metadata, and keep the record in place', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const todo = join(folder, 'todo.txt');
  const projects = join(folder, 'projects.txt');
  const done = join(folder, 'done.txt');
  const child = 'Choose paint +renovate @home id:t22 custom:keep';
  const originalTodo = `Prepare room\r\n${child}\r\nCall painter id:t25\r\n`;
  const originalProjects = 'Approve budget +budget\r\n';
  const originalDone = 'x 2026-12-10 2026-12-09 Get quotes id:t30\r\n';
  await Promise.all([writeFile(todo, originalTodo), writeFile(projects, originalProjects), writeFile(done, originalDone)]);
  let prompts = 0;
  const client = await connectToCollection(t, folder, async ({ params }) => {
    if (++prompts <= 2) {
      assert.equal(await readFile(todo, 'utf8'), originalTodo);
      assert.equal(await readFile(projects, 'utf8'), originalProjects);
      assert.match(params.message, /\+ Approve budget \+budget id:/u);
      assert.match(params.message, /\+ Prepare room id:/u);
    }
    return { action: 'accept', content: { confirm: prompts > 1 } };
  });
  const read = async (list) => (await client.callTool({ name: 'list_tasks', arguments: { list } })).structuredContent.records;
  const [parent, source] = await read('todo');
  const [project] = await read('projects');
  const call = (args) => client.callTool({ name: 'edit_record_relationships', arguments: args });
  const [archived] = await read('done');
  const links = { source: source.source, parent: parent.source, after: [project.source, archived.source] };
  assert.equal((await call({ ...links, request_id: randomUUID() })).structuredContent.status, 'declined');
  assert.equal(await readFile(todo, 'utf8'), originalTodo);
  assert.equal(await readFile(projects, 'utf8'), originalProjects);
  const args = { ...links, request_id: randomUUID() };
  const updated = await call(args);
  assert.equal(updated.isError, false, JSON.stringify(updated.content));
  assert.deepEqual(updated.structuredContent.changedFiles, ['projects.txt', 'todo.txt']);
  const [savedParent, savedChild] = await read('todo');
  const [savedProject] = await read('projects');
  assert.equal(await readFile(todo, 'utf8'),
    `Prepare room id:${savedParent.id}\r\n${child} parent:${savedParent.id} after:${savedProject.id},t30\r\nCall painter id:t25\r\n`);
  assert.deepEqual(updated.structuredContent.source, savedChild.source);
  assert.deepEqual((await call(args)).structuredContent, updated.structuredContent);
  assert.equal(prompts, 2);

  const move = await client.callTool({ name: 'organize_record', arguments: {
    request_id: randomUUID(), source: savedParent.source, destination: 'somedaymaybe.txt',
  } });
  assert.equal(move.isError, true);
  assert.match(move.structuredContent.message, /open subtask relationships/u);
  assert.equal(prompts, 2);

  const replaced = await call({ request_id: randomUUID(), source: savedChild.source, parent: { id: 't25' } });
  assert.equal(replaced.structuredContent.record, `${child} parent:t25 after:${savedProject.id},t30`);
  const cleared = await call({ request_id: randomUUID(), source: replaced.structuredContent.source, parent: null, after: [] });
  assert.equal(cleared.structuredContent.record, child);
  const unchanged = await call({ request_id: randomUUID(), source: cleared.structuredContent.source, after: [] });
  assert.equal(unchanged.structuredContent.status, 'unchanged');
  assert.equal(prompts, 4);
  assert.equal(await readFile(done, 'utf8'), originalDone);
});

test('relationship edits reject missing, ambiguous, cyclic, and stale references without changing lists', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const todo = join(folder, 'todo.txt');
  const projects = join(folder, 'projects.txt');
  const original = 'First id:t10 after:t11\nSecond id:t11\nDuplicate id:t20\nOther duplicate id:t20\nParent id:t30\nChild id:t31 parent:t30\n';
  await writeFile(todo, original);
  await writeFile(projects, 'Project +work id:p40\n');
  let prompts = 0;
  const client = await connectToCollection(t, folder, async () => {
    prompts++;
    await writeFile(projects, 'External change +work id:p40\n');
    return { action: 'accept', content: { confirm: true } };
  });
  const listed = await client.callTool({ name: 'list_tasks', arguments: { list: 'todo' } });
  const [, source, duplicate, , parent] = listed.structuredContent.records;
  const call = (after, selected = source.source) => client.callTool({ name: 'edit_record_relationships', arguments: {
    request_id: randomUUID(), source: selected, after,
  } });
  assert.equal((await call([{ id: 'missing' }])).structuredContent.code, 'RELATIONSHIP_TARGET_MISSING');
  assert.equal((await call([{ id: 't20' }])).structuredContent.code, 'RELATIONSHIP_TARGET_AMBIGUOUS');
  assert.equal((await call([duplicate.source])).structuredContent.code, 'RELATIONSHIP_TARGET_AMBIGUOUS');
  for (const id of ['t10', 't11']) {
    const result = await call([{ id }]);
    assert.equal(result.structuredContent.code, 'INVALID_RELATIONSHIP');
    assert.equal(result.structuredContent.field, 'after');
  }
  const parentCycle = await client.callTool({ name: 'edit_record_relationships', arguments: {
    request_id: randomUUID(), source: parent.source, parent: { id: 't31' },
  } });
  assert.equal(parentCycle.structuredContent.code, 'INVALID_RELATIONSHIP');
  assert.equal(parentCycle.structuredContent.field, 'parent');
  assert.equal((await call([{ id: 'p40' }], { ...source.source, revision: '0'.repeat(64) })).structuredContent.code, 'RECORD_CONFLICT');
  assert.equal(prompts, 0);
  assert.equal((await call([{ id: 'p40' }])).structuredContent.code, 'RECORD_CONFLICT');
  assert.equal(prompts, 1);
  assert.equal(await readFile(todo, 'utf8'), original);
  assert.equal(await readFile(projects, 'utf8'), 'External change +work id:p40\n');
});

test('an unfinished move preserves the source and does not add another destination copy on retry', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const inbox = join(folder, 'inbox.txt');
  const todo = join(folder, 'todo.txt');
  const original = '2026-12-10 Request quote id:22\r\n';
  await writeFile(inbox, original);
  const stage = join(folder, `.gtdtxt-mcp-${createHash('sha256').update('inbox.txt').digest('hex')}.tmp`);
  await writeFile(stage, 'Staging file owned by a different write');
  const client = await connectToCollection(t, folder, () => ({ action: 'accept', content: { confirm: true } }));
  const listed = await client.callTool({ name: 'list_tasks', arguments: { list: 'inbox' } });
  const args = { request_id: randomUUID(), source: listed.structuredContent.records[0].source, destination: 'todo.txt' };
  const call = (parameters) => client.callTool({ name: 'organize_record', arguments: parameters });
  const result = await call(args);
  assert.equal(result.structuredContent.code, 'PARTIAL_ORGANIZATION');
  assert.deepEqual(result.structuredContent.saved, ['todo.txt']);
  assert.deepEqual((await call(args)).structuredContent, result.structuredContent);
  assert.equal((await call({ ...args, request_id: randomUUID() })).structuredContent.code, 'RECORD_ALREADY_PRESENT');
  assert.equal(await readFile(inbox, 'utf8'), original);
  assert.equal(await readFile(todo, 'utf8'), original.trim());
});

test('moving an Inbox capture fails before writing either list if the destination changes during approval', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const inbox = join(folder, 'inbox.txt');
  const todo = join(folder, 'todo.txt');
  const original = '2026-12-10 Request quote\n';
  await writeFile(inbox, original);
  const external = 'A task added by another editor\n';
  const client = await connectToCollection(t, folder, async () => {
    await writeFile(todo, external);
    return { action: 'accept', content: { confirm: true } };
  });
  const listed = await client.callTool({ name: 'list_tasks', arguments: { list: 'inbox' } });
  const result = await client.callTool({ name: 'organize_record', arguments: {
    request_id: randomUUID(), source: listed.structuredContent.records[0].source, destination: 'todo.txt',
  } });
  assert.equal(result.structuredContent.code, 'RECORD_CONFLICT');
  assert.equal(await readFile(inbox, 'utf8'), original);
  assert.equal(await readFile(todo, 'utf8'), external);
});

test('deletion removes just the selected record and applicable relationships after approval', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const projects = join(folder, 'projects.txt');
  const todo = join(folder, 'todo.txt');
  const { version } = JSON.parse(await readFile(new URL('../node_modules/@plaindo/gtdtxt-core/package.json', import.meta.url), 'utf8'));
  const legacy = version === '0.1.0';
  const remainingProject = '2026-12-10 Keep the garden +garden id:p31\r\n';
  const originalProject = '2026-12-10 Update kitchen +kitchen id:p30\r\n' + remainingProject;
  const originalLine = '2026-12-10 Choose tiles +kitchen +garden after:p30,p31 custom:keep';
  const expectedLine = legacy ? '2026-12-10 Choose tiles +garden after:p31 custom:keep'
    : '2026-12-10 Choose tiles +kitchen +garden after:p31 custom:keep';
  const originalTasks = `${originalLine}\r\n2026-12-10 Choose paint +garden after:p31\r\n`;
  await writeFile(projects, originalProject);
  await writeFile(todo, originalTasks);
  let approved = false;
  let prompts = 0;
  const client = await connectToCollection(t, folder, async ({ params }) => {
    prompts++;
    assert.equal(await readFile(projects, 'utf8'), originalProject);
    assert.equal(await readFile(todo, 'utf8'), originalTasks);
    assert.ok(params.message.includes(`1 prerequisite, 0 child, ${legacy ? 1 : 0} project membership`));
    assert.ok(params.message.includes(`+ ${expectedLine}`));
    assert.doesNotMatch(params.message, /Choose paint/u);
    return approved ? { action: 'accept', content: { confirm: true } } : { action: 'decline' };
  });
  const listed = await client.callTool({ name: 'list_tasks', arguments: { list: 'projects' } });
  const source = listed.structuredContent.records[0].source;
  const call = (request_id) => client.callTool({ name: 'delete_record', arguments: { source, request_id } });
  assert.equal((await call(randomUUID())).structuredContent.status, 'declined');
  assert.equal(await readFile(todo, 'utf8'), originalTasks);

  approved = true;
  const requestId = randomUUID();
  const result = await call(requestId);
  assert.equal(result.isError, false, JSON.stringify(result.content));
  assert.deepEqual(result.structuredContent.changedFiles, ['todo.txt', 'projects.txt']);
  assert.equal(await readFile(projects, 'utf8'), remainingProject);
  assert.equal(await readFile(todo, 'utf8'), originalTasks.replace(originalLine, expectedLine));
  assert.deepEqual((await call(requestId)).structuredContent, result.structuredContent);
  assert.equal(prompts, 2);
});

test('area deletion explains retained references and replays the approved impact', async (t) => {
  const folder = await createFixture(t);
  const area = 'Finance id:h2 h:2';
  const project = 'Budget id:p1 +budget area:h2';
  await writeFile(join(folder, 'horizons.txt'), area);
  await writeFile(join(folder, 'projects.txt'), project);
  const forms = [];
  const client = await connectToCollection(t, folder, async ({ params }) => {
    forms.push(params.message);
    return { action: 'accept', content: { confirm: true } };
  });
  const list = await client.callTool({ name: 'list_tasks', arguments: { list: 'horizons' } });
  const args = { source: list.structuredContent.records[0].source, request_id: randomUUID() };
  const remove = () => client.callTool({ name: 'delete_record', arguments: args });
  const result = await remove();
  assert.equal(result.structuredContent.status, 'deleted');
  const collection = { ...emptyCollection(), 'horizons.txt': area, 'projects.txt': project };
  const expected = deletionImpact(collection, readRecords(collection).find(record => record.file === 'horizons.txt'));
  assert.deepEqual(result.structuredContent.impact, expected);
  if (expected.areaLinks) {
    assert.match(forms[0], /Active area links: 1.*inactive/u);
  }
  assert.deepEqual((await remove()).structuredContent, result.structuredContent);
  assert.equal(forms.length, 1);
  assert.equal(await readFile(join(folder, 'projects.txt'), 'utf8'), project);
  assert.equal((await client.callTool({ name: 'undo_last_change', arguments: {} })).structuredContent.status, 'undone');
  assert.equal(await readFile(join(folder, 'horizons.txt'), 'utf8'), area);
});

test('deletion refuses to use a preview if a related list changes during approval', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const todo = join(folder, 'todo.txt');
  const archive = join(folder, 'done.txt');
  const closed = 'x 2026-12-10 Archived task id:30\n';
  await writeFile(archive, closed);
  await writeFile(todo, 'Dependent after:30\n');
  const external = 'Externally edited dependent after:30\n';
  const client = await connectToCollection(t, folder, async () => {
    await writeFile(todo, external);
    return { action: 'accept', content: { confirm: true } };
  });
  const listed = await client.callTool({ name: 'list_tasks', arguments: { list: 'done' } });
  const result = await client.callTool({ name: 'delete_record', arguments: {
    source: listed.structuredContent.records[0].source, request_id: randomUUID(),
  } });
  assert.equal(result.structuredContent.code, 'RECORD_CONFLICT');
  assert.equal(await readFile(todo, 'utf8'), external);
  assert.equal(await readFile(archive, 'utf8'), closed);
});

test('asks for repeat and project choices before previewing completion', { timeout: 15_000 }, async (t) => {
  const { version } = JSON.parse(await readFile(new URL('../node_modules/@plaindo/gtdtxt-core/package.json', import.meta.url), 'utf8'));
  const folder = await createFixture(t);
  const todo = join(folder, 'todo.txt');
  const done = join(folder, 'done.txt');
  const original = 'Parent id:t1\nWater herbs +home +garden id:t2 parent:t1 rec:2d rec:1w\nSkip this id:t3 rec:3d rec:1w\n';
  await writeFile(todo, original);
  await writeFile(done, '');
  let prompts = 0;
  const client = await connectToCollection(t, folder, async ({ params }) => {
    prompts++;
    if (prompts <= 2) assert.match(params.message, /Water herbs parent:t1 rec:2d t:2026-12-12/u);
    if (prompts === 3) assert.match(params.message, /No next occurrence will be created/u);
    return prompts === 1 ? { action: 'decline' } : { action: 'accept', content: { confirm: true } };
  });
  const tool = (await client.listTools()).tools.find(({ name }) => name === 'apply_record_lifecycle');
  assert.match(tool?.description ?? '', /choose_recurrence.*ask the user.*approval preview/u);
  const read = async () => (await client.callTool({ name: 'list_tasks', arguments: { list: 'todo' } })).structuredContent.records;
  const [, herbs] = await read();
  const complete = (source, recurrence, request_id = randomUUID()) => client.callTool({ name: 'apply_record_lifecycle', arguments: {
    request_id, action: { kind: 'complete', source, date: '2026-12-10', recurrence },
  } });
  if (version === '0.1.0') {
    const unavailable = await complete(herbs.source, { rule: null });
    assert.equal(unavailable.structuredContent.code, 'RECURRENCE_CHOICE_UNAVAILABLE');
    assert.equal(await readFile(todo, 'utf8'), original);
    assert.equal(prompts, 0);
    return;
  }
  const requestId = randomUUID();
  const first = await complete(herbs.source, undefined, requestId);
  assert.deepEqual(first.structuredContent, { status: 'choose_recurrence', choices: {
    rules: [{ value: '2d' }, { value: '1w' }], chooseRule: true, projects: ['home', 'garden'],
  } });
  assert.deepEqual((await complete(herbs.source, { rule: '2d' }, requestId)).structuredContent, first.structuredContent);
  assert.equal(await readFile(todo, 'utf8'), original);
  assert.equal(await readFile(done, 'utf8'), '');
  assert.equal(prompts, 0);
  const recurrence = { rule: '2d', project: null };
  const declined = await complete(herbs.source, recurrence, requestId);
  assert.equal(declined.structuredContent.status, 'declined');
  assert.equal(await readFile(todo, 'utf8'), original);
  assert.equal(await readFile(done, 'utf8'), '');
  const approvedId = randomUUID();
  const applied = await complete(herbs.source, recurrence, approvedId);
  assert.equal(applied.isError, false, JSON.stringify(applied.content));
  assert.deepEqual(applied.structuredContent.nextOccurrence, ['2026-12-10 Water herbs parent:t1 rec:2d t:2026-12-12']);
  assert.match(await readFile(done, 'utf8'), /id:t2 parent:t1 rec:2d rec:1w/u);
  assert.deepEqual((await complete(herbs.source, recurrence, approvedId)).structuredContent, applied.structuredContent);
  const skip = (await read()).find(({ id }) => id === 't3');
  const skipped = await complete(skip.source, { rule: null });
  assert.equal(skipped.isError, false, JSON.stringify(skipped.content));
  assert.equal(skipped.structuredContent.nextOccurrence, undefined);
  assert.match(await readFile(done, 'utf8'), /id:t3 rec:3d rec:1w/u);
  assert.equal(prompts, 3);
});

test('completes, cancels and archives using PlainDo rules and creates a single recurring successor', { timeout: 10_000 }, async (t) => {
  const { version } = JSON.parse(await readFile(new URL('../node_modules/@plaindo/gtdtxt-core/package.json', import.meta.url), 'utf8'));
  const folder = await createFixture(t);
  const todo = join(folder, 'todo.txt');
  const archive = join(folder, 'done.txt');
  const waiting = join(folder, 'waitingfor.txt');
  const initial = [
    '(A) 2026-12-10 Pay rent due:2027-01-31 rec:+1m id:t12 file:checklists/review.txt',
    '2026-12-10 Call supplier after:t12',
    '2026-12-10 Check paperwork after:t20',
    '2026-12-10 Submit paperwork id:t20',
  ].join('\r\n') + '\r\n';
  await writeFile(todo, initial);
  await writeFile(waiting, 'x 2026-12-12 2026-12-10 Receive quote who:Supplier\n');
  const previews = [];
  const client = await connectToCollection(t, folder, ({ params }) => {
    previews.push(params.message);
    return { action: 'accept', content: { confirm: true } };
  });
  const list = async (name) => (await client.callTool({ name: 'list_tasks', arguments: { list: name } })).structuredContent.records;
  const source = async (name, description) => (await list(name)).find((item) => item.description === description).source;
  const call = (action, request_id = randomUUID()) => client.callTool({ name: 'apply_record_lifecycle', arguments: { action, request_id } });

  const blocked = await call({ kind: 'complete', source: await source('todo', 'Check paperwork'), date: '2027-01-31' });
  assert.equal(blocked.structuredContent.code, 'LIFECYCLE_REJECTED');
  assert.equal(previews.length, 0);
  assert.equal(await readFile(todo, 'utf8'), initial);

  const args = { kind: 'complete', source: await source('todo', 'Pay rent'), date: '2027-01-31' };
  const key = randomUUID();
  const closed = await call(args, key);
  assert.equal(closed.isError, false, JSON.stringify(closed.content));
  assert.deepEqual(closed.structuredContent.changedFiles, ['done.txt', 'todo.txt']);
  assert.match(previews[0], version === '0.1.0' ? /x 2027-01-31 2026-12-10 Pay rent.*pri:A/u
    : /x \(A\) 2027-01-31 2026-12-10 Pay rent/u);
  assert.match(previews[0], /due:2027-02-28/u);
  const successor = (await list('todo')).find(({ description }) => description === 'Pay rent');
  assert.equal(successor.dueDate, '2027-02-28');
  assert.equal(successor.id, undefined);
  assert.equal(successor.fileLinks[0].path, 'checklists/review.txt');
  assert.deepEqual((await call(args, key)).structuredContent, closed.structuredContent);
  assert.equal(previews.length, 1);

  const cancelled = await call({ kind: 'cancel', source: await source('todo', 'Check paperwork'), date: '2027-01-31' });
  assert.equal(cancelled.isError, false);
  assert.ok((await list('done')).some(({ description, status }) => description === 'Check paperwork' && status === 'cancelled'));
  const archived = await call({ kind: 'archive', source: await source('waitingfor', 'Receive quote') });
  assert.equal(archived.isError, false);
  assert.match(await readFile(archive, 'utf8'), /Receive quote who:Supplier from:waitingfor/u);
  assert.equal(await readFile(waiting, 'utf8'), '');
});

test('restores a closed record to its original list and previews its dependents', { timeout: 10_000 }, async (t) => {
  const { version } = JSON.parse(await readFile(new URL('../node_modules/@plaindo/gtdtxt-core/package.json', import.meta.url), 'utf8'));
  const folder = await createFixture(t);
  const archive = join(folder, 'done.txt');
  const waiting = join(folder, 'waitingfor.txt');
  const todo = join(folder, 'todo.txt');
  const archivedBody = '2026-12-10 2026-12-01 Receive quote id:w22 who:Supplier custom:keep';
  const closed = version === '0.1.0' ? `x ${archivedBody} pri:B from:waitingfor` : `x (B) ${archivedBody} from:waitingfor`;
  const untouched = 'x Unrelated archive entry\r\n';
  const dependent = 'Pay for order after:w22\r\n';
  await Promise.all([writeFile(archive, `${closed}\r\n${untouched}`), writeFile(waiting, 'Another item\r\n'), writeFile(todo, dependent)]);
  let previews = 0;
  const client = await connectToCollection(t, folder, async ({ params }) => {
    previews++;
    assert.match(params.message, /Restore this record to waitingfor\.txt/u);
    assert.match(params.message, /Related records:\n- todo\.txt: Pay for order/u);
    assert.match(params.message, /\+ \(B\) 2026-12-01 Receive quote id:w22 who:Supplier custom:keep/u);
    assert.equal(await readFile(archive, 'utf8'), `${closed}\r\n${untouched}`);
    return { action: 'accept', content: { confirm: previews > 1 } };
  });
  const listed = await client.callTool({ name: 'list_tasks', arguments: { list: 'done' } });
  const { source } = listed.structuredContent.records[0];
  const args = { request_id: randomUUID(), action: { kind: 'restore', source } };
  const call = (parameters) => client.callTool({ name: 'apply_record_lifecycle', arguments: parameters });
  assert.equal((await call(args)).structuredContent.status, 'declined');
  const confirmed = { ...args, request_id: randomUUID() };
  const restored = await call(confirmed);
  assert.equal(restored.structuredContent.status, 'applied', JSON.stringify(restored.content));
  assert.deepEqual(restored.structuredContent.changedFiles, ['waitingfor.txt', 'done.txt']);
  assert.equal(await readFile(archive, 'utf8'), untouched);
  assert.equal(await readFile(waiting, 'utf8'), 'Another item\r\n(B) 2026-12-01 Receive quote id:w22 who:Supplier custom:keep\r\n');
  assert.equal(await readFile(todo, 'utf8'), dependent);
  assert.deepEqual((await call(confirmed)).structuredContent, restored.structuredContent);
  assert.equal((await call({ ...args, request_id: randomUUID() })).structuredContent.code, 'RECORD_CONFLICT');
});

test('restores a recurring action from saved proof and refuses recovery after another list changes', { timeout: 15_000 }, async (t) => {
  const { version } = JSON.parse(await readFile(new URL('../node_modules/@plaindo/gtdtxt-core/package.json', import.meta.url), 'utf8'));
  const legacy = version === '0.1.0';
  const folder = await createFixture(t);
  const todo = join(folder, 'todo.txt');
  const archive = join(folder, 'done.txt');
  const root = '2026-12-01 File receipts rec:1m id:t22';
  const child = '2026-12-01 Collect slips parent:t22';
  await writeFile(todo, `${root}\n${child}\nOther work\n`);
  const completing = await connectToCollection(t, folder, () => ({ action: 'accept', content: { confirm: true } }));
  const read = async (client, list) => (await client.callTool({ name: 'list_tasks', arguments: { list } })).structuredContent.records;
  const [active] = await read(completing, 'todo');
  const call = (client, action, request_id = randomUUID()) => client.callTool({ name: 'apply_record_lifecycle', arguments: { request_id, action } });
  const completed = await call(completing, { kind: 'complete', source: active.source, descendants: 'complete', date: '2026-12-10' });
  assert.equal(completed.structuredContent.status, 'applied', JSON.stringify(completed.content));
  const unchangedTodo = await readFile(todo, 'utf8');
  const archived = await readFile(archive, 'utf8');
  let prompts = 0;
  const restoring = await connectToCollection(t, folder, ({ params }) => {
    prompts++;
    assert.match(params.message, legacy ? /Remove the verified next occurrence \(2 record\(s\)\)/u
      : /Remove the verified next occurrence \(1 record\(s\)\)/u);
    assert.match(params.message, legacy ? /- .*Collect slips/u : /- .*File receipts/u);
    return { action: 'accept', content: { confirm: true } };
  }, await exitAtListReplacement(folder, 'todo.txt', 'before'));
  const [closed] = await read(restoring, 'done');
  const successor = (await read(restoring, 'todo')).find(({ description }) => description === 'File receipts');
  if (legacy) assert.ok(successor.id);
  else assert.equal(successor.id, undefined);
  const action = { kind: 'restore', source: closed.source };
  const externallyEdited = unchangedTodo.replace('File receipts', 'File and sort receipts');
  await writeFile(todo, externallyEdited);
  assert.equal((await call(restoring, action)).structuredContent.code, 'RECURRENCE_PROOF_REQUIRED');
  assert.equal(await readFile(todo, 'utf8'), externallyEdited);
  assert.equal(await readFile(archive, 'utf8'), archived);
  assert.equal(prompts, 0);
  await writeFile(todo, unchangedTodo);
  const restoreKey = randomUUID();
  await assert.rejects(call(restoring, action, restoreKey));
  const waiting = join(folder, 'waitingfor.txt');
  const newDependent = legacy ? `Waiting for copies who:Supplier after:${successor.id}\n` : 'Waiting for copies who:Supplier\n';
  await writeFile(waiting, newDependent);
  const reconnect = await connectToCollection(t, folder);
  assert.equal((await call(reconnect, action, restoreKey)).structuredContent.code, 'RECORD_CONFLICT');
  assert.equal(await readFile(waiting, 'utf8'), newDependent);
  assert.equal(await readFile(todo, 'utf8'), unchangedTodo);
  assert.equal(await readFile(archive, 'utf8'), archived);
  await writeFile(waiting, '');
  const restored = await call(reconnect, action, restoreKey);
  assert.equal(restored.structuredContent.status, 'applied', JSON.stringify(restored.content));
  assert.equal(restored.structuredContent.removedSuccessorCount, legacy ? 2 : 1);
  assert.equal(await readFile(todo, 'utf8'), `Other work\n${root}\n`);
  assert.match(await readFile(archive, 'utf8'), /Collect slips parent:t22/u);
  assert.equal(prompts, 1);
});

test('offers a separate non-repeating copy when an imported recurring archive has no saved proof', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const todo = join(folder, 'todo.txt');
  const archive = join(folder, 'done.txt');
  const next = '2026-12-10 Call supplier rec:1w\n';
  const closed = 'x 2026-12-10 2026-12-01 Call supplier @phone rec:1w id:22 custom:keep\n';
  await Promise.all([writeFile(todo, next), writeFile(archive, closed)]);
  let prompts = 0;
  const client = await connectToCollection(t, folder, ({ params }) => {
    prompts++;
    assert.match(params.message, /Create a separate copy in todo\.txt and keep the archive/u);
    return { action: 'accept', content: { confirm: true } };
  });
  const listed = await client.callTool({ name: 'list_tasks', arguments: { list: 'done' } });
  const action = { kind: 'restore', source: listed.structuredContent.records[0].source };
  const call = (args) => client.callTool({ name: 'apply_record_lifecycle', arguments: args });
  assert.equal((await call({ request_id: randomUUID(), action })).structuredContent.code, 'RECURRENCE_PROOF_REQUIRED');
  assert.equal(prompts, 0);
  const args = { request_id: randomUUID(), action: { ...action, as_copy: true } };
  const copied = await call(args);
  assert.equal(copied.structuredContent.asCopy, true, JSON.stringify(copied.content));
  assert.deepEqual(copied.structuredContent.changedFiles, ['todo.txt']);
  assert.match(copied.structuredContent.record, /^\d{4}-\d{2}-\d{2} Call supplier @phone custom:keep$/u);
  assert.equal(await readFile(todo, 'utf8'), `${next}${copied.structuredContent.record}\n`);
  assert.equal(await readFile(archive, 'utf8'), closed);
  assert.deepEqual((await call(args)).structuredContent, copied.structuredContent);
});

test('activates only valid due ticklers after approval, preserving their IDs and leaving Archive alone', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const inbox = join(folder, 'inbox.txt');
  const ticklers = join(folder, 'ticklers.txt');
  const archive = join(folder, 'done.txt');
  const remaining = '2026-12-10 Future t:2999-01-01\r\nInvalid date t:2026-02-30\r\nDuplicate dates t:2000-01-02 t:2000-01-03\r\n';
  const initial = `2000-01-01 Revisit quote id:22 t:2000-01-02 custom:keep\r\n${remaining}`;
  await writeFile(ticklers, initial);
  await writeFile(archive, 'x Archived item\n');
  let approved = false;
  const client = await connectToCollection(t, folder, async ({ params }) => {
    assert.match(params.message, /Move 1 due tickler/u);
    assert.equal(await readFile(ticklers, 'utf8'), initial);
    await assert.rejects(readFile(inbox), { code: 'ENOENT' });
    return approved ? { action: 'accept', content: { confirm: true } } : { action: 'decline' };
  });
  const call = () => client.callTool({ name: 'apply_record_lifecycle', arguments: {
    request_id: randomUUID(), action: { kind: 'activate_ticklers' },
  } });
  assert.equal((await call()).structuredContent.status, 'declined');
  approved = true;
  const result = await call();
  assert.equal(result.isError, false);
  assert.deepEqual(result.structuredContent.changedFiles, ['inbox.txt', 'ticklers.txt']);
  assert.equal(await readFile(inbox, 'utf8'), '2000-01-01 Revisit quote id:22 custom:keep');
  assert.equal(await readFile(ticklers, 'utf8'), remaining);
  assert.equal(await readFile(archive, 'utf8'), 'x Archived item\n');
  assert.equal((await call()).structuredContent.status, 'unchanged');
});

test('a partial lifecycle write keeps the source and rejects another archive copy', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const todo = join(folder, 'todo.txt');
  const archive = join(folder, 'done.txt');
  const original = '2026-12-10 Pay rent id:12\n';
  await writeFile(todo, original);
  const stage = join(folder, `.gtdtxt-mcp-${createHash('sha256').update('todo.txt').digest('hex')}.tmp`);
  await writeFile(stage, 'Staging file owned by a different write');
  const client = await connectToCollection(t, folder, () => ({ action: 'accept', content: { confirm: true } }));
  const listed = await client.callTool({ name: 'list_tasks', arguments: { list: 'todo' } });
  const action = { kind: 'complete', source: listed.structuredContent.records[0].source, date: '2026-12-14' };
  const call = (request_id) => client.callTool({ name: 'apply_record_lifecycle', arguments: { request_id, action } });
  const key = randomUUID();
  const result = await call(key);
  assert.equal(result.structuredContent.code, 'PARTIAL_LIFECYCLE');
  assert.deepEqual(result.structuredContent.saved, ['done.txt']);
  assert.deepEqual(result.structuredContent.pending, ['todo.txt']);
  assert.deepEqual((await call(key)).structuredContent, result.structuredContent);
  assert.equal((await call(randomUUID())).structuredContent.code, 'RECORD_ALREADY_PRESENT');
  assert.equal(await readFile(todo, 'utf8'), original);
  assert.equal(await readFile(archive, 'utf8'), 'x 2026-12-14 2026-12-10 Pay rent id:12');
});

test('list_tasks distinguishes a missing list, an unreadable list, and an unavailable folder', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  await mkdir(join(folder, 'projects.txt'));
  const client = await connectToCollection(t, folder);

  const empty = await client.callTool({ name: 'list_tasks', arguments: { list: 'somedaymaybe' } });
  assert.equal(empty.isError, false);
  assert.deepEqual(empty.structuredContent, { list: 'somedaymaybe', file: 'somedaymaybe.txt', records: [] });

  const unreadable = await client.callTool({ name: 'list_tasks', arguments: { list: 'projects' } });
  assert.equal(unreadable.isError, true);
  assert.match(unreadable.content[0].text, /Could not read the GTD.txt list projects\.txt/);

  for (const list of ['unknown', '../todo', 'todo.txt']) {
    const invalid = await client.callTool({ name: 'list_tasks', arguments: { list } });
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /input validation error/i);
  }

  const unconfigured = await connectToCollection(t, join(folder, 'missing'));
  const unavailable = await unconfigured.callTool({ name: 'list_tasks', arguments: { list: 'todo' } });
  assert.equal(unavailable.isError, true);
  assert.match(unavailable.content[0].text, /Could not open the configured GTD.txt folder/);
});

test('search shares Greek matching and combines exact tags across selected lists', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const todoPath = join(folder, 'todo.txt');
  const todo = [
    'Μίλα με τον Αλέξη +Ταξίδι @Κλήσεις due:2026-12-24',
    'Μίλα με την Άννα +Ταξιδιώτες @κλήσεις',
    'Στείλε σημειώσεις +Ταξίδι @Email who:Αλέξης',
  ].join('\r\n');
  await writeFile(todoPath, todo);
  await writeFile(join(folder, 'waitingfor.txt'), 'Περιμένω τον Αλέξη +Ταξίδι @Κλήσεις');
  await writeFile(join(folder, 'done.txt'), 'x 2026-12-13 Μίλα ξανά με τον Αλέξη +Ταξίδι @Κλήσεις');
  const client = await connectToCollection(t, folder);
  const search = (args) => client.callTool({ name: 'search', arguments: args });

  const byText = await search({ query: 'ΑΛΕΞΗ' });
  assert.equal(byText.isError, false);
  assert.deepEqual(byText.structuredContent.records.map(({ file, description }) => [file, description]), [
    ['todo.txt', 'Μίλα με τον Αλέξη'],
    ['todo.txt', 'Στείλε σημειώσεις'],
    ['waitingfor.txt', 'Περιμένω τον Αλέξη'],
  ]);
  assert.equal(byText.structuredContent.files.includes('done.txt'), false);

  const combined = await search({ query: 'ΑΛΕΞΗ ΜΙΛΑ', project: '+ΤΑΞΙΔΙ', context: '@ΚΛΗΣΕΙΣ' });
  assert.deepEqual(combined.structuredContent.records.map(({ description }) => description), ['Μίλα με τον Αλέξη']);
  assert.equal(combined.structuredContent.records[0].dueDate, '2026-12-24');

  const byProject = await search({ project: 'ΤΑΞΙΔΙ', lists: ['todo', 'somedaymaybe', 'todo'] });
  assert.deepEqual(byProject.structuredContent.files, ['todo.txt', 'somedaymaybe.txt']);
  assert.deepEqual(byProject.structuredContent.records.map(({ description }) => description), [
    'Μίλα με τον Αλέξη', 'Στείλε σημειώσεις',
  ]);

  const byContext = await search({ context: 'κλησεισ', lists: ['done', 'waitingfor'] });
  assert.deepEqual(byContext.structuredContent.records.map(({ file, status }) => [file, status]), [
    ['waitingfor.txt', 'open'], ['done.txt', 'completed'],
  ]);
  assert.equal(await readFile(todoPath, 'utf8'), todo);
  await writeFile(todoPath, 'Άλλη κλήση @Κλήσεις');
  const updated = await search({ context: 'ΚΛΗΣΕΙΣ', lists: ['todo'] });
  assert.deepEqual(updated.structuredContent.records.map(({ description }) => description), ['Άλλη κλήση']);
});

test('search validates scope and reports unreadable selected files', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  await mkdir(join(folder, 'done.txt'));
  await mkdir(join(folder, 'projects.txt'));
  const client = await connectToCollection(t, folder);
  const search = (args) => client.callTool({ name: 'search', arguments: args });

  const unreadable = await search({ query: 'example' });
  assert.equal(unreadable.isError, true);
  assert.match(unreadable.content[0].text, /Could not read the GTD.txt list projects\.txt/);

  const selectedArchive = await search({ query: 'example', lists: ['done'] });
  assert.equal(selectedArchive.isError, true);
  assert.match(selectedArchive.content[0].text, /Could not read the GTD.txt list done\.txt/);

  const selectedMissing = await search({ query: 'example', lists: ['todo'] });
  assert.equal(selectedMissing.isError, false);
  assert.deepEqual(selectedMissing.structuredContent.records, []);

  for (const args of [{ lists: ['todo'] }, { query: ' ' }, { query: 'text', lists: [] }, { query: 'text', lists: ['../done'] }]) {
    const invalid = await search(args);
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /input validation error/i);
  }
});

test('list_next_actions applies availability before filtering and reports the effective date', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const text = [
    'Ready now +trip @home @lowenergy est:15m after:t3',
    'Ready for review +work @computer @mediumenergy est:1h',
    'Still blocked +trip @home @lowenergy est:5m after:t4',
    'Available with a warning +trip @home @lowenergy est:5m after:t11',
    'No estimate +trip @home @lowenergy',
    'Starts tomorrow +trip @home @lowenergy est:10m t:2026-12-15',
    'x 2026-12-14 2026-12-10 Closed action +trip @home @lowenergy est:5m',
  ].join('\r\n');
  await writeFile(join(folder, 'todo.txt'), text);
  await writeFile(join(folder, 'done.txt'), 'x 2026-12-14 Complete prerequisite id:t3\nx 2026-12-14 Cancelled prerequisite id:t4 status:cancelled');
  const client = await connectToCollection(t, folder);
  const call = (args) => client.callTool({ name: 'list_next_actions', arguments: args });

  const today = await call({ today: '2026-12-14' });
  assert.equal(today.isError, false);
  assert.equal(today.structuredContent.today, '2026-12-14');
  assert.equal(today.structuredContent.timezone, 'Europe/Athens');
  assert.deepEqual(today.structuredContent.records.map(({ description }) => description), [
    'Ready now', 'Ready for review', 'Available with a warning', 'No estimate',
  ]);
  assert.match(today.structuredContent.records[2].warning, /Prerequisite no longer exists/u);

  const filtered = await call({ today: '2026-12-14', context: '@home', project: '+trip', max_minutes: 15, energy: 'lowenergy' });
  assert.deepEqual(filtered.structuredContent.records.map(({ description }) => description), ['Ready now', 'Available with a warning']);

  const tomorrow = await call({ today: '2026-12-15', context: 'home', project: 'trip', max_minutes: 15, energy: 'lowenergy' });
  assert.equal(tomorrow.structuredContent.today, '2026-12-15');
  assert.deepEqual(tomorrow.structuredContent.records.map(({ description }) => description), [
    'Ready now', 'Available with a warning', 'Starts tomorrow',
  ]);

  const hours = await call({ today: '2026-12-14', max_minutes: 60, energy: 'mediumenergy' });
  assert.deepEqual(hours.structuredContent.records.map(({ description }) => description), ['Ready for review']);
  const defaultDate = await call({});
  assert.equal(defaultDate.isError, false);
  assert.equal(defaultDate.structuredContent.today, collectionDate(createCollectionDateFormatter('Europe/Athens')).today);
  assert.equal(await readFile(join(folder, 'todo.txt'), 'utf8'), text);
});

test('phone prefixes stay in descriptions and structured project fields require tags', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const todo = join(folder, 'todo.txt');
  const projects = join(folder, 'projects.txt');
  const phone = 'Call +30 210 1234567';
  const taskText = `${phone} +2027Plan\r\n`;
  const projectText = 'Plan the trip +trip\r\n';
  await Promise.all([writeFile(todo, taskText), writeFile(projects, projectText)]);
  const previews = [];
  const client = await connectToCollection(t, folder, ({ params }) => {
    previews.push(params.message);
    return { action: 'decline' };
  });
  const call = (name, args) => client.callTool({ name, arguments: args });
  const [task] = (await call('list_tasks', { list: 'todo' })).structuredContent.records;
  const [project] = (await call('list_tasks', { list: 'projects' })).structuredContent.records;
  assert.equal(task.description, phone);
  assert.deepEqual(task.projects, ['2027Plan']);

  const edit = (value) => call('edit_record', { source: task.source, fields: { projects: value } });
  const organize = (value) => call('organize_record', {
    request_id: randomUUID(), destination: 'todo.txt', description: phone, fields: { projects: value },
  });
  const rename = (to) => call('rename_tag', {
    request_id: randomUUID(), change: { kind: 'project', source: project.source, to },
  });
  for (const result of [await edit('trip +30'), await organize('30'), await rename('+30'),
    await call('search', { project: '30' }), await call('list_next_actions', { project: '+30' })]) {
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /input validation error/i);
  }
  assert.equal(previews.length, 0);

  for (const tool of ['search', 'list_next_actions']) {
    const result = await call(tool, { project: '+2027Plan' });
    assert.deepEqual(result.structuredContent.records.map(({ description }) => description), [phone]);
  }
  assert.equal((await edit('')).structuredContent.status, 'declined');
  assert.equal((await organize('+30Call')).structuredContent.status, 'declined');
  assert.equal((await rename('2027Plan')).structuredContent.status, 'declined');
  assert.match(previews[0], /Call \+30 210 1234567/u);
  assert.match(previews[1], /Call \+30 210 1234567 \+30Call/u);
  assert.match(previews[2], /Plan the trip \+2027Plan/u);
  assert.equal(await readFile(todo, 'utf8'), taskText);
  assert.equal(await readFile(projects, 'utf8'), projectText);
});

test('list_next_actions suggests known contexts and refuses incomplete dependency data', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  await writeFile(join(folder, 'contexts.txt'), '@errands\n@lowenergy\nNotes');
  await writeFile(join(folder, 'todo.txt'), 'Handle papers @home @lowenergy after:8');
  await writeFile(join(folder, 'waitingfor.txt'), 'Wait for a call @phone');
  const client = await connectToCollection(t, folder);
  const call = (args) => client.callTool({ name: 'list_next_actions', arguments: args });

  const unknown = await call({ context: 'office' });
  assert.equal(unknown.isError, false);
  assert.deepEqual(unknown.structuredContent.records, []);
  assert.deepEqual(unknown.structuredContent.availableContexts, ['errands', 'home', 'phone']);

  const saved = await call({ context: 'errands' });
  assert.deepEqual(saved.structuredContent.records, []);
  assert.equal(saved.structuredContent.availableContexts, undefined);

  for (const args of [{ today: '2026-02-30' }, { max_minutes: 0 }, { energy: 'low' }]) {
    const invalid = await call(args);
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /input validation error/i);
  }

  await mkdir(join(folder, 'done.txt'));
  const unreadable = await call({ context: 'home' });
  assert.equal(unreadable.isError, true);
  assert.match(unreadable.content[0].text, /Could not read the GTD.txt list done\.txt/);
});

test('list_projects reports open action counts and distinguishes waiting from an available action', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const text = [
    'Prepare the release +release id:p1',
    'Renovate the kitchen +kitchen after:p1',
    'Set up the office +office',
    'Book the trip +trip',
    'An imported project without a tag',
    'x 2026-12-10 Deliver the order +order',
    'x 2026-12-10 Organize the meetup +meetup status:cancelled',
  ].join('\r\n');
  await writeFile(join(folder, 'projects.txt'), text);
  await writeFile(join(folder, 'todo.txt'), [
    'Write notes +release',
    'Watch for the signing window +release t:2099-12-31',
    'x 2026-12-10 Collect changes +release',
    'Pick a contractor +kitchen',
    'Follow up on an imported tag +orphan',
  ].join('\r\n'));
  await writeFile(join(folder, 'waitingfor.txt'), 'Receive plane tickets +trip');
  const client = await connectToCollection(t, folder);

  const result = await client.callTool({ name: 'list_projects', arguments: {} });
  assert.equal(result.isError, false);
  assert.equal(result.structuredContent.timezone, 'Europe/Athens');
  assert.match(result.structuredContent.today, /^\d{4}-\d{2}-\d{2}$/);
  const projects = result.structuredContent.projects;
  assert.deepEqual(projects.map(({ tag, openActionCount, hasNextAction }) => [tag, openActionCount, hasNextAction]), [
    ['release', 2, true], ['kitchen', 1, false], ['office', 0, false], ['trip', 0, false], [null, 0, false],
  ]);
  assert.match(projects[1].reason, /Blocked by.*Prepare the release/);
  assert.equal(projects[2].needsAttention, true);
  assert.equal(projects[3].waitingForCount, 1);
  assert.equal(projects[3].needsAttention, false);
  assert.equal(await readFile(join(folder, 'projects.txt'), 'utf8'), text);

  await writeFile(join(folder, 'projects.txt'), text.replace(' +kitchen after:p1', ' +kitchen'));
  const updated = await client.callTool({ name: 'list_projects', arguments: {} });
  assert.equal(updated.structuredContent.projects[1].hasNextAction, true);
  assert.equal(updated.structuredContent.projects[1].reason, undefined);
});

test('list and search report shared inherited blockers without making selected-list reads depend on unreadable lists', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  await writeFile(join(folder, 'todo.txt'), [
    'Send form id:t1', 'Prepare package id:t2 after:t1', 'Pack documents id:t3 parent:t2', 'Buy supplies after:t99',
  ].join('\n'));
  const client = await connectToCollection(t, folder);
  const list = () => client.callTool({ name: 'list_tasks', arguments: { list: 'todo' } });
  const read = (await list()).structuredContent;
  const blocked = read.records.find(({ description }) => description === 'Pack documents');
  assert.equal(blocked.available, false);
  assert.match(blocked.reason, /Send form/u);
  const missing = read.records.find(({ description }) => description === 'Buy supplies');
  assert.equal(missing.available, true);
  assert.deepEqual(missing.missingPrerequisites, ['t99']);
  const searched = await client.callTool({ name: 'search', arguments: { query: 'Pack documents', lists: ['todo'] } });
  assert.equal(searched.structuredContent.records[0].reason, blocked.reason);

  await mkdir(join(folder, 'projects.txt'));
  const limited = await list();
  assert.equal(limited.isError, false);
  assert.equal(limited.structuredContent.records.length, 4);
  assert.match(limited.structuredContent.availabilityError, /projects\.txt/u);
  assert.equal(limited.structuredContent.records[2].available, undefined);
});

test('list_projects treats an absent project list as empty and rejects unreadable relationship data', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const client = await connectToCollection(t, folder);

  const empty = await client.callTool({ name: 'list_projects', arguments: {} });
  assert.equal(empty.isError, false);
  assert.deepEqual(empty.structuredContent.projects, []);

  await mkdir(join(folder, 'done.txt'));
  const unreadable = await client.callTool({ name: 'list_projects', arguments: {} });
  assert.equal(unreadable.isError, true);
  assert.match(unreadable.content[0].text, /Could not read the GTD.txt list done\.txt/);
});

test('distinguishes an empty collection from a folder that cannot be opened', async (t) => {
  const folder = await createFixture(t);
  const empty = runCli('check', '--folder', folder);
  assert.equal(empty.status, 0);
  const report = JSON.parse(empty.stdout);
  assert.equal(report.folderError, null);
  assert.equal(report.missing.length, 9);
  assert.equal(report.timezone, new Intl.DateTimeFormat().resolvedOptions().timeZone);

  const unavailable = runCli('check', '--folder', join(folder, 'missing'));
  assert.equal(unavailable.status, 1);
  const failure = JSON.parse(unavailable.stdout);
  assert.equal(failure.folderError, 'ENOENT');
  assert.deepEqual(failure.missing, []);
});

test('reports invalid startup options on stderr', () => {
  const missingFolder = runCli('check');
  assert.equal(missingFolder.status, 1);
  assert.equal(missingFolder.stdout, '');
  assert.match(missingFolder.stderr, /Provide --folder/);

  const invalidZone = runCli('check', '--folder', '.', '--timezone', 'Not/A_Timezone');
  assert.equal(invalidZone.status, 1);
  assert.equal(invalidZone.stdout, '');
  assert.match(invalidZone.stderr, /--timezone must be an IANA time zone/);
});

test('uses the calendar date in the configured time zone', () => {
  const now = new Date('2026-12-13T23:30:00Z');
  assert.equal(collectionDate(createCollectionDateFormatter('UTC'), now).today, '2026-12-13');
  assert.equal(collectionDate(createCollectionDateFormatter('Europe/Athens'), now).today, '2026-12-14');
});

test('a malformed UTF-8 list cannot make an unreadable prerequisite appear missing', async (t) => {
  const folder = await createFixture(t);
  const archive = join(folder, 'done.txt');
  const source = '\uFEFFDependent after:café\r\n';
  await writeFile(join(folder, 'todo.txt'), source);
  await writeFile(archive, Buffer.from('x Cancelled prerequisite id:café status:cancelled\r\n', 'latin1'));
  const client = await connectToCollection(t, folder);

  const check = await client.callTool({ name: 'check_collection', arguments: {} });
  assert.equal(check.isError, true);
  assert.deepEqual(check.structuredContent.unreadable, [{ file: 'done.txt', reason: 'INVALID_UTF8' }]);
  const unavailable = await client.callTool({ name: 'list_next_actions', arguments: {} });
  assert.equal(unavailable.isError, true);
  assert.match(unavailable.content[0].text, /INVALID_UTF8/u);

  await writeFile(archive, 'x Cancelled prerequisite id:café status:cancelled\r\n');
  const readable = await client.callTool({ name: 'list_next_actions', arguments: {} });
  assert.equal(readable.isError, false);
  assert.deepEqual(readable.structuredContent.records, []);
  const tasks = await client.callTool({ name: 'list_tasks', arguments: { list: 'todo' } });
  assert.equal(tasks.structuredContent.records[0].source.revision, createHash('sha256').update(source).digest('hex'));
});

test('record file arguments accept either a literal path or a prefixed stored value', async () => {
  const { editorFields } = await import('../dist/record-write-input.js');
  const { draftRecordLine } = await import('@plaindo/gtdtxt-core');
  const literalPath = 'files/Plan%41 notes.txt';
  const storedPath = 'file:files/Plan%2541%20notes.txt';
  assert.equal(draftRecordLine('', 'Record', editorFields({ file: [literalPath] })), `Record ${storedPath}`);
  assert.equal(draftRecordLine('', 'Record', editorFields({ file: [storedPath] })), `Record ${storedPath}`);
  assert.throws(() => editorFields({ file: ['file:files/report%0A.txt'] }), /collection-relative file links/u);
});

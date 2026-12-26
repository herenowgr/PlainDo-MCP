import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { archiveClosedRecord, closeRecord, restoreRecord } from '../../PlainDo-app/src/application/recordLifecycle.ts';
import { appendLine } from '../../PlainDo-app/src/application/collectionEdits.ts';
import { draftRecordLine, saveRecord } from '../../PlainDo-app/src/application/recordEditor.ts';
import { checklistItems, setChecked } from '../../PlainDo-app/src/core/models/checklists.ts';
import { readRecords } from '../../PlainDo-app/src/core/models/collection.ts';
import { actionViews } from '../../PlainDo-app/src/core/rules/nextActions.ts';
import { connectToCollection, copyExamples, exitAtListReplacement } from './stdio-test-support.mjs';

const workflowDate = '2026-12-10';
const approve = () => ({ action: 'accept', content: { confirm: true } });
const call = (client, name, args = {}) => client.callTool({ name, arguments: args });
const write = (client, name, args) => call(client, name, { request_id: randomUUID(), ...args });

function success(result, status) {
  assert.equal(result.isError, false, JSON.stringify(result.content));
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  if (status) assert.equal(result.structuredContent.status, status);
  return result.structuredContent;
}

function selected(collection, file, description) {
  const row = readRecords(collection).find((row) => row.file === file && row.record.description === description);
  assert.ok(row, `PlainDo selection exists in ${file}: ${description}`);
  return row;
}

async function source(client, file, description) {
  const listed = success(await call(client, 'list_tasks', { list: file.slice(0, -4) }));
  const matching = listed.records.filter((row) => row.description === description);
  assert.equal(matching.length, 1, `MCP selection is unique in ${file}: ${description}`);
  return matching[0].source;
}

async function checkNext(client, expected, today = workflowDate) {
  const result = success(await call(client, 'list_next_actions', { today }));
  assert.deepEqual(result.records.map(({ description }) => description),
    actionViews(readRecords(expected), today).next.map(({ record }) => record.description));
  return result.records;
}

test('capture, clarify, organize, complete, archive and restore preserve the protocol collection byte for byte', { timeout: 15_000 }, async (t) => {
  const fixture = await copyExamples(t);
  let allowed = false;
  const client = await connectToCollection(t, fixture.folder, () => allowed ? approve() : { action: 'decline' });
  const capture = 'Να πάρω τον προμηθευτή';
  const clarified = 'Τηλεφώνησε για τα πλακάκια';
  const captureArgs = { request_id: randomUUID(), text: capture };
  success(await call(client, 'add_to_inbox', captureArgs), 'declined');
  await fixture.checkBytes();

  allowed = true;
  const todayBefore = success(await call(client, 'check_collection')).today;
  const captured = success(await write(client, 'add_to_inbox', { text: capture }), 'added');
  const todayAfter = success(await call(client, 'check_collection')).today;
  const created = captured.record.slice(0, 10);
  assert.ok([todayBefore, todayAfter].includes(created));
  assert.equal(captured.record, `${created} ${capture}`);
  let expected = { ...fixture.lists, 'inbox.txt': appendLine(fixture.lists['inbox.txt'], `${created} ${capture}`) };
  await fixture.checkBytes(expected);

  const inbox = selected(expected, 'inbox.txt', capture);
  expected = saveRecord(expected, { source: inbox, destination: 'inbox.txt', raw: draftRecordLine(inbox.raw, clarified, {}) });
  success(await call(client, 'edit_record', {
    source: await source(client, 'inbox.txt', capture), description: clarified,
  }), 'updated');
  await fixture.checkBytes(expected);

  const clarifiedRow = selected(expected, 'inbox.txt', clarified);
  const fields = { projects: 'kitchen', contexts: 'phone', priority: 'B', est: '15m' };
  expected = saveRecord(expected, { source: clarifiedRow, destination: 'todo.txt', raw: draftRecordLine(clarifiedRow.raw, clarified, fields) });
  success(await write(client, 'organize_record', {
    source: await source(client, 'inbox.txt', clarified), destination: 'todo.txt', fields,
  }), 'organized');
  assert.equal(expected['inbox.txt'], fixture.lists['inbox.txt']);
  await fixture.checkBytes(expected);
  assert.ok((await checkNext(client, expected)).some(({ description }) => description === clarified));

  expected = closeRecord(expected, selected(expected, 'todo.txt', clarified), { outcome: 'completed', date: created });
  success(await write(client, 'apply_record_lifecycle', {
    action: { kind: 'complete', source: await source(client, 'todo.txt', clarified), date: created },
  }), 'applied');
  await fixture.checkBytes(expected);

  expected = archiveClosedRecord(expected, selected(expected, 'todo.txt', 'Pick up the keys'));
  success(await write(client, 'apply_record_lifecycle', {
    action: { kind: 'archive', source: await source(client, 'todo.txt', 'Pick up the keys') },
  }), 'applied');
  await fixture.checkBytes(expected);
  assert.ok(expected['done.txt'].includes('x 2026-12-09 2026-12-02 Pick up the keys id:t23'));

  expected = restoreRecord(expected, selected(expected, 'done.txt', clarified));
  success(await write(client, 'apply_record_lifecycle', {
    action: { kind: 'restore', source: await source(client, 'done.txt', clarified) },
  }), 'applied');
  await fixture.checkBytes(expected);
  assert.ok((await checkNext(client, expected)).some(({ description }) => description === clarified));
});

test('editing one of two same-title tasks agrees with PlainDo and preserves the other bytes', { timeout: 15_000 }, async (t) => {
  const fixture = await copyExamples(t);
  const destination = 'todo.txt';
  const description = 'Έλεγχος εγγράφων';
  const updatedDescription = 'Έλεγχος συμβολαίου';
  const due = '2026-12-20';
  const first = `${description} custom:first due:2026-12-18`;
  const second = `${description} custom:second due:2026-12-19`;
  const original = `\uFEFF${first}\r\n\r\n${second}`;
  await writeFile(join(fixture.folder, destination), original);

  const before = { ...fixture.lists, [destination]: original };
  const appMatches = readRecords(before).filter((row) => row.file === destination && row.record.description === description);
  assert.equal(appMatches.length, 2);
  const [, appSource] = appMatches;
  assert.equal(appSource.raw, second);
  const fields = { due };
  const raw = draftRecordLine(appSource.raw, updatedDescription, fields);
  const expected = saveRecord(before, { source: appSource, destination, raw });
  assert.equal(expected[destination], `\uFEFF${first}\r\n\r\n${updatedDescription} custom:second due:${due}`);

  const client = await connectToCollection(t, fixture.folder, approve);
  const list = async (server) => success(await call(server, 'list_tasks', { list: 'todo' })).records;
  const matches = await list(client);
  assert.deepEqual(matches.map((row) => row.description), [description, description]);
  const edit = { source: matches[1].source, description: updatedDescription, fields };
  success(await call(client, 'edit_record', edit), 'updated');
  await fixture.checkBytes(expected);

  const restarted = await connectToCollection(t, fixture.folder, approve);
  assert.deepEqual((await list(restarted)).map((row) => row.description), [description, updatedDescription]);
  assert.equal((await call(restarted, 'edit_record', edit)).structuredContent.code, 'RECORD_CONFLICT');
  await fixture.checkBytes(expected);
});

test('Weekly Review resumes the saved checklist and refuses a stale check after an external edit', { timeout: 10_000 }, async (t) => {
  const fixture = await copyExamples(t);
  const path = 'checklists/weekly-review.txt';
  const original = await fixture.text(path);
  const client = await connectToCollection(t, fixture.folder);
  const review = success(await call(client, 'weekly_review'), 'ready');
  assert.equal(review.path, path);
  assert.equal(review.nextItem.text, 'Gather loose papers, notes and receipts into your Inbox');
  await fixture.checkBytes();

  success(await call(client, review.markDone.tool, review.markDone.arguments), 'updated');
  const checked = `x ${original}`;
  assert.equal(setChecked(original, review.nextItem.line, true), checked);
  await fixture.checkBytes({ [path]: checked });
  await client.close();

  const restarted = await connectToCollection(t, fixture.folder);
  const resumed = success(await call(restarted, 'weekly_review'), 'ready');
  assert.equal(resumed.progress.checked, 1);
  assert.equal(resumed.nextItem.text, 'Process your Inbox to zero');
  const externallyEdited = appendLine(checked, 'Verify the collection backup');
  await writeFile(join(fixture.folder, path), externallyEdited);
  const outdated = await call(restarted, resumed.markDone.tool, resumed.markDone.arguments);
  assert.equal(outdated.structuredContent.code, 'CHECKLIST_CONFLICT');
  await fixture.checkBytes({ [path]: externallyEdited });

  const fresh = success(await call(restarted, 'weekly_review'), 'ready');
  assert.equal(fresh.items.length, resumed.items.length + 1);
  success(await call(restarted, fresh.markDone.tool, fresh.markDone.arguments), 'updated');
  const expected = externallyEdited.replace('Process your Inbox to zero', 'x Process your Inbox to zero');
  await fixture.checkBytes({ [path]: expected });
  const next = success(await call(restarted, 'weekly_review'), 'ready');
  assert.deepEqual(next.items, checklistItems(expected));
  assert.equal(next.nextItem.text, 'Empty your head: write down anything still on your mind');
});

test('competing servers can apply only one approved completion and the receipt can be retried', { timeout: 15_000 }, async (t) => {
  const fixture = await copyExamples(t);
  let previews = 0;
  let release;
  const bothPreviewed = new Promise((resolve) => { release = resolve; });
  const meet = async () => {
    if (++previews === 2) release();
    await bothPreviewed;
    return approve();
  };
  const clients = await Promise.all([connectToCollection(t, fixture.folder, meet), connectToCollection(t, fixture.folder, meet)]);
  const description = 'Collect information';
  const records = await Promise.all(clients.map((client) => source(client, 'todo.txt', description)));
  const requests = records.map((source) => ({
    request_id: randomUUID(), action: { kind: 'complete', source, date: workflowDate },
  }));
  const results = await Promise.all(clients.map((client, index) => call(client, 'apply_record_lifecycle', requests[index])));
  const winner = results.findIndex((result) => !result.isError);
  assert.notEqual(winner, -1);
  assert.ok(['RECORD_BUSY', 'RECORD_CONFLICT'].includes(results[1 - winner].structuredContent.code));
  const expected = closeRecord(fixture.lists, selected(fixture.lists, 'todo.txt', description), { outcome: 'completed', date: workflowDate });
  await fixture.checkBytes(expected);
  const next = await checkNext(clients[winner], expected);
  assert.ok(next.some((row) => row.description === 'Create slides'));
  assert.ok(!next.some((row) => row.description === 'Rehearse presentation'));

  const restarted = await connectToCollection(t, fixture.folder);
  const retry = success(await call(restarted, 'apply_record_lifecycle', requests[winner]), 'applied');
  assert.deepEqual(retry, results[winner].structuredContent);
  const stale = await call(restarted, 'apply_record_lifecycle', requests[1 - winner]);
  assert.equal(stale.structuredContent.code, 'RECORD_CONFLICT');
  assert.equal(previews, 2);
  await fixture.checkBytes(expected);
});

test('an out-of-range recurrence archives the completed occurrence without creating a successor', { timeout: 15_000 }, async (t) => {
  const fixture = await copyExamples(t);
  const description = 'End of supported dates';
  const line = `${description} due:9999-12-31 rec:+1d`;
  const collection = { ...fixture.lists, 'todo.txt': appendLine(fixture.lists['todo.txt'], line) };
  await writeFile(join(fixture.folder, 'todo.txt'), collection['todo.txt']);
  const client = await connectToCollection(t, fixture.folder, ({ params }) => {
    assert.match(params.message, /outside the supported range\. No next occurrence will be created/u);
    return approve();
  });
  const expected = closeRecord(collection, selected(collection, 'todo.txt', description), {
    outcome: 'completed', date: workflowDate,
  });
  assert.equal(expected['todo.txt'], fixture.lists['todo.txt']);
  assert.ok(expected['done.txt'].includes(line));

  const selection = await source(client, 'todo.txt', description);
  success(await write(client, 'apply_record_lifecycle', {
    action: { kind: 'complete', source: selection, date: workflowDate },
  }), 'applied');
  await fixture.checkBytes(expected);
  assert.ok(!(await checkNext(client, expected)).some((row) => row.description === description));
});

test('an interrupted recurring completion can be discovered and recovered without losing an intervening edit', { timeout: 15_000 }, async (t) => {
  const fixture = await copyExamples(t);
  const crashing = await connectToCollection(t, fixture.folder, approve, await exitAtListReplacement(fixture.sandbox, 'todo.txt', 'before'));
  const description = 'Water plants';
  const selection = await source(crashing, 'todo.txt', description);
  const action = { kind: 'complete', source: selection, date: workflowDate };
  const expected = closeRecord(fixture.lists, selected(fixture.lists, 'todo.txt', description), { outcome: 'completed', date: workflowDate });
  await assert.rejects(write(crashing, 'apply_record_lifecycle', { action }));
  assert.equal(await fixture.text('done.txt'), expected['done.txt']);
  assert.equal(await fixture.text('todo.txt'), fixture.lists['todo.txt']);

  const edit = 'External edit during interrupted completion';
  const externalTodo = appendLine(fixture.lists['todo.txt'], edit);
  await writeFile(join(fixture.folder, 'todo.txt'), externalTodo);
  const recoveryEntry = process.env.PLAINDO_TEST_MCP_UPGRADE_ENTRY;
  const restarted = await connectToCollection(t, fixture.folder, approve, [], undefined, recoveryEntry);
  const listed = success(await call(restarted, 'list_pending_writes'));
  assert.equal(listed.operations.length, 1);
  const [pending] = listed.operations;
  assert.equal(pending.tool, 'apply_record_lifecycle');
  assert.equal(pending.nextAction, 'review');
  assert.deepEqual(pending.files, [{ file: 'done.txt', state: 'saved' }, { file: 'todo.txt', state: 'conflict' }]);
  const recovery = () => call(restarted, 'resume_pending_write', { request_id: pending.requestId });
  assert.equal((await recovery()).structuredContent.code, 'PENDING_WRITE_CONFLICT');
  assert.equal(await fixture.text('todo.txt'), externalTodo);

  await writeFile(join(fixture.folder, 'todo.txt'), fixture.lists['todo.txt']);
  const resumed = success(await recovery(), 'resumed');
  assert.deepEqual(resumed.result.changedFiles, ['done.txt', 'todo.txt']);
  await fixture.checkBytes(expected);
  success(await recovery(), 'already_completed');
  assert.deepEqual(success(await call(restarted, 'list_pending_writes')), { operations: [], unreadable: [] });
  const successor = selected(expected, 'todo.txt', description);
  assert.equal(successor.raw, '2026-12-10 Water plants rec:3d t:2026-12-13');
  assert.ok(!(await checkNext(restarted, expected)).some((row) => row.description === description));
});

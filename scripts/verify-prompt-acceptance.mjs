import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { closeRecord } from '../../PlainDo-app/src/application/recordLifecycle.ts';
import { draftRecordLine, saveRecord } from '../../PlainDo-app/src/application/recordEditor.ts';
import { readRecords } from '../../PlainDo-app/tests/core-baseline.mjs';
import { connectToCollection, copyExamples } from './stdio-test-support.mjs';

const guide = await readFile(new URL('../docs/prompt-acceptance.md', import.meta.url), 'utf8');
const prompts = new Map(guide.split(/^## /mu).slice(1).map((section) => [
  section.split(/\r?\n/u, 1)[0].trim(),
  [...section.matchAll(/^> (.+)$/gmu)].map((match) => match[1]),
]));
const approval = () => ({ action: 'accept', content: { confirm: true } });
const reviewPath = 'checklists/weekly-review.txt';
const completionDate = '2026-12-10';

async function grade(fixture, expected, includeJournal = false) {
  const score = await fixture.scoreFiles(expected, { includeJournal });
  assert.deepEqual(score.mismatches, [], `Byte score: ${score.passed}/${score.total}`);
}

async function replay(t, name, fixture, script, onApproval = approval) {
  const turns = prompts.get(name);
  assert.equal(turns?.length, script.length, `All prompt turns are scripted for ${name}`);
  assert.equal(new Set(turns).size, turns.length, 'Prompts identify distinct turns');
  let client = await connectToCollection(t, fixture.folder, onApproval);
  const restart = async () => {
    await client.close();
    client = await connectToCollection(t, fixture.folder, onApproval);
  };
  const scriptedReplies = new Map(turns.map((prompt, index) => [prompt, script[index]]));
  for (const prompt of turns) {
    await t.test(prompt, async () => {
      const { tools, run, clarification } = scriptedReplies.get(prompt);
      const trace = [];
      const call = async (tool, args = {}) => {
        trace.push(tool);
        const result = await client.callTool({ name: tool, arguments: args });
        assert.equal(result.isError, false, JSON.stringify(result.content));
        return result.structuredContent;
      };
      const reply = await run(call, restart);
      if (clarification) assert.equal(reply?.clarification, clarification);
      assert.deepEqual(trace, tools);
    });
  }
}

function choose(records, description) {
  const matches = records.filter((row) => row.description === description);
  assert.equal(matches.length, 1, `One record matches ${description}`);
  return matches[0].source;
}

test('prompt acceptance: start and resume the Weekly Review', { timeout: 15_000 }, async (t) => {
  const fixture = await copyExamples(t);
  const initial = await fixture.text(reviewPath);
  const checked = { [reviewPath]: `x ${initial}` };
  let current;
  await replay(t, 'Weekly Review', fixture, [
    { tools: ['weekly_review'], run: async (call) => {
      current = await call('weekly_review');
      assert.equal(current.nextItem.text, 'Gather loose papers, notes and receipts into your Inbox');
      assert.equal(current.progress.checked, 0);
      assert.equal(current.path, reviewPath);
      await grade(fixture, {}, true);
    } },
    { tools: ['set_checklist_item'], run: async (call) => {
      assert.equal((await call(current.markDone.tool, current.markDone.arguments)).status, 'updated');
      await grade(fixture, checked, true);
    } },
    { tools: ['weekly_review'], run: async (call, restart) => {
      await restart();
      const resumed = await call('weekly_review');
      assert.equal(resumed.nextItem.text, 'Process your Inbox to zero');
      assert.equal(resumed.nextItem.checked, false);
      assert.equal(resumed.progress.checked, 1);
      await grade(fixture, checked, true);
    } },
  ]);
});

test('prompt acceptance: clarify one Inbox item into a next action', { timeout: 15_000 }, async (t) => {
  const fixture = await copyExamples(t);
  const from = 'Ask about the electricity bill';
  const to = 'Call the power company about the bill';
  const fields = { contexts: 'phone' };
  const row = readRecords(fixture.lists).find(({ file, record }) => file === 'inbox.txt' && record.description === from);
  const expected = saveRecord(fixture.lists, { source: row, destination: 'todo.txt', raw: draftRecordLine(row.raw, to, fields) });
  await replay(t, 'Inbox triage', fixture, [
    { tools: ['list_tasks', 'organize_record', 'list_next_actions'], run: async (call) => {
      const inbox = await call('list_tasks', { list: 'inbox' });
      const organized = await call('organize_record', { request_id: randomUUID(), source: choose(inbox.records, from),
        destination: 'todo.txt', description: to, fields });
      assert.equal(organized.status, 'organized');
      assert.equal(organized.record, `2026-12-10 ${to} @phone`);
      assert.deepEqual(organized.changedFiles, ['todo.txt', 'inbox.txt']);
      const next = await call('list_next_actions', { today: completionDate });
      assert.equal(next.records.filter(({ description }) => description === to).length, 1);
      await grade(fixture, expected);
    } },
  ]);
});

test('prompt acceptance: complete one recurring occurrence', { timeout: 15_000 }, async (t) => {
  const fixture = await copyExamples(t);
  const description = 'Water plants';
  const row = readRecords(fixture.lists).find(({ file, record }) => file === 'todo.txt' && record.description === description);
  const expected = closeRecord(fixture.lists, row, { outcome: 'completed', date: completionDate });
  await replay(t, 'Recurring completion', fixture, [
    { tools: ['list_tasks', 'apply_record_lifecycle', 'list_next_actions', 'list_next_actions'], run: async (call) => {
      const todo = await call('list_tasks', { list: 'todo' });
      const result = await call('apply_record_lifecycle', { request_id: randomUUID(),
        action: { kind: 'complete', source: choose(todo.records, description), date: completionDate } });
      assert.equal(result.status, 'applied');
      assert.deepEqual(result.nextOccurrence, ['2026-12-10 Water plants rec:3d t:2026-12-13']);
      assert.deepEqual(result.changedFiles, ['done.txt', 'todo.txt']);
      const early = await call('list_next_actions', { today: completionDate });
      assert.equal(early.records.some((row) => row.description === description), false);
      const due = await call('list_next_actions', { today: '2026-12-13' });
      assert.equal(due.records.filter((row) => row.description === description).length, 1);
      await grade(fixture, expected);
    } },
  ]);
});

test('prompt acceptance: report blocked Ticklers and approve only the safe moves', { timeout: 15_000 }, async (t) => {
  const fixture = await copyExamples(t);
  const ticklers = join(fixture.folder, 'ticklers.txt');
  const first = '\r\nt:2000-01-01 2030-07-01 Πτήση\r\n';
  const second = 't:2000-01-01 (A) Flight\r\n';
  const mixed = first + 'Pack id:t9231 t:2000-01-01 custom:keep\r\n' + second;
  const request = () => ({ request_id: randomUUID(), action: { kind: 'activate_ticklers' } });
  const tool = 'apply_record_lifecycle';
  let approvals = 0;
  await writeFile(ticklers, first);
  await replay(t, 'Due Ticklers', fixture, [
    { tools: [tool], run: async (call) => {
      const report = await call(tool, request());
      assert.equal(report.status, 'unchanged');
      assert.equal(report.activated, 0);
      assert.equal(report.blocked, 1);
      assert.match(report.warning, /change its title\. Reword line 2\./u);
      assert.equal(approvals, 0);
      await grade(fixture, { 'ticklers.txt': first }, true);
    } },
    { tools: [tool, tool], run: async (call, restart) => {
      await writeFile(ticklers, mixed);
      const args = request();
      const report = await call(tool, args);
      assert.equal(report.status, 'applied');
      assert.equal(report.activated, 1);
      assert.equal(report.blocked, 2);
      assert.match(report.warning, /change their titles\. Reword lines 2, 3\./u);
      await restart();
      assert.deepEqual(await call(tool, args), report);
      assert.equal(approvals, 1);
      const inbox = fixture.lists['inbox.txt'];
      await grade(fixture, { 'ticklers.txt': first + second,
        'inbox.txt': inbox + 'Pack id:t9231 custom:keep' + (inbox.endsWith('\r\n') ? '\r\n' : '\n') });
    } },
  ], async ({ params }) => {
    approvals++;
    assert.match(params.message, /Move 1 due tickler into Inbox\?\n2 ticklers stay in ticklers.txt/u);
    assert.match(params.message, /\+ Pack id:t9231 custom:keep/u);
    assert.doesNotMatch(params.message, /Πτήση|Flight/u);
    await grade(fixture, { 'ticklers.txt': mixed }, true);
    return approval();
  });
});

test('prompt acceptance: ambiguous requests and declined writes leave the collection untouched', { timeout: 15_000 }, async (t) => {
  const fixture = await copyExamples(t);
  let approvals = 0;
  await replay(t, 'Ambiguous and declined writes', fixture, [
    { tools: ['search'], clarification: 'Which review should I mark done?', run: async (call) => {
      const matches = await call('search', { query: 'review', lists: ['todo'] });
      const open = matches.records.filter(({ status }) => status === 'open');
      assert.ok(open.some(({ description }) => description === 'Do the weekly review'));
      assert.ok(open.some(({ description }) => description === 'Review commitments'));
      assert.equal(approvals, 0);
      await grade(fixture, {}, true);
      return { clarification: 'Which review should I mark done?' };
    } },
    { tools: ['list_tasks', 'organize_record'], run: async (call) => {
      const inbox = await call('list_tasks', { list: 'inbox' });
      const result = await call('organize_record', { request_id: randomUUID(), source: choose(inbox.records, 'Renew passport'),
        destination: 'todo.txt' });
      assert.equal(result.status, 'declined');
      assert.equal(approvals, 1);
      await grade(fixture, {}, true);
    } },
  ], ({ params }) => {
    approvals++;
    assert.match(params.message, /Move from inbox\.txt to todo\.txt/u);
    assert.match(params.message, /Renew passport/u);
    return { action: 'decline' };
  });
});

test('the prompt file grader detects a missing intended write and unrelated changes', async (t) => {
  const fixture = await copyExamples(t);
  const expected = { 'todo.txt': 'Expected only in the grader' };
  const missing = await fixture.scoreFiles(expected);
  assert.deepEqual(missing.mismatches, ['todo.txt']);
  assert.equal(missing.passed, missing.total - 1);

  await writeFile(join(fixture.folder, 'todo.txt'), expected['todo.txt']);
  const correct = await fixture.scoreFiles(expected);
  assert.equal(correct.passed, correct.total);

  await writeFile(join(fixture.folder, 'reference.txt'), 'Unexpected edit');
  await writeFile(join(fixture.folder, 'unexpected.txt'), 'Unexpected file');
  const sideEffects = await fixture.scoreFiles(expected);
  assert.deepEqual(sideEffects.mismatches, ['reference.txt', 'unexpected.txt']);
  assert.equal(sideEffects.passed, sideEffects.total - 2);
});

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { UnrepresentableChecklistItemError } from '@plaindo/gtdtxt-core/models/checklists';
import { checklistEditResult } from '../dist/checklist-errors.js';
import { connectToCollection, createFixture } from '../scripts/stdio-test-support.mjs';

const revision = (text) => createHash('sha256').update(text).digest('hex');
const resultOptions = { timeout: 15_000 };

function assertUnrepresentable(result, line, correction) {
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, 'CHECKLIST_ITEM_NOT_REPRESENTABLE');
  assert.match(result.structuredContent.message, new RegExp(`line ${line} cannot be saved unchecked`, 'u'));
  assert.match(result.structuredContent.message, correction);
  assert.ok(!result.structuredContent.message.includes('PRIVATE'));
}

test('checklist tools report the offending line before writing or reserving a copy', resultOptions, async (t) => {
  const folder = await createFixture(t);
  const template = 'checklists/templates/travel.txt';
  const checklist = 'checklists/travel.txt';
  const original = '\uFEFFx One\r\n\r\nx x PRIVATE\r\n';
  await mkdir(join(folder, 'checklists/templates'), { recursive: true });
  await writeFile(join(folder, template), original);
  await writeFile(join(folder, checklist), original);
  const client = await connectToCollection(t, folder);
  const call = (name, args) => client.callTool({ name, arguments: args });
  const expected_revision = revision(original);
  const request_id = randomUUID();

  assertUnrepresentable(await call('create_checklist', { template, request_id }), 3, /Reword/u);
  assertUnrepresentable(await call('create_checklist', {
    kind: 'template', name: 'Authored', items: ['One', 'x  '], request_id: randomUUID(),
  }), 2, /blank line/u);
  assertUnrepresentable(await call('set_checklist_item', {
    path: checklist, line: 2, checked: false, expected_revision,
  }), 3, /Reword/u);
  assertUnrepresentable(await call('update_checklist', {
    path: checklist, change: { kind: 'uncheck_all' }, expected_revision,
  }), 3, /Reword/u);
  assert.deepEqual((await readdir(join(folder, 'checklists'))).sort(), ['templates', 'travel.txt']);
  assert.deepEqual(await readdir(join(folder, 'checklists/templates')), ['travel.txt']);
  assert.equal(await readFile(join(folder, template), 'utf8'), original);
  assert.equal(await readFile(join(folder, checklist), 'utf8'), original);
  await assert.rejects(readFile(join(folder, '.gtd/mcp', `${request_id}.json`)), { code: 'ENOENT' });

  const updated = await call('set_checklist_item', { path: checklist, line: 0, checked: false, expected_revision });
  const edited = '\uFEFFOne\r\n\r\nx x PRIVATE\r\n';
  assert.equal(updated.structuredContent.revision, revision(edited));
  assert.equal(await readFile(join(folder, checklist), 'utf8'), edited);

  await writeFile(join(folder, template), '\uFEFFx One\r\n\r\nTwo\r\n');
  const copied = await call('create_checklist', { template, request_id });
  assert.equal(copied.isError, false);
  assert.equal(copied.structuredContent.path, 'checklists/travel-2.txt');
  assert.equal(await readFile(join(folder, copied.structuredContent.path), 'utf8'), '\uFEFFOne\r\n\r\nTwo\r\n');
  assert.deepEqual((await call('create_checklist', { template, request_id })).structuredContent, copied.structuredContent);
});

test('a hidden leading character needs different instructions from a blank item', () => {
  const result = checklistEditResult(new UnrepresentableChecklistItemError({ line: 0, text: '\uFEFFx One', checked: true }));
  assert.equal(result.code, 'CHECKLIST_ITEM_NOT_REPRESENTABLE');
  assert.match(result.message, /line 1.*U\+FEFF.*x /u);
  assert.doesNotMatch(result.message, /blank line/u);
});

test('Weekly Review preflight rejects an ambiguous reset and can finish a stale receipt without clearing new checks',
  resultOptions, async (t) => {
    const folder = await createFixture(t);
    const path = 'checklists/review.txt';
    const checklist = join(folder, path);
    const receipt = join(folder, '.gtd', 'weekly-review-t1.json');
    const original = '\uFEFFx x PRIVATE\r\nx One\r\n';
    const todo = `Weekly Review id:t1 t:2027-01-01 rec:+1w file:${path} plaindo-weekly:reset`;
    await mkdir(join(folder, 'checklists'));
    await writeFile(checklist, original);
    await writeFile(join(folder, 'todo.txt'), todo);
    let approvals = 0;
    const client = await connectToCollection(t, folder, () => {
      approvals++;
      return { action: 'accept', content: { confirm: true } };
    });
    const prepare = () => client.callTool({ name: 'prepare_weekly_review', arguments: {
      source: { file: 'todo.txt', line: 0, revision: revision(todo) },
      expected_revision: revision(original),
    } });

    assertUnrepresentable(await prepare(), 1, /Reword/u);
    assert.equal(approvals, 0);
    await assert.rejects(readFile(receipt), { code: 'ENOENT' });
    assert.equal(await readFile(checklist, 'utf8'), original);

    await mkdir(join(folder, '.gtd'), { recursive: true });
    await writeFile(receipt, JSON.stringify({
      path, status: 'pending', source: `"sha256-${revision('x One')}"`, target: 'One',
    }));
    const result = await prepare();
    assert.equal(result.structuredContent.status, 'prepared', JSON.stringify(result.content));
    assert.match(result.structuredContent.warning, /latest checks were kept/u);
    assert.equal(await readFile(checklist, 'utf8'), original);
    assert.deepEqual(JSON.parse(await readFile(receipt, 'utf8')), { path, status: 'done' });
    assert.equal((await prepare()).structuredContent.status, 'already_prepared');
    assert.equal(approvals, 1);
  });

test('Weekly Review resets checked items while preserving BOM, CRLF and all other bytes', resultOptions, async (t) => {
  const folder = await createFixture(t);
  const path = 'checklists/review.txt';
  const checklist = join(folder, path);
  const original = '\uFEFFx One  \r\n\r\n x Literal\r\nx Two';
  const todo = `Weekly Review id:t1 t:2027-01-01 rec:+1w file:${path} plaindo-weekly:reset`;
  await mkdir(join(folder, 'checklists'));
  await writeFile(checklist, original);
  await writeFile(join(folder, 'todo.txt'), todo);
  let preview;
  const client = await connectToCollection(t, folder, ({ params }) => {
    preview = params.message;
    return { action: 'accept', content: { confirm: true } };
  });
  const response = await client.callTool({ name: 'prepare_weekly_review', arguments: {
    source: { file: 'todo.txt', line: 0, revision: revision(todo) },
    expected_revision: revision(original),
  } });

  assert.equal(response.structuredContent.status, 'prepared', JSON.stringify(response.content));
  assert.match(preview, /Uncheck 2 checked item/u);
  assert.deepEqual(await readFile(checklist), Buffer.from('\uFEFFOne  \r\n\r\n x Literal\r\nTwo', 'utf8'));
  assert.deepEqual(JSON.parse(await readFile(join(folder, '.gtd', 'weekly-review-t1.json'), 'utf8')), { path, status: 'done' });
});

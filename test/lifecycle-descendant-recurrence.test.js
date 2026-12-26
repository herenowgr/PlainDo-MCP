import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { connectToCollection, createFixture } from '../scripts/stdio-test-support.mjs';

test('Complete all collects choices for the subtask at the offered list revision', { timeout: 10_000 }, async (t) => {
  const folder = await createFixture(t);
  const todo = join(folder, 'todo.txt');
  const original = 'Parent id:t1 rec:1d\nAutomatic child parent:t1 rec:2d\n' +
    'Choice child +one +two parent:t1 rec:3d rec:4d\n';
  await writeFile(todo, original);
  const previews = [];
  const client = await connectToCollection(t, folder, ({ params }) => {
    previews.push(params.message);
    return { action: 'decline' };
  });
  const selectParent = async () => {
    const result = await client.callTool({ name: 'list_tasks', arguments: { list: 'todo' } });
    return result.structuredContent.records.find(({ description }) => description === 'Parent').source;
  };
  const requestId = randomUUID();
  const call = (action, request_id = requestId) =>
    client.callTool({ name: 'apply_record_lifecycle', arguments: { action, request_id } });
  const action = { kind: 'complete', source: await selectParent(), date: '2027-01-20', descendants: 'complete' };
  const asked = await call(action);
  assert.deepEqual(asked.structuredContent, {
    status: 'choose_recurrence',
    choices: { rules: [], chooseRule: false, projects: [] },
    descendantChoices: [{
      source: { ...action.source, line: 2 },
      title: 'Choice child',
      choices: { rules: [{ value: '3d' }, { value: '4d' }], chooseRule: true, projects: ['one', 'two'] },
    }],
  });
  assert.equal(previews.length, 0);

  const [{ source }] = asked.structuredContent.descendantChoices;
  for (const [choices, error] of [
    [[{ source, rule: '7d' }], 'Choose one of the offered repeat values for the subtask.'],
    [[{ source, rule: '4d', project: 'unknown' }], 'Choose one of the offered projects for the subtask.'],
    [[{ source, rule: '4d' }, { source, rule: null }], 'Use each offered subtask source at most once.'],
  ]) {
    const invalid = await call({ ...action, descendant_recurrence: choices });
    assert.deepEqual(invalid.structuredContent, { code: 'INVALID_DESCENDANT_RECURRENCE', message: error });
  }
  const cancelledChildren = await call({ ...action, descendants: 'cancel',
    descendant_recurrence: [{ source, rule: '4d' }] });
  assert.deepEqual(cancelledChildren.structuredContent, {
    code: 'INVALID_DESCENDANT_RECURRENCE', message: 'Choose repeats only for subtasks offered for Complete all.',
  });
  const cancelledParent = await call({ ...action, kind: 'cancel', descendant_recurrence: [{ source, rule: '4d' }] });
  assert.equal(cancelledParent.isError, true);
  assert.equal(previews.length, 0);

  const missingProject = await call({ ...action, descendant_recurrence: [{ source, rule: '4d' }] });
  assert.deepEqual(missingProject.structuredContent, asked.structuredContent);
  const selected = { ...action, descendant_recurrence: [{ source, rule: '4d', project: 'two' }] };
  const declined = await call(selected);
  assert.equal(declined.structuredContent.status, 'declined');
  assert.equal(previews.length, 1);
  assert.match(previews[0], /\+ 2027-01-20 Parent [^\r\n]*t:2027-01-21/u);
  assert.match(previews[0], /\+ 2027-01-20 Automatic child [^\r\n]*t:2027-01-22/u);
  assert.match(previews[0], /\+ 2027-01-20 Choice child \+two parent:t1 rec:4d t:2027-01-24/u);
  assert.equal(await readFile(todo, 'utf8'), original);

  await writeFile(todo, original.replace('Choice child', 'Edited child'));
  const currentSource = await selectParent();
  const stale = await call({ ...selected, source: currentSource }, randomUUID());
  assert.equal(stale.structuredContent.code, 'RECORD_CONFLICT');
  const unrelated = await call({ ...selected, source: currentSource,
    descendant_recurrence: [{ source: { ...currentSource, line: 1 }, rule: '4d' }] }, randomUUID());
  assert.equal(unrelated.structuredContent.code, 'INVALID_DESCENDANT_RECURRENCE');
  assert.equal(previews.length, 1);

  const withoutRepeat = await call({ ...selected, source: currentSource,
    descendant_recurrence: [{ source: { ...currentSource, line: 2 }, rule: null }] }, randomUUID());
  assert.equal(withoutRepeat.structuredContent.status, 'declined');
  assert.match(previews[1], /Edited child: No next occurrence will be created\./u);
  assert.match(previews[1], /\+ x 2027-01-20 Edited child \+one \+two parent:t1 rec:3d rec:4d/u);
  assert.doesNotMatch(previews[1], /\+ 2027-01-20 Edited child/u);
});

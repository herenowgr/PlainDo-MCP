import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function verifyPackagedCapture(client, folder) {
  const inbox = join(folder, 'inbox.txt');
  let approved = false;
  let previews = 0;
  client.setRequestHandler('elicitation/create', ({ params }) => {
    previews++;
    assert.match(params.message, /Packaged capture check/u);
    return approved ? { action: 'accept', content: { confirm: true } } : { action: 'decline' };
  });
  const capture = (request_id, text = 'Packaged capture check') => client.callTool({ name: 'add_to_inbox',
    arguments: { request_id, text } });
  const declined = await capture(randomUUID());
  assert.equal(declined.structuredContent?.status, 'declined', JSON.stringify(declined.content));
  await assert.rejects(readFile(inbox), { code: 'ENOENT' });
  approved = true;
  const id = randomUUID();
  const added = await capture(id);
  assert.equal(added.structuredContent?.status, 'added', JSON.stringify(added.content));
  assert.match(added.structuredContent.record, /^\d{4}-\d{2}-\d{2} Packaged capture check$/u);
  assert.equal(await readFile(inbox, 'utf8'), added.structuredContent.record);
  assert.deepEqual((await capture(id)).structuredContent, added.structuredContent);
  assert.equal(await readFile(inbox, 'utf8'), added.structuredContent.record);
  const appended = await capture(randomUUID(), 'Packaged capture check on existing file');
  assert.equal(appended.structuredContent?.status, 'added', JSON.stringify(appended.content));
  assert.equal(await readFile(inbox, 'utf8'), `${added.structuredContent.record}\n${appended.structuredContent.record}`);
  assert.equal(previews, 3);
}

export async function verifyPackagedChecklist(client, folder) {
  const path = 'checklists/packaged-review.txt';
  const file = join(folder, path);
  const original = 'Empty the inbox\r\nReview projects\r\n';
  await mkdir(join(folder, 'checklists'));
  await writeFile(file, original);

  const read = await client.callTool({ name: 'read_collection_file', arguments: { path } });
  assert.equal(read.isError, false);
  assert.equal(typeof read.structuredContent.revision, 'string');
  const check = (line, revision) => client.callTool({ name: 'set_checklist_item',
    arguments: { path, line, checked: true, expected_revision: revision } });
  const checked = await check(0, read.structuredContent.revision);
  assert.equal(checked.isError, false, JSON.stringify(checked.structuredContent));
  assert.equal(checked.structuredContent.status, 'updated');
  assert.deepEqual(await readFile(file), Buffer.from(`x ${original}`));

  const external = 'x Empty the inbox\r\nReview projects and next actions\r\n';
  await writeFile(file, external);
  const stale = await check(1, checked.structuredContent.revision);
  assert.equal(stale.isError, true);
  assert.equal(stale.structuredContent.code, 'CHECKLIST_CONFLICT');
  assert.deepEqual(await readFile(file), Buffer.from(external));
}

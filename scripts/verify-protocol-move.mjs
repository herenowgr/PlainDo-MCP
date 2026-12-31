import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { connectToCollection, copyExamples } from './stdio-test-support.mjs';

test('a project deferral keeps both open copies before resuming the source removal', { timeout: 15_000 }, async (t) => {
  const cases = JSON.parse(await readFile(new URL('../../GTD.txt%20Protocol/examples/collection-cases.json', import.meta.url), 'utf8'));
  const { source, destination, expected } = cases.find(({ operation }) => operation === 'move');
  const fixture = await copyExamples(t);
  const sourceLine = fixture.lists[source.file].match(/^2026-12-10 Renovate kitchen \+kitchen id:p30\r?\n/mu)?.[0];
  assert.ok(sourceLine);
  const eol = sourceLine.endsWith('\r\n') ? '\r\n' : '\n';
  const paused = {
    [destination]: fixture.lists[destination] + expected.afterDestinationWrite[destination].add.join(eol) + eol,
  };
  const finished = {
    ...paused,
    [source.file]: fixture.lists[source.file].replace(sourceLine, ''),
  };

  const preload = join(fixture.sandbox, 'hold-source.mjs');
  const stage = `.gtdtxt-mcp-${createHash('sha256').update(source.file).digest('hex')}.tmp`;
  // Fail the source replacement before displacing the original so the data snapshot is readable.
  await writeFile(preload, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { basename } from 'node:path';
    const open = fs.open;
    fs.open = async (path, ...args) => {
      if (basename(path) === ${JSON.stringify(stage)} && args[0] === 'wx') {
        throw Object.assign(new Error('Fixture paused before source replacement'), { code: 'EIO' });
      }
      return open(path, ...args);
    };
    syncBuiltinESMExports();
  `);
  let approvals = 0;
  const approve = async () => {
    await fixture.checkBytes(approvals++ === 0 ? {} : paused);
    return { action: 'accept', content: { confirm: true } };
  };
  const writer = await connectToCollection(t, fixture.folder, approve, ['--import', pathToFileURL(preload).href]);
  const call = (client, name, args) => client.callTool({ name, arguments: args });
  const listed = await call(writer, 'list_tasks', { list: 'projects' });
  const matches = listed.structuredContent.records.filter(({ description }) => description === 'Renovate kitchen');
  assert.equal(matches.length, 1);
  const request_id = randomUUID();
  const result = await call(writer, 'organize_record', { request_id, source: matches[0].source, destination });
  assert.equal(result.structuredContent.code, 'ORGANIZATION_UNCONFIRMED');
  await fixture.checkBytes(paused);
  await writer.close();

  const restarted = await connectToCollection(t, fixture.folder, approve);
  const pending = await call(restarted, 'list_pending_writes', {});
  assert.deepEqual(pending.structuredContent.operations.map(({ requestId, files }) => ({ requestId, files })), [
    { requestId: request_id, files: [{ file: destination, state: 'saved' }, { file: source.file, state: 'pending' }] },
  ]);
  const resumed = await call(restarted, 'resume_pending_write', { request_id });
  assert.equal(resumed.structuredContent.status, 'resumed', JSON.stringify(resumed.structuredContent));
  assert.equal(approvals, 2);
  await fixture.checkBytes(finished);
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { DavHttpError } from '@plaindo/dav-core';
import { emptyCollection } from '@plaindo/gtdtxt-core';

import { collectionState } from '../dist/private-collection-state.js';
import { fileRevision } from '../dist/replace-local-file.js';
import {
  applyWebDavWrite, dismissPendingWebDavWrite, inspectPendingWebDavWrite, listPendingWebDavWrites, prepareWebDavWrite,
  resumePendingWebDavWrite, resumeWebDavWrite, savedWebDavOccurrenceProofs,
} from '../dist/webdav-write-journal.js';
import { writeIdentity } from '../dist/write-journal.js';
import { testStorageBase } from '../scripts/test-storage.mjs';

test('WebDAV ordered journal preserves approved revisions and repeats an uncertain PUT only for the approved version', async (t) => {
  const fixture = await mkdtemp(join(await testStorageBase(), 'PlainDo WebDAV journal '));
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
  const report = { status: 'organized' };

  async function scenario(occurrenceProof) {
    const before = { ...emptyCollection(), [source]: '\uFEFFMove this\r\n', [destination]: 'Existing task\r\n' };
    const after = { ...before, [source]: '\uFEFF', [destination]: 'Existing task\r\nMove this\r\n' };
    const events = [];
    const resources = new Map();
    const set = (file, text) => {
      const bytes = Buffer.from(text);
      resources.set(file, { bytes, etag: `"${fileRevision(bytes)}"` });
    };
    set(source, before[source]);
    set(destination, before[destination]);
    let interceptor;
    const write = async (file, bytes, conditional) => {
      events.push({ operation: 'PUT', file, conditional });
      if (await interceptor?.(file, bytes)) return {};
      if (resources.get(file)?.etag !== conditional) throw new DavHttpError(412);
      set(file, bytes);
      return {};
    };
    const target = {
      endpoint: 'https://dav.example.test/gtd/', account: 'fixture', revision: randomUUID(), active: () => true,
      lockSettings: async () => async () => {},
      storage: {
        async get(file) {
          events.push({ operation: 'GET', file, text: resources.get(file)?.bytes.toString() });
          return resources.get(file);
        },
        update: write,
        create: (file, bytes) => write(file, bytes, undefined),
      },
    };
    const preview = 'Exact approved move from Inbox to Next Actions';
    const approved = await prepareWebDavWrite(target, { before, after, order: [destination, source], occurrenceProof }, preview);
    assert.equal(approved.preview, preview);
    const identity = writeIdentity(occurrenceProof ? 'apply_record_lifecycle' : 'organize_record', randomUUID(), { source, destination });
    return {
      apply: () => applyWebDavWrite(root, target, identity, approved, report),
      resume: () => resumeWebDavWrite(root, { ...target }, identity),
      before, after, target, identity, approved, events, set,
      read: (file) => resources.get(file)?.bytes.toString(),
      puts: () => events.filter(({ operation }) => operation === 'PUT').map(({ file }) => file),
      intercept: (callback) => { interceptor = callback; },
    };
  }

  await t.test('confirms destination by GET before removing source, then returns the durable receipt', async () => {
    const run = await scenario();
    assert.deepEqual(await run.apply(), { status: 'updated', report });
    assert.deepEqual(run.puts(), [destination, source]);
    const destinationPut = run.events.findIndex(({ operation, file }) => operation === 'PUT' && file === destination);
    const sourcePut = run.events.findIndex(({ operation, file }) => operation === 'PUT' && file === source);
    assert.ok(run.events.slice(destinationPut + 1, sourcePut).some(({ operation, file, text }) =>
      operation === 'GET' && file === destination && text === run.after[destination]));
    assert.deepEqual(await run.resume(), { status: 'updated', report });
    assert.deepEqual(run.puts(), [destination, source]);
    const changedPreview = { ...run.approved, preview: 'A different preview' };
    assert.deepEqual(await applyWebDavWrite(root, run.target, run.identity, changedPreview, report), { status: 'request_conflict' });
  });

  await t.test('destination 412 keeps source intact and rejects replay', async () => {
    const run = await scenario();
    run.intercept((file) => { if (file === destination) run.set(file, 'External destination change\r\n'); });
    assert.deepEqual(await run.apply(), { status: 'conflict' });
    assert.equal(run.read(source), run.before[source]);
    assert.equal(run.read(destination), 'External destination change\r\n');
    assert.deepEqual(await run.resume(), { status: 'conflict' });
    assert.deepEqual(run.puts(), [destination]);
  });

  await t.test('source 412 reports the verified destination and preserves the newer source', async () => {
    const run = await scenario();
    run.intercept((file) => { if (file === source) run.set(file, 'External source change\r\n'); });
    assert.deepEqual(await run.apply(), { status: 'partial', saved: [destination], pending: [source] });
    assert.equal(run.read(source), 'External source change\r\n');
    assert.equal(run.read(destination), run.after[destination]);
    assert.deepEqual(await run.resume(), { status: 'partial', saved: [destination], pending: [source] });
    assert.deepEqual(run.puts(), [destination, source]);
  });

  await t.test('a lost success leaves source untouched until replay proves the exact destination bytes', async () => {
    const run = await scenario();
    run.intercept((file, bytes) => {
      if (file !== destination) return;
      run.set(file, bytes);
      throw new Error('Lost response after applying PUT');
    });
    assert.deepEqual(await run.apply(), { status: 'unconfirmed', saved: [], pending: [destination, source] });
    assert.equal(run.read(source), run.before[source]);
    assert.deepEqual(await run.resume(), { status: 'updated', report });
    assert.deepEqual(run.puts(), [destination, source]);
  });

  await t.test('an unknown outcome is retried only while the approved version is in place', async () => {
    const run = await scenario();
    run.intercept(() => { throw new Error('Lost connection before applying PUT'); });
    const uncertain = { status: 'unconfirmed', saved: [], pending: [destination, source] };
    assert.deepEqual(await run.apply(), uncertain);
    assert.deepEqual(await run.resume(), uncertain);
    const inspection = await inspectPendingWebDavWrite(root, run.target, run.identity.key);
    assert.equal(inspection.status, 'pending');
    assert.equal(inspection.summary.status, 'ready');
    assert.deepEqual(inspection.summary.files, [{ file: destination, state: 'pending' }, { file: source, state: 'pending' }]);
    assert.equal(run.read(source), run.before[source]);
    assert.deepEqual(run.puts(), [destination, destination]);
    const conditions = run.events.filter(({ operation }) => operation === 'PUT').map(({ conditional }) => conditional);
    assert.equal(new Set(conditions).size, 1, 'every attempt uses the approved ETag');
    run.intercept(undefined);
    assert.deepEqual(await resumePendingWebDavWrite(root, run.target, run.identity.key, inspection.revision), { status: 'updated', report });
    assert.equal(run.read(destination), run.after[destination]);
    assert.equal(run.read(source), run.after[source]);
  });

  await t.test('an unknown outcome never overwrites a newer version', async () => {
    const run = await scenario();
    run.intercept(() => { throw new Error('Lost connection before applying PUT'); });
    await run.apply();
    run.set(destination, 'External change\r\n');
    assert.equal((await run.resume()).status, 'unconfirmed');
    assert.equal((await inspectPendingWebDavWrite(root, run.target, run.identity.key)).summary.status, 'conflict');
    assert.equal(run.read(destination), 'External change\r\n');
    assert.deepEqual(run.puts(), [destination]);
  });

  await t.test('a refused first write changes nothing and leaves no pending operation', async () => {
    for (const status of [400, 401, 403, 404, 423, 507]) {
      const run = await scenario();
      run.intercept(() => { throw new DavHttpError(status); });
      const refused = await run.apply();
      assert.equal(refused.status, 'refused', String(status));
      assert.match(refused.message, /todo\.txt.*Nothing was changed/u);
      assert.equal(run.read(source), run.before[source]);
      assert.equal(run.read(destination), run.before[destination]);
      assert.ok(!(await listPendingWebDavWrites(root, run.target)).operations.some(({ requestId }) => requestId === run.identity.key));
    }
    for (const status of [408, 500, 503]) {
      const run = await scenario();
      run.intercept(() => { throw new DavHttpError(status); });
      assert.equal((await run.apply()).status, 'unconfirmed', String(status));
    }
  });

  await t.test('a refused second write stays resumable, also after an earlier version rejected it', async () => {
    for (const status of [403, 423]) {
      const run = await scenario();
      run.intercept((file) => { if (file === source) throw new DavHttpError(status); });
      const partial = await run.apply();
      assert.deepEqual([partial.status, partial.saved, partial.pending], ['partial', [destination], [source]]);
      assert.match(partial.message, /inbox\.txt/u);
      if (status === 403) {
        const key = fileRevision(JSON.stringify([run.target.endpoint, run.target.account, run.identity.key]));
        const receipt = await collectionState(root, 'webdav-write-' + key, false);
        await receipt.save({ ...await receipt.read(), status: 'rejected' });
      }
      const pending = await inspectPendingWebDavWrite(root, run.target, run.identity.key);
      assert.equal(pending.summary.status, 'ready');
      run.intercept(undefined);
      assert.deepEqual(await resumePendingWebDavWrite(root, run.target, run.identity.key, pending.revision), { status: 'updated', report });
      assert.equal(run.read(source), run.after[source]);
      assert.deepEqual(run.puts(), [destination, source, source]);
    }
  });

  await t.test('a conflicting partial write can be dismissed without writing to WebDAV', async () => {
    const run = await scenario();
    run.intercept((file) => { if (file === source) run.set(file, 'External source change\r\n'); });
    assert.equal((await run.apply()).status, 'partial');
    const pending = await inspectPendingWebDavWrite(root, run.target, run.identity.key);
    assert.equal(pending.summary.status, 'conflict');
    const writes = run.puts();
    assert.deepEqual(await dismissPendingWebDavWrite(root, run.target, run.identity.key, 'stale'), { status: 'conflict' });
    assert.deepEqual(await dismissPendingWebDavWrite(root, run.target, run.identity.key, pending.revision), { status: 'dismissed' });
    assert.ok(!(await listPendingWebDavWrites(root, run.target)).operations.some(({ requestId }) => requestId === run.identity.key));
    assert.notEqual((await run.resume()).status, 'updated');
    assert.equal(run.read(source), 'External source change\r\n');
    assert.deepEqual(run.puts(), writes);
  });

  await t.test('a settings revision change cannot replay an earlier approval', async () => {
    const run = await scenario();
    run.intercept((file, bytes) => {
      run.set(file, bytes);
      throw new Error('Lost success response');
    });
    await run.apply();
    const previousApproval = await inspectPendingWebDavWrite(root, run.target, run.identity.key);
    const replaced = { ...run.target, revision: randomUUID() };
    assert.deepEqual(await resumeWebDavWrite(root, replaced, run.identity), { status: 'conflict' });
    assert.deepEqual(await resumePendingWebDavWrite(root, replaced, run.identity.key, previousApproval.revision), { status: 'conflict' });
    assert.deepEqual(run.puts(), [destination]);
    assert.equal(run.read(source), run.before[source]);
    const approved = await inspectPendingWebDavWrite(root, replaced, run.identity.key);
    assert.equal(approved.summary.status, 'ready');
    assert.deepEqual(approved.summary.files, [{ file: destination, state: 'saved' }, { file: source, state: 'pending' }]);
    assert.ok((await listPendingWebDavWrites(root, replaced)).operations.some(({ requestId }) => requestId === run.identity.key));
    run.intercept(undefined);
    assert.deepEqual(await resumePendingWebDavWrite(root, replaced, run.identity.key, approved.revision), { status: 'updated', report });
    assert.deepEqual(await inspectPendingWebDavWrite(root, replaced, run.identity.key), { status: 'completed' });
    assert.ok(!(await listPendingWebDavWrites(root, replaced)).operations.some(({ requestId }) => requestId === run.identity.key));
    assert.deepEqual(run.puts(), [destination, source]);
  });

  await t.test('a recovery preview is invalidated by an external change to a guarded list', async () => {
    const run = await scenario();
    run.intercept((file, bytes) => {
      run.set(file, bytes);
      throw new Error('Lost success response');
    });
    await run.apply();
    const approved = await inspectPendingWebDavWrite(root, run.target, run.identity.key);
    run.set('projects.txt', 'External edit\n');
    assert.deepEqual(await resumePendingWebDavWrite(root, run.target, run.identity.key, approved.revision), { status: 'conflict' });
    const conflicted = await inspectPendingWebDavWrite(root, run.target, run.identity.key);
    assert.equal(conflicted.summary.status, 'conflict');
    assert.deepEqual(conflicted.summary.relatedConflicts, ['projects.txt']);
    assert.equal(run.read(source), run.before[source]);
    assert.deepEqual(run.puts(), [destination]);
  });

  await t.test('an unindexed pending receipt cannot resume a mutation', async () => {
    const run = await scenario();
    run.intercept((file, bytes) => {
      run.set(file, bytes);
      throw new Error('Lost success response');
    });
    const interrupted = await run.apply();
    const approved = await inspectPendingWebDavWrite(root, run.target, run.identity.key);
    const scope = fileRevision(JSON.stringify([run.target.endpoint, run.target.account]));
    const index = await collectionState(root, 'webdav-pending-' + scope, false);
    const existing = await index.read();
    await index.save({ ...existing, requestIds: existing.requestIds.filter((requestId) => requestId !== run.identity.key) });
    assert.deepEqual(await run.resume(), interrupted);
    assert.deepEqual(await resumePendingWebDavWrite(root, run.target, run.identity.key, approved.revision), { status: 'not_found' });
    assert.equal(run.read(source), run.before[source]);
    assert.deepEqual(run.puts(), [destination]);
  });

  await t.test('indexes unique completed occurrence proofs and excludes pending, rejected and other accounts', async () => {
    const proof = { archived: 'archived fixture', next: ['successor fixture'] };
    const interrupted = await scenario({ ...proof, next: ['pending successor fixture'] });
    interrupted.intercept(() => { throw new Error('Connection interrupted'); });
    assert.equal((await interrupted.apply()).status, 'unconfirmed');
    const rejected = await scenario({ ...proof, next: ['rejected successor fixture'] });
    rejected.intercept(() => { throw new DavHttpError(412); });
    assert.equal((await rejected.apply()).status, 'conflict');
    const first = await scenario(proof);
    const duplicate = await scenario(proof);
    assert.equal((await first.apply()).status, 'updated');
    assert.equal((await duplicate.apply()).status, 'updated');
    assert.deepEqual(await savedWebDavOccurrenceProofs(root, first.target, proof.archived), [proof]);
    assert.deepEqual(await savedWebDavOccurrenceProofs(root, { ...first.target, account: 'different' }, proof.archived), []);
  });

  await t.test('rejects unknown private journal versions without writing to WebDAV', async () => {
    const persisted = await scenario();
    persisted.intercept(() => { throw new Error('Connection interrupted'); });
    assert.equal((await persisted.apply()).status, 'unconfirmed');
    const { endpoint, account } = persisted.target;
    const key = fileRevision(JSON.stringify([endpoint, account, persisted.identity.key]));
    const receipt = await collectionState(root, 'webdav-write-' + key, false);
    const futureReceipt = { ...await receipt.read(), version: 2 };
    await receipt.save(futureReceipt);
    await assert.rejects(persisted.resume(), /"version"/u);
    assert.deepEqual(await receipt.read(), futureReceipt);
    assert.deepEqual(persisted.puts(), [destination]);

    const fresh = await scenario();
    const scope = fileRevision(JSON.stringify([endpoint, account]));
    const index = await collectionState(root, 'webdav-pending-' + scope, false);
    const futureIndex = { ...await index.read(), version: 2 };
    await index.save(futureIndex);
    await assert.rejects(fresh.apply(), /"version"/u);
    assert.deepEqual(await index.read(), futureIndex);
    assert.deepEqual(fresh.puts(), []);
    assert.equal(fresh.read(source), fresh.before[source]);
    assert.equal(fresh.read(destination), fresh.before[destination]);
  });
});

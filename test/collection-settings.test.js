import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { readCollectionSettings, writeCollectionSettings } from '../dist/collection-settings-store.js';
import { collectionState } from '../dist/private-collection-state.js';
import { testStorageBase } from '../scripts/test-storage.mjs';

test('WebDAV settings isolate sessions, preserve failed saves and retry retired credentials', async (t) => {
  const fixture = await mkdtemp(join(await testStorageBase(), 'PlainDo WebDAV settings test '));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const root = await realpath(await mkdtemp(join(fixture, 'Collection ')));
  const otherCollection = await realpath(await mkdtemp(join(fixture, 'Other collection ')));
  const privateState = await mkdtemp(join(fixture, 'State '));
  const previous = process.env.PLAINDO_MCP_STATE_DIR;
  process.env.PLAINDO_MCP_STATE_DIR = privateState;
  t.after(() => {
    if (previous === undefined) delete process.env.PLAINDO_MCP_STATE_DIR;
    else process.env.PLAINDO_MCP_STATE_DIR = previous;
  });

  const vault = new Map();
  let writeFails = false;
  let removeFails = false;
  let readFails = false;
  const credentials = {
    async read({ credentialRef }) {
      if (readFails) throw new Error('Locked');
      return vault.get(credentialRef);
    },
    async write({ credentialRef }, password) {
      vault.set(credentialRef, password);
      if (writeFails) throw new Error('Response lost after writing');
    },
    async remove({ credentialRef }) {
      if (removeFails) throw new Error('Locked');
      vault.delete(credentialRef);
    },
  };
  const load = (running) => readCollectionSettings(root, running, credentials);
  const save = (settings, revision, active = () => true) =>
    writeCollectionSettings(root, settings, revision, active, credentials);
  const account = (rememberPassword) => ({
    endpoint: 'https://dav.example.test/gtd/',
    username: 'test-account', password: randomUUID(), rememberPassword,
  });
  const sessionOnly = account(false);
  const secondSession = account(false);
  const first = account(true);
  const replacement = account(true);

  assert.deepEqual(await load(), { revision: null, cleanupPending: false });
  await save(sessionOnly, null);
  let loaded = await load(sessionOnly);
  assert.ok(loaded.settings.password === sessionOnly.password);
  assert.ok((await load(loaded.settings)).settings.password === sessionOnly.password);
  assert.equal((await load()).settings.password, '');
  assert.equal((await readCollectionSettings(otherCollection, sessionOnly, credentials)).settings, undefined);
  await save(secondSession, loaded.revision);
  loaded = await load(sessionOnly);
  assert.equal(loaded.settings.password, '');
  assert.ok((await load(secondSession)).settings.password === secondSession.password);
  assert.equal(vault.size, 0);

  await save(first, loaded.revision);
  loaded = await load();
  assert.ok(loaded.settings.password === first.password);
  const settingsFile = (await readdir(privateState)).find((name) => name.startsWith('collection-settings-'));
  const raw = await readFile(join(privateState, settingsFile), 'utf8');
  for (const { password } of [sessionOnly, secondSession, first]) assert.ok(!raw.includes(password));
  readFails = true;
  assert.equal((await load()).settings.password, '');
  readFails = false;

  writeFails = true;
  await assert.rejects(save(replacement, loaded.revision), /Could not remember the WebDAV password/u);
  assert.equal(vault.size, 1);
  assert.ok((await load()).settings.password === first.password);
  writeFails = false;
  await assert.rejects(save(replacement, loaded.revision, () => false), /expired/u);
  assert.equal(vault.size, 1);
  await save(replacement, loaded.revision);
  assert.equal(vault.size, 1);
  assert.ok((await load()).settings.password === replacement.password);
  await assert.rejects(save(undefined, loaded.revision), /Another client changed/u);

  loaded = await load();
  removeFails = true;
  assert.equal(await save(undefined, loaded.revision), true);
  loaded = await load(replacement);
  assert.equal(loaded.settings, undefined);
  assert.equal(loaded.cleanupPending, true);
  assert.equal(vault.size, 1);
  removeFails = false;
  assert.equal(await save(undefined, loaded.revision), false);
  assert.equal(vault.size, 0);
  assert.equal((await load()).cleanupPending, false);

  const unsupported = await collectionState(otherCollection, 'collection-settings', true);
  await unsupported.save({ version: 2, revision: null, account: null, credentialsToDelete: [] });
  await assert.rejects(readCollectionSettings(otherCollection, undefined, credentials), /"version"/u);
  await assert.rejects(writeCollectionSettings(otherCollection, first, null, () => true, credentials), /"version"/u);
  assert.equal(vault.size, 0);
});

import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';

import { readCalendarSettings, writeCalendarSettings } from '../dist/calendar-settings-store.js';
import { calDavTransport } from '../dist/calendar-transport.js';
import { readLocalState } from '../dist/local-auth.js';
import { testStorageBase } from '../scripts/test-storage.mjs';

const empty = { accounts: [], defaultCalendar: null };
const active = () => true;
const freshKey = () => randomUUID();

test('calendar settings keep credential references, recover failed changes, and retire stored passwords', async (t) => {
  const parent = await testStorageBase();
  const fixture = await mkdtemp(join(parent, 'PlainDo credential test '));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const folder = await realpath(await mkdtemp(join(fixture, 'Collection ')));
  const privateState = await mkdtemp(join(fixture, 'State '));
  const previousDirectory = process.env.PLAINDO_MCP_STATE_DIR;
  process.env.PLAINDO_MCP_STATE_DIR = privateState;
  t.after(() => {
    if (previousDirectory === undefined) delete process.env.PLAINDO_MCP_STATE_DIR;
    else process.env.PLAINDO_MCP_STATE_DIR = previousDirectory;
  });

  const vault = new Map();
  let writeFails = false;
  let removeFails = false;
  let readFails = false;
  let afterCredentialWrite;
  let afterCredentialRemoval;
  const credentials = {
    async read({ credentialRef }) {
      if (readFails) throw new Error('Locked');
      return vault.get(credentialRef);
    },
    async write({ credentialRef }, password) {
      vault.set(credentialRef, password);
      if (writeFails) throw new Error('Response lost after write');
      await afterCredentialWrite?.();
    },
    async remove({ credentialRef }) {
      if (removeFails) throw new Error('Locked');
      vault.delete(credentialRef);
      afterCredentialRemoval?.();
    },
  };
  const load = (running = empty) => readCalendarSettings(folder, running, credentials);
  const save = (accounts, revision, sessionActive = active) =>
    writeCalendarSettings(folder, { ...empty, accounts }, revision, sessionActive, credentials);
  const id = randomBytes(32).toString('hex');
  const account = (password, credentialRef) => {
    const login = { endpoint: 'https://calendar.example.test/', username: 'test-account', password };
    return { id, revision: freshKey(), credentialRef, login, calendars: [
      { url: 'https://calendar.example.test/work/', name: 'Work', access: 'writable', visible: true, mode: 'read-only' },
    ], transport: calDavTransport(login) };
  };

  const first = account(randomUUID(), freshKey());
  const replacement = account(randomUUID(), freshKey());
  const sessionOnly = account(randomUUID());
  await save([sessionOnly], null);
  let loaded = await load();
  assert.equal(loaded.state.accounts[0].calendars[0].mode, 'read-only');
  assert.equal(loaded.state.accounts[0].login.password, '');
  assert.equal(vault.size, 0);
  await save([first], loaded.revision);
  loaded = await load();
  assert.ok(loaded.state.accounts[0].login.password === first.login.password);
  const settingsFile = (await readdir(privateState)).find((name) => name.startsWith('calendar-settings-'));
  const raw = await readFile(join(privateState, settingsFile), 'utf8');
  assert.ok(!raw.includes(first.login.password) && !raw.includes(sessionOnly.login.password));

  readFails = true;
  assert.equal((await load()).state.accounts[0].login.password, '');
  readFails = false;
  writeFails = true;
  await assert.rejects(save([replacement], loaded.revision), /Could not remember the password/u);
  assert.deepEqual([...vault.keys()], [first.credentialRef]);
  assert.ok((await load()).state.accounts[0].login.password === first.login.password);
  writeFails = false;
  await assert.rejects(save([replacement], loaded.revision, () => false), /expired/u);
  await save([replacement], loaded.revision);
  assert.deepEqual([...vault.keys()], [replacement.credentialRef]);
  assert.ok((await load(loaded.state)).state.accounts[0].login.password === replacement.login.password);
  await assert.rejects(save([], loaded.revision), /Another client changed/u);

  loaded = await load();
  removeFails = true;
  assert.equal(await save([sessionOnly], loaded.revision), true);
  loaded = await load();
  assert.equal(loaded.state.accounts[0].login.password, '');
  assert.equal(loaded.cleanupPending, true);
  assert.equal(vault.has(replacement.credentialRef), true);
  removeFails = false;
  assert.equal(await save([sessionOnly], loaded.revision), false);
  assert.equal(vault.size, 0);
  assert.equal((await load()).cleanupPending, false);

  await t.test('expiry during credential write keeps the previous settings and removes the staged key', async () => {
    const before = await load();
    let active = true;
    afterCredentialWrite = () => { active = false; };
    try {
      await assert.rejects(save([first], before.revision, () => active), /expired/u);
      assert.equal((await load()).revision, before.revision);
      assert.equal(vault.size, 0);
    } finally { afterCredentialWrite = undefined; }
  });

  await t.test('a queue write failure after password removal keeps the retry entry without warning', async (t) => {
    await save([first], (await load()).revision);
    let removed = false;
    afterCredentialRemoval = () => { removed = true; };
    const rename = fs.rename;
    const renameMock = t.mock.method(fs, 'rename', async (from, to) => {
      if (removed && to === join(privateState, settingsFile)) throw new Error('Cleanup queue write failed');
      return rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      const cleanupPending = await save([sessionOnly], (await load()).revision);
      assert.equal(vault.size, 0);
      assert.equal(cleanupPending, false);
      assert.equal((await load()).cleanupPending, false);
      const stored = await readLocalState(folder, settingsFile, await readFile(join(privateState, settingsFile), 'utf8'));
      assert.deepEqual(stored.credentialsToDelete, [{ id, credentialRef: first.credentialRef }]);
    } finally {
      afterCredentialRemoval = undefined;
      renameMock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(await save([sessionOnly], (await load()).revision), false);
    assert.equal((await load()).cleanupPending, false);
  });
});

import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after } from 'node:test';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { collectionFiles } from '@plaindo/gtdtxt-core';
import { testStorageBase } from './test-storage.mjs';

export const acceptanceServer = process.env.PLAINDO_TEST_MCP_CANDIDATE_ENTRY ??
  fileURLToPath(new URL('../dist/server.js', import.meta.url));
const examples = new URL('../../GTD.txt%20Protocol/examples/collection/', import.meta.url);
const base = await testStorageBase();
const stateParent = await mkdtemp(join(base, 'gtdtxt test state '));
const localState = join(stateParent, 'private');
after(() => rm(stateParent, { recursive: true, force: true }));

export async function createFixture(t, prefix = 'gtdtxt Greek tests ') {
  const folder = await mkdtemp(join(base, prefix));
  assert.equal(dirname(folder), base);
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

async function dataSnapshot(folder, includeJournal = false) {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true });
  const rows = [];
  for (const entry of entries) {
    const absolute = join(entry.parentPath, entry.name);
    const path = relative(folder, absolute).split(sep).join('/');
    // Stray staging files and unexpected directories still count as collection changes.
    if (!includeJournal && (path === '.gtd' || path === '.gtd/mcp' || /^\.gtd\/mcp\/[0-9a-f-]{36}\.json$/u.test(path))) continue;
    rows.push([path, entry.isDirectory() ? 'directory' : await readFile(absolute)]);
  }
  return new Map(rows);
}

export async function copyExamples(t) {
  const sandbox = await createFixture(t, 'gtdtxt protocol workflows ');
  const folder = join(sandbox, 'collection');
  await cp(examples, folder, { recursive: true });
  const initial = await dataSnapshot(folder);
  const lists = Object.fromEntries(collectionFiles.map((file) => [file, initial.get(file).toString('utf8')]));
  const expectedContents = (expected) => {
    const contents = new Map(initial);
    for (const [file, value] of Object.entries(expected)) contents.set(file, Buffer.from(value, 'utf8'));
    return contents;
  };
  return {
    sandbox, folder, lists,
    text: (path) => readFile(join(folder, path), 'utf8'),
    async checkBytes(expected = {}) {
      assert.deepEqual(await dataSnapshot(folder), expectedContents(expected));
    },
    async scoreFiles(expected = {}, { includeJournal = false } = {}) {
      const contents = expectedContents(expected);
      const actual = await dataSnapshot(folder, includeJournal);
      const paths = [...new Set([...contents.keys(), ...actual.keys()])].sort();
      const mismatches = paths.filter((path) => {
        const value = contents.get(path);
        const saved = actual.get(path);
        return Buffer.isBuffer(value) ? !Buffer.isBuffer(saved) || !value.equals(saved) : value !== saved;
      });
      return { passed: paths.length - mismatches.length, total: paths.length, mismatches };
    },
  };
}

export async function connectToCollection(t, folder, onApproval, nodeOptions = [], state = localState, entry = acceptanceServer) {
  const options = onApproval ? { capabilities: { elicitation: { form: {} } } } : undefined;
  const client = new Client({ name: 'gtdtxt-mcp-test', version: '0.1.0' }, options);
  if (onApproval) client.setRequestHandler('elicitation/create', onApproval);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [...nodeOptions, entry, '--folder', folder, '--timezone', 'Europe/Athens'],
    env: { GTDTXT_STATE_DIR: state },
  });
  t.after(() => client.close());
  await client.connect(transport);
  return client;
}

export async function exitAtListReplacement(folder, name, when, method = 'rename') {
  const preload = join(folder, 'exit-at-replacement.mjs');
  await writeFile(preload, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { basename } from 'node:path';
    const when = ${JSON.stringify(when)};
    const method = ${JSON.stringify(method)} === 'rename' && when === 'after' ? 'link' : ${JSON.stringify(method)};
    const replace = fs[method];
    fs[method] = async (before, after) => {
      const selected = method === 'rename'
        ? basename(before) === ${JSON.stringify(name)} && basename(after) === 'previous'
        : basename(after) === ${JSON.stringify(name)};
      if (!selected) return replace(before, after);
      if (when === 'after' || when === 'displaced') await replace(before, after);
      process.exit(86);
    };
    syncBuiltinESMExports();
  `);
  return ['--import', pathToFileURL(preload).href];
}

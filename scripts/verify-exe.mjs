import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { corePackageNames, coreRelease } from './core-release.mjs';
import { verifyPackagedSettings } from './verify-packaged-settings.mjs';
import { verifyPackagedCapture, verifyPackagedChecklist } from './verify-packaged-write.mjs';
import { testStorageBase } from './test-storage.mjs';

test('the copied executable serves the advertised tools without Node.js on PATH', { timeout: 90_000 }, async (t) => {
  const base = await testStorageBase();
  const temp = await mkdtemp(join(base, 'gtdtxt standalone test '));
  assert.equal(dirname(temp), base);

  const client = new Client({ name: 'gtdtxt-exe-test', version: '0.1.0' }, { capabilities: { elicitation: { form: {} } } });
  try {
    const windows = process.platform === 'win32';
    const platform = process.platform === 'darwin' ? 'macos' : process.platform;
    const filename = windows ? 'plaindo-mcp.exe' : `plaindo-mcp-${platform}-${process.arch}`;
    const executable = join(temp, filename);
    const artifact = process.env.GTDTXT_EXE_UNDER_TEST || fileURLToPath(new URL(`../dist/${filename}`, import.meta.url));
    await copyFile(artifact, executable);
    if (!windows) await chmod(executable, 0o755);

    t.diagnostic('Checking the project and pinned Core license files embedded in the executable');
    const binary = await readFile(executable);
    const projectLicense = await readFile(new URL('../LICENSE', import.meta.url));
    assert.ok(binary.includes('PlainDo-MCP-LICENSE') && projectLicense.length > 0 && binary.includes(projectLicense),
      'The executable must embed the PlainDo-MCP license.');
    for (const name of corePackageNames) {
      const packageRoot = new URL(`../node_modules/@plaindo/${name}/`, import.meta.url);
      const manifest = JSON.parse(await readFile(new URL('package.json', packageRoot), 'utf8'));
      assert.equal(manifest.version, coreRelease.version);
      assert.equal(manifest.license, coreRelease.license);
      const license = await readFile(new URL('LICENSE', packageRoot));
      assert.ok(binary.includes(`${name}-LICENSE`) && license.length > 0 && binary.includes(license),
        `The executable must embed the @plaindo/${name} license.`);
    }

    const env = {
      PATH: temp,
      GTDTXT_STATE_DIR: join(temp, 'trusted-state'),
    };
    if (windows) {
      env.SystemRoot = process.env.SystemRoot;
      env.PATH = join(process.env.SystemRoot, 'System32');
      env.NODE_DEBUG = 'gtdtxt-acl';
      const lookup = spawnSync(join(env.PATH, 'where.exe'), ['node'], { cwd: temp, env });
      assert.ifError(lookup.error);
      assert.equal(lookup.status, 1, 'Node.js should be absent from the executable test PATH.');
    } else {
      const lookup = spawnSync('node', ['--version'], { cwd: temp, env });
      assert.equal(lookup.error?.code, 'ENOENT', 'Node.js should be absent from the executable test PATH.');
    }

    const folder = join(temp, 'Example collection');
    await mkdir(folder);
    const todo = 'Να γράψω σημειώσεις +work @home\r\n';
    await writeFile(join(folder, 'todo.txt'), todo);
    await writeFile(join(folder, 'projects.txt'), 'Finish the project +work\r\n');
    const args = ['--folder', folder, '--timezone', 'UTC'];
    const runner = process.env.GTDTXT_EXE_RUNNER;
    const command = runner || executable;
    const commandArgs = runner ? [executable] : [];

    t.diagnostic('Running the executable collection check');
    const diagnostic = JSON.parse(execFileSync(command, [...commandArgs, 'check', ...args], { cwd: temp, env, encoding: 'utf8', timeout: 30_000 }));
    assert.deepEqual(diagnostic.found, ['todo.txt', 'projects.txt']);
    assert.equal(diagnostic.timezone, 'UTC');

    t.diagnostic('Connecting and checking tool discovery');
    await client.connect(new StdioClientTransport({ command, args: [...commandArgs, ...args], cwd: temp, env }));
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(({ name }) => name).sort(), [
      'add_to_inbox', 'apply_record_lifecycle', 'calendar_availability', 'calendar_connection_help', 'calendar_setup_status', 'check_collection', 'create_checklist', 'delete_record', 'edit_record', 'edit_record_relationships', 'list_calendar_transfers', 'list_calendars', 'list_collection_attachments', 'list_next_actions', 'list_pending_writes', 'list_projects', 'list_tasks', 'mcp_setup_status', 'open_calendar_settings', 'open_mcp_settings', 'organize_record', 'prepare_weekly_review', 'read_collection_file', 'recover_interrupted_file', 'rename_tag', 'resume_pending_write', 'search',
      'set_checklist_item', 'today',
      'transfer_calendar_item',
      'undo_last_change',
      'update_checklist',
      'weekly_review',
      'write_calendar_event',
      'write_collection_file',
    ]);
    assert.ok(tools.every(({ outputSchema }) => outputSchema?.type === 'object'));
    t.diagnostic('Checking the packaged WebDAV and Calendar settings pages');
    await verifyPackagedSettings(client);

    async function call(name, args = {}) {
      const { isError, content, structuredContent } = await client.callTool({ name, arguments: args });
      assert.equal(isError, false);
      assert.deepEqual(JSON.parse(content[0].text), structuredContent);
      return structuredContent;
    }

    assert.deepEqual((await call('check_collection')).found, diagnostic.found);
    assert.equal((await call('list_tasks', { list: 'todo' })).records[0].description, 'Να γράψω σημειώσεις');
    assert.equal((await call('search', { query: 'ΣΗΜΕΙΩΣΕΙΣ' })).records[0].description, 'Να γράψω σημειώσεις');
    assert.equal((await call('list_next_actions', { context: 'home' })).records[0].description, 'Να γράψω σημειώσεις');
    assert.equal((await call('list_projects')).projects[0].hasNextAction, true);
    t.diagnostic('Checking capture approval, decline and retries');
    await verifyPackagedCapture(client, folder);
    t.diagnostic('Checking checklist edits and stale revisions');
    await verifyPackagedChecklist(client, folder);
    assert.equal(await readFile(join(folder, 'todo.txt'), 'utf8'), todo);
  } finally {
    await client.close();
    await rm(temp, { recursive: true, force: true });
  }
});

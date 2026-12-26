import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { unpackExtension } from '@anthropic-ai/mcpb';
import { getMcpConfigForManifest } from '@anthropic-ai/mcpb/node';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { corePackageNames, coreRelease } from './core-release.mjs';
import { verifyPackagedSettings } from './verify-packaged-settings.mjs';
import { verifyPackagedCapture, verifyPackagedChecklist } from './verify-packaged-write.mjs';
import { testStorageBase } from './test-storage.mjs';

const coreLicenseHeadings = new Map([
  ['BSD-3-Clause', /^BSD 3-Clause License\b/u],
  ['MIT', /^MIT License\b/u],
]);

test('the unpacked Claude extension launches with generated configuration', { timeout: 90_000 }, async () => {
  const project = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const archive = process.env.GTDTXT_MCPB_UNDER_TEST ||
    fileURLToPath(new URL(`../dist/${project.name}-${project.version}.mcpb`, import.meta.url));
  const base = await testStorageBase();
  const temp = await mkdtemp(join(base, 'gtdtxt mcpb test '));
  assert.equal(dirname(temp), base);

  try {
    const extensionPath = join(temp, 'Unpacked extension');
    assert.ok(await unpackExtension({ mcpbPath: archive, outputDir: extensionPath, silent: true }));
    const manifest = JSON.parse(await readFile(join(extensionPath, 'manifest.json'), 'utf8'));
    const sourceManifest = JSON.parse(await readFile(new URL('../mcpb/manifest.json', import.meta.url), 'utf8'));
    assert.deepEqual(manifest, sourceManifest);
    assert.equal(manifest.license, 'MIT');
    assert.equal(project.license, manifest.license);
    const rootLicense = await readFile(new URL('../LICENSE', import.meta.url));
    assert.deepEqual(await readFile(join(extensionPath, 'LICENSE')), rootLicense);
    const coreLicenseHeading = coreLicenseHeadings.get(coreRelease.license);
    assert.ok(coreLicenseHeading, `Unknown Core license: ${coreRelease.license}`);
    for (const name of corePackageNames) {
      const path = join('node_modules', '@plaindo', name);
      const manifest = JSON.parse(await readFile(join(extensionPath, path, 'package.json'), 'utf8'));
      assert.equal(manifest.name, `@plaindo/${name}`);
      assert.equal(manifest.version, coreRelease.version);
      assert.equal(manifest.license, coreRelease.license);
      const license = await readFile(join(extensionPath, path, 'LICENSE'), 'utf8');
      assert.match(license, coreLicenseHeading);
      assert.equal(license, await readFile(new URL(`../${path.replaceAll(sep, '/')}/LICENSE`, import.meta.url), 'utf8'));
    }
    const saxesLicense = await readFile(new URL('../node_modules/@plaindo/dav-core/licenses/saxes-6.0.0.txt', import.meta.url));
    assert.deepEqual(await readFile(join(extensionPath, 'node_modules', 'saxes', 'LICENSE')), saxesLicense);
    assert.match(rootLicense.toString('utf8'), /^MIT License\b/u);
    assert.equal(manifest.user_config.gtd_folder.type, 'directory');
    assert.deepEqual(manifest.compatibility.platforms, ['win32', 'linux', 'darwin']);

    const folder = join(temp, 'Sample collection');
    await mkdir(folder);
    const todo = 'Να γράψω σημειώσεις @home\r\n';
    await writeFile(join(folder, 'todo.txt'), todo);
    const configFor = (userConfig) => getMcpConfigForManifest({
      manifest, extensionPath, systemDirs: {}, userConfig, pathSeparator: sep,
    });
    assert.equal(await configFor({}), undefined);

    for (const [userConfig, timezone] of [
      [{ gtd_folder: folder }, new Intl.DateTimeFormat().resolvedOptions().timeZone],
      [{ gtd_folder: folder, timezone: 'Europe/Athens' }, 'Europe/Athens'],
    ]) {
      const config = await configFor(userConfig);
      assert.equal(config.command, 'node');
      assert.equal(config.args.at(-1), folder);

      const client = new Client({ name: 'plaindo-mcpb-test', version: '0.1.0' }, { capabilities: { elicitation: { form: {} } } });
      const transport = new StdioClientTransport({
        command: process.execPath, args: config.args, env: { ...config.env, GTDTXT_STATE_DIR: join(temp, 'trusted-state') }, cwd: temp,
      });
      try {
        await client.connect(transport);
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
        const check = await client.callTool({ name: 'check_collection', arguments: {} });
        assert.equal(check.isError, false);
        assert.equal(check.structuredContent.timezone, timezone);
        assert.deepEqual(check.structuredContent.found, ['todo.txt']);
        const tasks = await client.callTool({ name: 'list_tasks', arguments: { list: 'todo' } });
        assert.equal(tasks.isError, false);
        assert.deepEqual(tasks.structuredContent.records.map(({ description }) => description), ['Να γράψω σημειώσεις']);
        if (userConfig.timezone) {
          await verifyPackagedSettings(client);
          await verifyPackagedCapture(client, folder);
          await verifyPackagedChecklist(client, folder);
        }
      } finally {
        await client.close();
      }
    }

    assert.equal(await readFile(join(folder, 'todo.txt'), 'utf8'), todo);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

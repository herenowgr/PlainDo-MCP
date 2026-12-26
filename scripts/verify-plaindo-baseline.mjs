import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, cp, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { actionViews as sharedActionViews, collectionFiles, readRecords as sharedReadRecords } from '@plaindo/gtdtxt-core';

import { closeRecord, keepDateValue } from '../../PlainDo-app/src/application/recordLifecycle.ts';
import { attachmentPath, fileLinkForPath } from '../../PlainDo-app/src/core/models/attachments.ts';
import { checklistEntries, checklistItems, setChecked, weeklyReviewTemplate } from '../../PlainDo-app/src/core/models/checklists.ts';
import { emptyCollection, readRecords } from '../../PlainDo-app/src/core/models/collection.ts';
import { parseDocument } from '../../PlainDo-app/src/core/parser/parseDocument.ts';
import { actionViews, metadataValues, projectDetails } from '../../PlainDo-app/src/core/rules/nextActions.ts';
import { selectViewRows } from '../../PlainDo-app/src/core/rules/views.ts';
import { serializeDocument } from '../../PlainDo-app/src/core/serializer/serializeDocument.ts';

const fixtures = new URL('../../GTD.txt%20Protocol/examples/collection/', import.meta.url);
const { version: coreVersion } = JSON.parse(await readFile(new URL('../node_modules/@plaindo/gtdtxt-core/package.json', import.meta.url), 'utf8'));
const fixture = (name) => readFile(new URL(name, fixtures), 'utf8');
const fixtureLists = {};
for (const file of collectionFiles) {
  try {
    fixtureLists[file] = await fixture(file);
  } catch (error) {
    if (error.code !== 'ENOENT' || file === 'todo.txt' || file === 'done.txt') throw error;
  }
}
const todo = fixtureLists['todo.txt'];
const baseline = () => ({ ...emptyCollection(), ...fixtureLists });
const today = '2026-12-10';

test('the compiled package and PlainDo entry points agree on records and Next Actions', () => {
  const collection = baseline();
  const appRecords = readRecords(collection);
  const packageRecords = sharedReadRecords(collection);
  assert.deepEqual(collectionFiles, Object.keys(collection));
  assert.deepEqual(packageRecords, appRecords);

  for (const date of [today, '2026-12-31', '2027-01-01', '2027-01-16']) {
    assert.deepEqual(sharedActionViews(packageRecords, date).next, actionViews(appRecords, date).next);
  }
});

async function collectionSnapshot(folder) {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true });
  return Promise.all(entries.map(async (entry) => {
    const path = join(entry.parentPath, entry.name);
    const value = entry.isDirectory() ? 'directory' : createHash('sha256').update(await readFile(path)).digest('hex');
    return [relative(folder, path), value];
  })).then((rows) => rows.sort(([a], [b]) => a.localeCompare(b)));
}

test('MCP collection reads preserve the protocol examples and agree with PlainDo', { timeout: 15_000 }, async (t) => {
  const base = resolve(tmpdir());
  const folder = await mkdtemp(join(base, 'gtdtxt contract examples '));
  assert.equal(dirname(folder), base);
  const client = new Client({ name: 'gtdtxt-plaindo-baseline', version: '0.1.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../dist/server.js', import.meta.url)), '--folder', folder, '--timezone', 'UTC'],
  });

  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  async function verifiedResult(name, args) {
    const result = await call(name, args);
    assert.equal(result.isError, false, `${name}: ${JSON.stringify(result.content)}`);
    assert.ok(result.structuredContent, `${name} returns structured content`);
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    return result.structuredContent;
  }

  try {
    await cp(fileURLToPath(fixtures), folder, { recursive: true });
    const original = await collectionSnapshot(folder);
    const entries = await readdir(folder);
    const sources = collectionFiles.filter((file) => entries.includes(file));
    const collection = emptyCollection();
    for (const file of sources) collection[file] = await readFile(join(folder, file), 'utf8');

    await client.connect(transport);
    await t.test('advertises read-only tools and rejects invalid input', async () => {
      const inputs = {
        add_to_inbox: ['request_id', 'text'],
        apply_record_lifecycle: ['action', 'request_id'],
        calendar_availability: ['calendars', 'date', 'end', 'endDate', 'start', 'timezone'],
        calendar_connection_help: [],
        calendar_setup_status: [],
        check_collection: [],
        create_checklist: ['items', 'kind', 'name', 'request_id', 'template'],
        delete_record: ['request_id', 'source'],
        edit_record: ['description', 'external_location', 'fields', 'file_link', 'source'],
        edit_record_relationships: ['after', 'parent', 'request_id', 'source'],
        list_calendar_transfers: [],
        list_calendars: [],
        list_collection_attachments: [],
        list_next_actions: ['context', 'energy', 'max_minutes', 'project', 'today'],
        list_pending_writes: [],
        list_projects: [],
        list_tasks: ['list'],
        mcp_setup_status: [],
        open_calendar_settings: ['provider'],
        open_mcp_settings: ['webdav_url'],
        organize_record: ['after', 'description', 'destination', 'fields', 'parent', 'remove_incompatible', 'request_id', 'source'],
        prepare_weekly_review: ['expected_revision', 'source'],
        read_collection_file: ['path'],
        recover_interrupted_file: ['path'],
        rename_tag: ['change', 'request_id'],
        resume_pending_write: ['dismiss', 'request_id'],
        search: ['context', 'lists', 'project', 'query'],
        set_checklist_item: ['checked', 'expected_revision', 'line', 'path'],
        today: ['calendars', 'date', 'timezone'],
        transfer_calendar_item: ['change', 'preview_only', 'request_id'],
        undo_last_change: ['discard', 'preview_only'],
        update_checklist: ['change', 'expected_revision', 'path'],
        weekly_review: ['path'],
        write_calendar_event: ['change', 'request_id'],
        write_collection_file: ['change'],
      };
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map(({ name }) => name).sort(), Object.keys(inputs));
      for (const tool of tools) {
        assert.equal(tool.annotations.readOnlyHint, !['add_to_inbox', 'apply_record_lifecycle', 'create_checklist', 'delete_record', 'edit_record', 'edit_record_relationships', 'open_calendar_settings', 'open_mcp_settings', 'organize_record', 'prepare_weekly_review', 'recover_interrupted_file', 'rename_tag', 'resume_pending_write', 'set_checklist_item', 'transfer_calendar_item', 'undo_last_change', 'update_checklist', 'write_calendar_event', 'write_collection_file'].includes(tool.name));
        assert.equal(tool.inputSchema.type, 'object');
        assert.deepEqual(Object.keys(tool.inputSchema.properties ?? {}).sort(), inputs[tool.name]);
        assert.equal((await call(tool.name, { unexpected: true })).isError, true);
      }
    });

    await t.test('returns structured results consistent with PlainDo and the fixture lists', async () => {
      const diagnostic = await verifiedResult('check_collection');
      assert.deepEqual(sources, collectionFiles);
      assert.deepEqual(diagnostic.found, sources);
      assert.deepEqual(diagnostic.missing, collectionFiles.filter((file) => !sources.includes(file)));
      assert.deepEqual(diagnostic.unreadable, []);
      assert.equal(diagnostic.folderError, null);

      const records = readRecords(collection);
      for (const file of collectionFiles) {
        const listed = await verifiedResult('list_tasks', { list: file.slice(0, -4) });
        assert.equal(listed.file, file);
        const expected = records.filter((row) => row.file === file).map(({ record }) => record);
        assert.equal(listed.records.length, expected.length);
        for (const [index, record] of expected.entries()) {
          for (const [key, value] of Object.entries(record)) assert.deepEqual(listed.records[index][key], value);
        }
      }

      const search = await verifiedResult('search', { query: 'MARIA', lists: ['waitingfor', 'done'] });
      const matches = selectViewRows(records, { query: 'MARIA', sources: ['waitingfor.txt', 'done.txt'] }, diagnostic.today);
      assert.deepEqual(search.records.map(({ file, description }) => [file, description]),
        matches.map(({ file, record }) => [file, record.description]));

      for (const date of [today, '2026-12-31', '2027-01-01', '2027-01-16']) {
        const actions = await verifiedResult('list_next_actions', { today: date });
        assert.equal(actions.today, date);
        assert.deepEqual(actions.records.map(({ description }) => description), next(collection, date));
      }

      const projects = await verifiedResult('list_projects');
      const views = actionViews(records, projects.today);
      const expected = records.filter(({ file, record }) => file === 'projects.txt' && record.status === 'open')
        .map((row) => {
          const { tag, available, blocked, waiting, needsAttention } = projectDetails(row, records, views);
          return [tag ?? null, available.length + blocked.length, available.length > 0, waiting.length, needsAttention];
        });
      assert.deepEqual(projects.projects.map(({ tag, openActionCount, hasNextAction, waitingForCount, needsAttention }) =>
        [tag, openActionCount, hasNextAction, waitingForCount, needsAttention]), expected);
      assert.deepEqual(await collectionSnapshot(folder), original);
    });

    await t.test('matches the documented availability, malformed metadata, and legacy closures', async () => {
      const { records: tasks } = await verifiedResult('list_tasks', { list: 'todo' });
      const { records: archive } = await verifiedResult('list_tasks', { list: 'done' });
      const task = (description) => tasks.find((record) => record.description === description);
      const archived = (description) => archive.find((record) => record.description === description);
      const unavailable = new Set([
        'Prepare presentation', 'Create slides', 'Rehearse presentation', 'Renew insurance', 'Send photos to guests',
        'Plan the holiday', 'Paint bedroom', 'Move furniture back', 'Send invitations', 'Book the meetup venue',
        'Choose the meetup date', 'Renew permit', 'Check the backup', 'Book the dentist', 'Order the boxes',
        'Print the labels', 'Pack the books', 'Label the boxes', 'Stack the boxes', 'Move house', 'Plan the trip',
        'Book flights', 'Write the first issue',
      ]);
      const { records: actions } = await verifiedResult('list_next_actions', { today });
      const open = tasks.filter(({ status }) => status === 'open');
      assert.deepEqual(open.filter(({ description }) => unavailable.has(description)).map(({ description }) => description).sort(),
        [...unavailable].sort());
      assert.deepEqual(actions.map(({ description }) => description),
        open.filter(({ description }) => !unavailable.has(description)).map(({ description }) => description));

      for (const [description, key, field, values] of [
        ['Plan the holiday', 't', 'startDate', ['2026-12-01', '2026-12-20']],
        ['Book the dentist', 't', 'startDate', ['2027-02-30']],
        ['Renew the parking card', 'due', 'dueDate', ['2026-12-01', '2026-12-20']],
        ['Pay the invoice', 'rec', 'recurrence', ['5b']],
        ['Label the boxes', 'id', 'id', ['t80', 't81']],
      ]) {
        const record = task(description);
        assert.equal(Object.hasOwn(record, field), false);
        assert.deepEqual(record.metadata.filter((entry) => entry.key === key).map(({ value }) => value), values);
      }

      assert.equal(archived('Pay the water bill').closureDate, '2026-12-05');
      assert.equal(archived('Pay the water bill').creationDate, undefined);
      assert.equal(archived('Return the library books').status, 'completed');
      assert.equal(archived('Return the library books').closureDate, undefined);
      assert.equal(archived('Book a photographer').status, 'cancelled');
      assert.equal(archived('Receive venue confirmation').archiveSource, 'waitingfor.txt');
      if (coreVersion !== '0.1.0') assert.equal(archived('Call the venue').originalPriority, 'A');
    });

    await t.test('reads protocol checklists and a linked note without changing the collection', async () => {
      const catalog = await verifiedResult('read_collection_file');
      assert.ok(catalog.checklists.includes('checklists/athens-packing.txt'));
      assert.ok(catalog.templates.includes('checklists/templates/packing.txt'));
      const { files } = await verifiedResult('list_collection_attachments');
      assert.ok(files.some(({ path, kind }) => path === 'files/Tax notes.txt' && kind === 'text'));
      assert.ok(files.some(({ path, kind }) => path === 'files/proposal/brief.pdf' && kind === 'attachment'));

      for (const [path, kind] of [
        ['checklists/athens-packing.txt', 'checklist'],
        ['checklists/templates/packing.txt', 'template'],
      ]) {
        const text = await fixture(path);
        const revision = createHash('sha256').update(text).digest('hex');
        assert.deepEqual(await verifiedResult('read_collection_file', { path }), { path, kind, entries: checklistEntries(text), revision });
      }

      assert.deepEqual(await verifiedResult('read_collection_file', { path: 'weekly-review-template' }), {
        kind: 'template', name: 'Weekly Review', entries: checklistEntries(weeklyReviewTemplate),
      });
      assert.deepEqual(await verifiedResult('read_collection_file', { path: 'file:files/Tax%20notes.txt' }), {
        path: 'files/Tax notes.txt', kind: 'text', text: await fixture('files/Tax%20notes.txt'),
        revision: createHash('sha256').update(await fixture('files/Tax%20notes.txt')).digest('hex'),
      });
      assert.deepEqual(await verifiedResult('read_collection_file', { path: 'file:files/50%off.txt' }), {
        path: 'files/50%off.txt', kind: 'text', text: await fixture('files/50%25off.txt'),
        revision: createHash('sha256').update(await fixture('files/50%25off.txt')).digest('hex'),
      });
      const missing = await call('read_collection_file', { path: 'checklists/rome-packing.txt' });
      assert.equal(missing.isError, true);
      assert.match(missing.content[0].text, /ENOENT/u);
      assert.deepEqual(await collectionSnapshot(folder), original);
    });

    await t.test('sees an external edit in the same session and still leaves files unchanged', async () => {
      const marker = 'Verify MCP contract refresh mcp-contract-probe';
      assert.deepEqual((await verifiedResult('search', { query: marker })).records, []);

      await appendFile(join(folder, 'todo.txt'), `\n${marker}\n`);
      const edited = await collectionSnapshot(folder);
      const updatedSearch = await verifiedResult('search', { query: marker });
      assert.deepEqual(updatedSearch.records.map(({ file, description }) => [file, description]), [['todo.txt', marker]]);
      const updatedTasks = await verifiedResult('list_tasks', { list: 'todo' });
      assert.equal(updatedTasks.records.at(-1).description, marker);
      const updatedActions = await verifiedResult('list_next_actions');
      assert.equal(updatedActions.records.at(-1).description, marker);
      assert.deepEqual(await collectionSnapshot(folder), edited);
    });
  } finally {
    await client.close();
    await rm(folder, { recursive: true, force: true });
  }
});

function item(collection, description, file = 'todo.txt') {
  const row = readRecords(collection).find((row) => row.file === file && row.record.description === description);
  assert.ok(row, `Expected ${description} in ${file}`);
  return row;
}

function close(collection, description, date = today, outcome = 'completed') {
  return closeRecord(collection, item(collection, description), { date, outcome });
}

function next(collection, date = today) {
  return actionViews(readRecords(collection), date).next.map(({ record }) => record.description);
}

test('preserves fixture text and reads archive metadata', () => {
  for (const text of Object.values(fixtureLists)) {
    assert.equal(serializeDocument(parseDocument(text)), text);
  }
  const collection = baseline();
  if (coreVersion === '0.1.0') {
    const venue = readRecords(collection).find(({ raw }) => raw.includes('Call the venue'));
    assert.equal(venue.record.status, 'completed');
    assert.match(venue.raw, /^x \(A\) /u);
  } else {
    const venue = item(collection, 'Call the venue', 'done.txt');
    assert.equal(venue.record.status, 'completed');
    assert.equal(venue.record.priority, 'A');
  }
  assert.deepEqual(metadataValues(item(collection, 'Receive venue confirmation', 'done.txt'), 'from'), ['waitingfor']);
  assert.equal(item(collection, 'Buy spare decorations', 'done.txt').record.status, 'cancelled');
});

test('preserves Next Actions order and unlocks the presentation steps in sequence', () => {
  const collection = baseline();
  const originalNext = [
    'Collect information', 'Water plants', 'Pay rent', 'Pack for Athens',
    'Hang the shelves', 'Pay the gym', 'Read the tax notes', 'Check the coupon',
  ];
  assert.deepEqual(next(collection).filter((description) => originalNext.includes(description)), originalNext);
  const collected = close(collection, 'Collect information');
  assert.ok(next(collected).includes('Create slides'));
  assert.ok(!next(collected).includes('Rehearse presentation'));
  const slides = close(collected, 'Create slides');
  assert.ok(next(slides).includes('Rehearse presentation'));
  const rehearsed = close(slides, 'Rehearse presentation');
  assert.equal(item(rehearsed, 'Prepare presentation').record.status, 'open');
  assert.ok(next(rehearsed).includes('Prepare presentation'));
  assert.equal(item(close(rehearsed, 'Prepare presentation'), 'Prepare presentation', 'done.txt').record.status, 'completed');
});

test('reports missing and cancelled prerequisites and blocks unclear start dates', () => {
  const collection = baseline();
  const { all } = actionViews(readRecords(collection), today);
  const shelves = all.find(({ record }) => record.description === 'Hang the shelves');
  assert.equal(shelves.reason, undefined);
  assert.deepEqual(shelves.missingPrerequisites, ['t40']);
  assert.match(shelves.warning, /Prerequisite no longer exists/u);
  assert.match(all.find(({ record }) => record.description === 'Send photos to guests').reason, /Cancelled prerequisite/u);

  const holiday = item(collection, 'Plan the holiday');
  assert.deepEqual(metadataValues(holiday, 't'), ['2026-12-01', '2026-12-20']);
  for (const date of ['2026-11-30', '2026-12-10', '2026-12-21']) {
    assert.ok(!next(collection, date).includes('Plan the holiday'));
  }
  assert.ok(next(keepDateValue(collection, holiday, 't', 0)).includes('Plan the holiday'));

  const invalidDate = { ...collection, 'todo.txt': `${todo.trimEnd()}\nImpossible start t:2026-02-30\n` };
  assert.match(actionViews(readRecords(invalidDate), today).all.at(-1).reason, /Start date does not exist/u);
});

test('honors future start dates and keeps overdue actions available', () => {
  const collection = baseline();
  assert.ok(!next(collection, '2026-12-31').includes('Renew insurance'));
  assert.ok(next(collection, '2027-01-01').includes('Renew insurance'));
  assert.ok(next(collection, '2027-01-16').includes('Renew insurance'));
  const overdue = selectViewRows(readRecords(collection), { sources: ['todo.txt'], due: 'overdue' }, '2027-01-16');
  assert.ok(overdue.some(({ record }) => record.description === 'Renew insurance'));
});

test('creates recurrence successors on completion and rolls forward from the clamped date', () => {
  const collection = baseline();
  const watered = close(collection, 'Water plants');
  assert.deepEqual(metadataValues(item(watered, 'Water plants'), 't'), ['2026-12-13']);
  const rent = close(collection, 'Pay rent', '2027-01-05');
  assert.deepEqual(metadataValues(item(rent, 'Pay rent'), 'due'), ['2027-02-01']);
  const january = close(collection, 'Pay the gym', '2027-01-31');
  assert.deepEqual(metadataValues(item(january, 'Pay the gym'), 'due'), ['2027-02-28']);
  const february = close(january, 'Pay the gym', '2027-02-28');
  assert.deepEqual(metadataValues(item(february, 'Pay the gym'), 'due'), ['2027-03-28']);
  for (const description of ['Water plants', 'Pay rent', 'Pay the gym']) {
    const cancelled = close(collection, description, today, 'cancelled');
    assert.ok(!readRecords(cancelled).some((row) => row.file === 'todo.txt' && row.record.description === description));
  }
});

test('resolves linked files and keeps checklist state separate from the task', async () => {
  const collection = baseline();
  for (const [description, path] of [
    ['Read the tax notes', 'files/Tax notes.txt'],
    ['Check the coupon', 'files/50%off.txt'],
    ['Pack for Athens', 'checklists/athens-packing.txt'],
  ]) {
    const [value] = metadataValues(item(collection, description), 'file');
    assert.equal(attachmentPath(value), path);
    await fixture(path.replaceAll('%', '%25'));
  }
  assert.equal(fileLinkForPath('files/Tax notes.txt'), 'files/Tax%20notes.txt');
  assert.equal(fileLinkForPath('files/50%off.txt'), 'files/50%25off.txt');

  const text = await fixture('checklists/athens-packing.txt');
  const items = checklistItems(text);
  assert.deepEqual(items.filter(({ checked }) => checked).map(({ text }) => text), ['Passport', 'Phone charger']);
  const toothbrush = items.find(({ text }) => text === 'Toothbrush');
  const checked = setChecked(text, toothbrush.line, true);
  assert.equal(checked, text.replace('Toothbrush', 'x Toothbrush'));
  const allChecked = items.reduce((current, { line }) => setChecked(current, line, true), checked);
  assert.ok(checklistItems(allChecked).every(({ checked }) => checked));
  assert.ok(next(collection).includes('Pack for Athens'));
});

test('combines Greek search, context, project, time, and energy filters', () => {
  const collection = baseline();
  collection['todo.txt'] += '\nΚλείσε εισιτήρια +athens_trip @home @low_energy est:15m\n' +
    'Κλείσε ξενοδοχείο +athens_trip @home @low_energy est:1h\n';
  const rows = selectViewRows(readRecords(collection), {
    availableOnly: true, query: 'ΚΛΕΙΣΕ', context: 'home', project: 'athens_trip',
    maxEstimate: 15, energy: 'low_energy',
  }, today);
  assert.deepEqual(rows.map(({ record }) => record.description), ['Κλείσε εισιτήρια']);
});

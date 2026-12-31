import { randomUUID } from 'node:crypto';
import { collectionRoot } from './verified-files.js';

import { acceptedContent } from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';
import { collectionFiles, FieldError, indexIdentities, parseDocument, readRecords, saveRecord } from '@plaindo/gtdtxt-core';
import type { Collection } from '@plaindo/gtdtxt-core';
import { z } from 'zod';

import { requestApproval } from './approval.js';

import { applyCollectionWrite, collectionPreview } from './collection-write.js';
import { archivePrerequisiteId, prerequisiteTarget, readSelectedRecord, RecordSelectionError, recordSource, relationshipTarget } from './record-write-input.js';
import { fileRevision } from './replace-local-file.js';
import { loadTaskCollection } from './task-records.js';
import { runWriteJournal, writeIdentity } from './write-journal.js';
import type { JournalResult } from './write-journal.js';
import { toolOutput } from './tool-output.js';

const confirm = z.object({ confirm: z.boolean().describe('Apply the displayed changes to the collection.') });
const input = z.strictObject({
  request_id: z.uuid().describe('Reuse the same UUID to retry this operation.'),
  source: recordSource.describe('The open record to edit, from a recent read.'),
  parent: relationshipTarget.nullable().optional().describe('Set a parent, pass null to clear it, or omit to keep it.'),
  after: z.array(prerequisiteTarget).optional().describe('Replace all prerequisites, pass [] to clear them, or omit to keep them.'),
}).refine(({ parent, after }) => parent !== undefined || after !== undefined, 'Supply parent or after.');

class RelationshipError extends Error {
  constructor(readonly field: 'parent' | 'after', readonly code: string, message: string) { super(message); }
}

function prepare(before: Collection, { source, parent, after }: Omit<z.infer<typeof input>, 'request_id'>) {
  const row = readSelectedRecord(before, source);
  if (row.record.status !== 'open') throw new RecordSelectionError('INVALID_SOURCE', 'Select an open record.');
  const identities = indexIdentities(readRecords(before));
  function target(value: z.infer<typeof prerequisiteTarget>, field: 'parent' | 'after') {
    const referenced = 'id' in value ? identities.resolve(value.id) : readSelectedRecord(before, value);
    if (!referenced && 'id' in value && !identities.has(value.id)) {
      throw new RelationshipError(field, 'RELATIONSHIP_TARGET_MISSING', 'No record has the selected ID.');
    }
    if (!referenced || identities.issue(referenced)) {
      throw new RelationshipError(field, 'RELATIONSHIP_TARGET_AMBIGUOUS', 'The selected target has an ambiguous ID.');
    }
    if (referenced.file === row.file && referenced.line === row.line) {
      throw new FieldError(field, 'An item cannot refer to itself.');
    }
    if (field === 'parent' && (row.file !== 'todo.txt' || referenced.file !== 'todo.txt' || referenced.record.status !== 'open')) {
      throw new FieldError(field, 'Choose an open action as the parent of an open action in todo.txt.');
    }
    if (field === 'after' && (row.file !== 'todo.txt' && row.file !== 'projects.txt' ||
        referenced.file !== 'todo.txt' && referenced.file !== 'projects.txt' && referenced.file !== 'done.txt')) {
      throw new FieldError(field, 'Choose an action or project prerequisite for an action or project.');
    }
    if ('id' in value) return value;
    return referenced.file === 'done.txt' ? archivePrerequisiteId(before, referenced) : referenced;
  }
  const next = saveRecord(before, {
    source: row, destination: row.file, raw: row.raw,
    links: { parent: parent == null ? parent : target(parent, 'parent'), after: after?.map((item) => target(item, 'after')) },
  });
  const order = [...collectionFiles.filter((file) => file !== row.file), row.file].filter((file) => before[file] !== next[file]);
  return {
    plan: { before, after: next, order },
    report: { status: order.length ? 'updated' : 'unchanged',
      source: { ...source, revision: fileRevision(next[row.file]) },
      record: parseDocument(next[row.file]).lines[row.line].raw, changedFiles: order },
  };
}

function reply(report: Record<string, unknown>, isError = false) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(report) }], structuredContent: report, isError };
}

function writeResult(result: JournalResult) {
  if (result.status === 'updated') return reply(result.report);
  if (result.status === 'refused') return reply({ code: 'WEBDAV_WRITE_REFUSED', message: result.message }, true);
  if (result.status === 'partial' || result.status === 'unconfirmed') {
    return reply({ code: result.status === 'partial' ? 'PARTIAL_RELATIONSHIP_EDIT' : 'RELATIONSHIP_EDIT_UNCONFIRMED',
      saved: result.saved, pending: result.pending, message: result.message ?? 'Read the affected lists before resolving the unfinished edit.' }, true);
  }
  const code = result.status === 'request_conflict' ? 'REQUEST_ID_CONFLICT' : result.status === 'busy' ? 'RECORD_BUSY' : 'RECORD_CONFLICT';
  return reply({ code, message: 'A list or request ID changed, or another write is pending.' }, true);
}

type Pending = ReturnType<typeof prepare> & {
  fingerprint: string; key: string; root: string; result?: Promise<ReturnType<typeof reply>>;
};

export function registerEditRecordRelationships(server: McpServer, folder: string) {
  const requests = new Map<string, Pending>();
  const tool = 'edit_record_relationships';
  return server.registerTool(tool, {
    description: 'Set, replace or clear the parent or prerequisites of an open GTD.txt record without moving it. Select targets using recent record sources or unique IDs. The user approves all changes, including IDs assigned to targets.',
    inputSchema: input,
    outputSchema: toolOutput.edit_record_relationships,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ request_id, ...command }, ctx) => {
    const identity = writeIdentity(tool, request_id, command);
    try {
      const root = await collectionRoot(folder);
      const recovered = await runWriteJournal(root, identity);
      if (recovered) return writeResult(recovered);
      let request = requests.get(identity.key);
      if (!request) {
        const loaded = await loadTaskCollection(root);
        if (loaded.error !== null) return reply({ code: 'COLLECTION_UNREADABLE', message: loaded.error }, true);
        request = requests.get(identity.key);
        if (!request) {
          request = { ...prepare(loaded.collection, command), key: randomUUID(), root, fingerprint: identity.fingerprint };
          requests.set(identity.key, request);
        }
      }
      if (request.fingerprint !== identity.fingerprint) return writeResult({ status: 'request_conflict' });
      if (request.root !== root) return writeResult({ status: 'conflict' });
      if (request.result) return request.result;
      const { key, plan, report } = request;
      if (!plan.order.length) return reply(report);
      if (!Object.hasOwn(ctx.mcpReq.inputResponses ?? {}, key)) {
        const message = collectionPreview(plan, 'Update this record’s relationships?');
        return requestApproval(server, ctx, key, { message, requestedSchema: confirm });
      }
      request.result = acceptedContent(ctx.mcpReq.inputResponses, key, confirm)?.confirm === true
        ? applyCollectionWrite(root, plan, identity, report).then(writeResult).catch(() => reply({
          code: 'RELATIONSHIP_EDIT_UNCONFIRMED', message: 'Could not confirm the write. Read the affected lists before retrying.',
        }, true))
          .finally(() => requests.delete(identity.key))
        : Promise.resolve(reply({ status: 'declined' }));
      return request.result;
    } catch (error) {
      if (error instanceof FieldError) return reply({ code: 'INVALID_RELATIONSHIP', field: error.field, message: error.message }, true);
      if (error instanceof RelationshipError) return reply({ code: error.code, field: error.field, message: error.message }, true);
      if (error instanceof RecordSelectionError) return reply({ code: error.code, message: error.message }, true);
      const message = error instanceof Error && !(error as NodeJS.ErrnoException).code
        ? error.message : 'Could not prepare the edit. Read the selected lists before retrying.';
      return reply({ code: 'RELATIONSHIP_EDIT_FAILED', message }, true);
    }
  });
}

import { randomUUID } from 'node:crypto';

import { acceptedContent } from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';
import { attachmentPath, collectionFiles, draftRecordLine, editableFiles, FieldError, parseDocument, saveRecord } from '@plaindo/gtdtxt-core';
import type { Collection, CollectionFile } from '@plaindo/gtdtxt-core';
import { z } from 'zod';

import { requestApproval } from './approval.js';

import { collectionDate } from './collection-date.js';
import type { CollectionSelection } from './collection-selection.js';
import { collectionPreview } from './collection-write.js';
import { collectionWriteSession } from './collection-write-session.js';
import type { CollectionWriteApproval } from './collection-write-session.js';
import type { CollectionWrite } from './collection-write.js';
import { archivePrerequisiteId, editorFields, oneLine, prerequisiteTarget, readSelectedRecord, RecordSelectionError, recordFields, recordSource, relationshipTarget } from './record-write-input.js';
import { loadTaskCollection } from './task-records.js';
import { writeIdentity } from './write-journal.js';
import type { JournalResult } from './write-journal.js';
import { toolOutput } from './tool-output.js';

const confirm = z.object({ confirm: z.boolean().describe('Apply the displayed changes to the collection.') });
const input = z.strictObject({
  request_id: z.uuid().describe('Reuse the same UUID to retry this operation.'),
  source: recordSource.optional().describe('Supply a source to move an existing open record. Omit it to create a record.'),
  destination: z.enum(editableFiles),
  description: oneLine.optional(),
  fields: recordFields.optional(),
  parent: relationshipTarget.nullable().optional(),
  after: z.array(prerequisiteTarget).optional(),
  remove_incompatible: z.boolean().optional().describe('Remove incompatible metadata as shown in the approval form.'),
});

type Plan = CollectionWrite & {
  preview: string;
  destination: CollectionFile;
  record: string;
};

class OrganizeError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function reply(report: Record<string, unknown>, isError = false) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(report) }], structuredContent: report, isError };
}

function prepare(before: Collection, args: z.infer<typeof input>, today: string): Plan {
  const { source, destination, fields, parent, after, description } = args;
  const row = source ? readSelectedRecord(before, source) : undefined;
  if (row && (row.file === destination || row.record.status !== 'open')) {
    throw new OrganizeError('INVALID_SOURCE', 'Select an open record and a different destination, or use edit_record for an in-place edit.');
  }
  const title = description ?? row?.record.description;
  if (!title?.trim()) throw new OrganizeError('INVALID_RECORD', 'Supply a description for the new record.');
  const raw = draftRecordLine(row?.raw ?? '', title, editorFields(fields), row ? undefined : today);
  if (fields?.file && parseDocument(raw).lines[0]?.record?.metadata.some(({ key, value }) => key === 'file' && !attachmentPath(value))) {
    throw new FieldError('file', 'Use collection-relative file links.');
  }

  const target = (item: z.infer<typeof prerequisiteTarget>) => {
    if ('id' in item) return item;
    const related = readSelectedRecord(before, item);
    return related.file === 'done.txt' ? archivePrerequisiteId(before, related) : related;
  };
  const next = saveRecord(before, {
    destination, raw, source: row, removeIncompatible: args.remove_incompatible,
    links: { parent: parent == null ? parent : target(parent), after: after?.map(target) },
  });
  const record = parseDocument(next[destination]).lines.at(-1)?.raw;
  if (!record) throw new OrganizeError('INVALID_RECORD', 'Could not prepare the destination record.');
  const originalIds = row?.record.metadata.filter(({ key }) => key === 'id').map(({ value }) => value) ?? [];
  const pendingLink = row && (parent !== undefined || after !== undefined);
  const withoutLinks = (line: string) => line.replace(/\s+(?:parent|after):\S+/gu, '');
  if (parseDocument(before[destination]).lines.some((item) => item.raw === record ||
      (pendingLink && withoutLinks(item.raw) === withoutLinks(record)) ||
      item.record?.metadata.some(({ key, value }) => key === 'id' && originalIds.includes(value)))) {
    throw new OrganizeError('RECORD_ALREADY_PRESENT', 'The destination already contains a matching record. Review both lists before retrying.');
  }

  const order = [destination, ...collectionFiles.filter((file) => file !== destination && file !== row?.file && before[file] !== next[file])];
  if (row) order.push(row.file);
  const summary = row ? `Move from ${row.file} to ${destination}?` : `Create in ${destination}?`;
  const plan = { before, after: next, order };
  return { ...plan, destination, record, preview: collectionPreview(plan, summary) };
}

function organizationResult(result: JournalResult) {
  if (result.status === 'updated') return reply(result.report);
  if (result.status === 'refused') return reply({ code: 'WEBDAV_WRITE_REFUSED', message: result.message }, true);
  if (result.status === 'partial' || result.status === 'unconfirmed') {
    return reply({ code: result.status === 'partial' ? 'PARTIAL_ORGANIZATION' : 'ORGANIZATION_UNCONFIRMED',
      saved: result.saved, pending: result.pending, message: result.message ?? 'Read the affected lists before resolving the unfinished operation.' }, true);
  }
  const code = result.status === 'request_conflict' ? 'REQUEST_ID_CONFLICT' : result.status === 'busy' ? 'RECORD_BUSY' : 'RECORD_CONFLICT';
  return reply({ code, message: 'A list or request ID changed, or another write is pending.' }, true);
}

type RequestState = { argumentsKey: string; key: string; scope: string; plan: Plan; approval: CollectionWriteApproval; result?: Promise<ReturnType<typeof reply>> };

export function registerOrganizeRecord(server: McpServer, folder: string, formatter: Intl.DateTimeFormat, selection: CollectionSelection) {
  const requests = new Map<string, RequestState>();
  return server.registerTool('organize_record', {
    description: 'Create a record or move an open record from Inbox or another active list into its appropriate GTD.txt list. Use source from a recent read. The user approves the proposed record before any change. Use edit_record for an in-place edit or add_to_inbox for quick capture.',
    inputSchema: input,
    outputSchema: toolOutput.organize_record,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, async (args, ctx) => {
    const { request_id, ...command } = args;
    const argumentsKey = JSON.stringify(command);
    const identity = writeIdentity('organize_record', request_id, command);
    try {
      const session = await collectionWriteSession(selection, folder, identity);
      const recovered = await session.recover();
      if (recovered) return organizationResult(recovered);
      let request = requests.get(args.request_id);
      if (!request) {
        const result = await loadTaskCollection(session.source);
        if (result.error !== null) return reply({ code: 'COLLECTION_UNREADABLE', message: result.error }, true);
        request = requests.get(args.request_id);
        if (!request) {
          const plan = prepare(result.collection, args, collectionDate(formatter).today);
          const approval = await session.prepare(plan, plan.preview);
          request = requests.get(args.request_id) ?? { argumentsKey, scope: session.scope, key: randomUUID(), plan, approval };
          requests.set(args.request_id, request);
        }
      }
      if (request.argumentsKey !== argumentsKey) return reply({ code: 'REQUEST_ID_CONFLICT', message: 'This UUID already identifies another operation.' }, true);
      if (request.scope !== session.scope) return organizationResult({ status: 'conflict' });
      if (request.result) return request.result;
      if (!Object.hasOwn(ctx.mcpReq.inputResponses ?? {}, request.key)) {
        return requestApproval(server, ctx, request.key, { message: request.approval.preview, requestedSchema: confirm });
      }
      const { plan } = request;
      request.result = acceptedContent(ctx.mcpReq.inputResponses, request.key, confirm)?.confirm === true
        ? request.approval.apply({ status: 'organized', destination: plan.destination,
          record: plan.record, changedFiles: plan.order }).then(organizationResult).catch(() => reply({ code: 'ORGANIZATION_UNCONFIRMED',
          message: 'Could not confirm the write. Read the affected lists before retrying.' }, true))
          .finally(() => requests.delete(args.request_id))
        : Promise.resolve(reply({ status: 'declined' }));
      return request.result;
    } catch (error) {
      if (error instanceof FieldError) return reply({ code: 'INVALID_RECORD_ORGANIZATION', field: error.field, message: error.message }, true);
      if (error instanceof OrganizeError || error instanceof RecordSelectionError) return reply({ code: error.code, message: error.message }, true);
      const message = error instanceof Error && !(error as NodeJS.ErrnoException).code
        ? error.message : 'Could not prepare the operation. Read the selected lists before retrying.';
      return reply({ code: 'RECORD_ORGANIZATION_FAILED', message }, true);
    }
  });
}

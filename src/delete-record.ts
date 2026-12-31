import { randomUUID } from 'node:crypto';

import { acceptedContent } from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';
import { collectionFiles, deleteRecord, deletionImpact, parseDocument } from '@plaindo/gtdtxt-core';
import { z } from 'zod';

import { requestApproval } from './approval.js';

import type { CollectionSelection } from './collection-selection.js';
import { collectionPreview } from './collection-write.js';
import { collectionWriteSession } from './collection-write-session.js';
import type { CollectionWriteApproval } from './collection-write-session.js';
import type { CollectionWrite } from './collection-write.js';
import { RecordSelectionError } from './record-write-input.js';
import { fileRevision } from './replace-local-file.js';
import { loadTaskCollection } from './task-records.js';
import { writeIdentity } from './write-journal.js';
import type { JournalResult } from './write-journal.js';
import { toolOutput } from './tool-output.js';

const confirmDelete = z.object({ confirm: z.boolean().describe('Delete the displayed record and remove the displayed references.') });
const sourceSchema = z.strictObject({ file: z.enum(collectionFiles), line: z.int().nonnegative(), revision: z.string().regex(/^[a-f0-9]{64}$/u) });

function reply(report: Record<string, unknown>, isError = false) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(report) }], structuredContent: report, isError };
}

type Deletion = {
  fingerprint: string;
  key: string;
  scope: string;
  plan: CollectionWrite;
  approval: CollectionWriteApproval;
  impact: ReturnType<typeof deletionImpact>;
  result?: Promise<ReturnType<typeof reply>>;
};

function deletionResult(result: JournalResult) {
  if (result.status === 'updated') return reply(result.report);
  if (result.status === 'refused') return reply({ code: 'WEBDAV_WRITE_REFUSED', message: result.message }, true);
  if (result.status === 'partial' || result.status === 'unconfirmed') {
    return reply({ code: result.status === 'partial' ? 'PARTIAL_DELETION' : 'DELETION_UNCONFIRMED',
      saved: result.saved, pending: result.pending, message: result.message ?? 'Read the affected lists before resolving the unfinished deletion.' }, true);
  }
  const code = result.status === 'request_conflict' ? 'REQUEST_ID_CONFLICT' : result.status === 'busy' ? 'RECORD_BUSY' : 'RECORD_CONFLICT';
  return reply({ code, message: 'The collection or request ID changed, or another write is pending.' }, true);
}

export function registerDeleteRecord(server: McpServer, folder: string, collection: CollectionSelection) {
  const requests = new Map<string, Deletion>();
  return server.registerTool('delete_record', {
    description: 'Permanently remove one selected GTD.txt record and its applicable references after user approval. Select the source from a recent record read. To finish a task, use the completion workflow when available.',
    inputSchema: z.strictObject({
      source: sourceSchema.describe('The source from a recent read of the record to delete.'),
      request_id: z.uuid().describe('Reuse the same UUID to retry this deletion.'),
    }),
    outputSchema: toolOutput.delete_record,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, async ({ source, request_id }, ctx) => {
    const fingerprint = JSON.stringify(source);
    const identity = writeIdentity('delete_record', request_id, source);
    try {
      const session = await collectionWriteSession(collection, folder, identity);
      const recovered = await session.recover();
      if (recovered) return deletionResult(recovered);
      let request = requests.get(request_id);
      if (!request) {
        const loaded = await loadTaskCollection(session.source);
        if (loaded.error !== null) return reply({ code: 'COLLECTION_UNREADABLE', message: loaded.error }, true);
        request = requests.get(request_id);
        if (!request) {
          const before = loaded.collection;
          if (fileRevision(before[source.file]) !== source.revision) {
            return reply({ code: 'RECORD_CONFLICT', message: 'The list has changed. Read the selected record again.' }, true);
          }
          const row = parseDocument(before[source.file]).lines[source.line];
          if (!row?.record) return reply({ code: 'INVALID_RECORD', message: 'Select a line containing a record.' }, true);
          const selection = { file: source.file, line: source.line, raw: row.raw };
          const impact = deletionImpact(before, selection);
          const after = deleteRecord(before, selection, true);
          const order = collectionFiles.filter((file) => file !== source.file && before[file] !== after[file]);
          order.push(source.file);
          const plan = { before, after, order };
          const areaLinks = 'areaLinks' in impact ? impact.areaLinks : 0;
          const summary = `Delete one record permanently from ${source.file}?\n\n` +
            `Affected records by link type: ${impact.prerequisites} prerequisite, ${impact.children} child, ${impact.projectLinks} project membership.` +
            (areaLinks ? `\nActive area links: ${areaLinks}. The projects will keep their area references, which will become inactive.` : '');
          const approval = await session.prepare(plan, collectionPreview(plan, summary));
          request = requests.get(request_id) ?? { fingerprint, key: randomUUID(), scope: session.scope, plan, impact, approval };
          requests.set(request_id, request);
        }
      }
      if (request.fingerprint !== fingerprint) return reply({ code: 'REQUEST_ID_CONFLICT', message: 'This UUID already identifies another deletion.' }, true);
      if (request.scope !== session.scope) return deletionResult({ status: 'conflict' });
      if (request.result) return request.result;
      if (!Object.hasOwn(ctx.mcpReq.inputResponses ?? {}, request.key)) {
        return requestApproval(server, ctx, request.key, { message: request.approval.preview, requestedSchema: confirmDelete });
      }
      const { plan, impact } = request;
      request.result = acceptedContent(ctx.mcpReq.inputResponses, request.key, confirmDelete)?.confirm === true
        ? request.approval.apply({ status: 'deleted', impact, changedFiles: plan.order })
          .then(deletionResult).catch(() => reply({ code: 'DELETION_UNCONFIRMED', message: 'Read the affected lists before retrying.' }, true))
          .finally(() => requests.delete(request_id))
        : Promise.resolve(reply({ status: 'declined' }));
      return request.result;
    } catch (error) {
      if (error instanceof RecordSelectionError) return reply({ code: error.code, message: error.message }, true);
      const message = error instanceof Error && !(error as NodeJS.ErrnoException).code
        ? error.message : 'Could not prepare the deletion. Read the selected list before retrying.';
      return reply({ code: 'RECORD_DELETE_FAILED', message }, true);
    }
  });
}

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { acceptedContent } from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';
import { collectionFiles, contextNames, contextsFile, FieldError, isSavedContext, readContexts, renameContextTag,
  saveRecord, updateContextsText } from '@plaindo/gtdtxt-core';
import type { Collection } from '@plaindo/gtdtxt-core';
import { z } from 'zod';

import { requestApproval } from './approval.js';

import { readContextCatalog } from './collection.js';
import type { SelectedCollection, CollectionSelection } from './collection-selection.js';
import { collectionPreview } from './collection-write.js';
import { collectionWriteSession } from './collection-write-session.js';
import type { CollectionWriteApproval } from './collection-write-session.js';
import type { CollectionWrite } from './collection-write.js';
import { readSelectedRecord, RecordSelectionError, recordSource } from './record-write-input.js';
import { readWritableList } from './replace-local-file.js';
import { isProjectTag, loadTaskCollection } from './task-records.js';
import { writeIdentity } from './write-journal.js';
import type { JournalResult } from './write-journal.js';
import { toolOutput } from './tool-output.js';

const confirm = z.object({ confirm: z.boolean().describe('Apply the displayed tag rename.') });
const context = z.string().trim().transform((value) => value.replace(/^@/u, ''))
  .refine(isSavedContext, 'Use one saved context name.');
const projectTag = z.string().trim().transform((value) => value.replace(/^\+/u, ''))
  .refine((value) => /^[^\s\u0000-\u001f\u007f]+$/u.test(value) && isProjectTag(`+${value}`), 'Use one project tag.');
const change = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('context'), from: context, to: context }),
  z.strictObject({ kind: z.literal('project'), source: recordSource, to: projectTag }),
]);

function reply(report: Record<string, unknown>, isError = false) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(report) }], structuredContent: report, isError };
}

function writeResult(result: JournalResult) {
  if (result.status === 'updated') return reply(result.report);
  if (result.status === 'refused') return reply({ code: 'WEBDAV_WRITE_REFUSED', message: result.message }, true);
  if (result.status === 'partial' || result.status === 'unconfirmed') {
    return reply({ code: result.status === 'partial' ? 'PARTIAL_TAG_RENAME' : 'TAG_RENAME_UNCONFIRMED',
      saved: result.saved, pending: result.pending, message: result.message ?? 'Read the affected files before resolving the unfinished rename.' }, true);
  }
  const code = result.status === 'request_conflict' ? 'REQUEST_ID_CONFLICT' : result.status === 'busy' ? 'RECORD_BUSY' : 'RECORD_CONFLICT';
  return reply({ code, message: 'The collection or request ID changed, or another write is pending.' }, true);
}

function planContextRename(before: Collection, catalog: string | null, from: string, to: string): CollectionWrite {
  const contents = catalog?.replace(/^\uFEFF/u, '') ?? '';
  const names = new Set([...readContexts(contents), ...collectionFiles.flatMap((file) => contextNames(before[file]))]);
  if (!names.has(from)) throw new RecordSelectionError('CONTEXT_NOT_FOUND', 'Read the current contexts and choose a saved or in-use context.');
  if (from === to) return { before, after: before, order: [] };
  if (names.has(to)) throw new RecordSelectionError('CONTEXT_ALREADY_EXISTS', 'Choose a context name that is not already in use.');
  const after = renameContextTag(before, from, to);
  const bom = catalog?.startsWith('\uFEFF') ? '\uFEFF' : '';
  return { before, after, order: collectionFiles.filter((file) => before[file] !== after[file]),
    catalog: { before: catalog, after: bom + updateContextsText(contents, [to], new Set([from])) } };
}

function planProjectRename(before: Collection, source: z.infer<typeof recordSource>, to: string) {
  const row = readSelectedRecord(before, source);
  const [from] = row.record.projects;
  if (row.file !== 'projects.txt' || row.record.status !== 'open' || row.record.projects.length !== 1) {
    throw new RecordSelectionError('INVALID_SOURCE', 'Select an open project with one project tag from projects.txt.');
  }
  const raw = row.raw.replace(/\S+/gu, (token) => token === `+${from}` ? `+${to}` : token);
  const after = saveRecord(before, { source: row, destination: row.file, raw });
  const order = [...collectionFiles.filter((file) => file !== 'projects.txt'), 'projects.txt' as const]
    .filter((file) => before[file] !== after[file]);
  return { from, plan: { before, after, order } };
}

async function prepare(source: SelectedCollection, before: Collection, request: z.infer<typeof change>): Promise<{ from: string; plan: CollectionWrite }> {
  if (request.kind === 'project') return planProjectRename(before, request.source, request.to);
  let catalog: string | null;
  if (typeof source === 'string') {
    const snapshot = await readWritableList(join(source, contextsFile));
    catalog = snapshot ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(snapshot.bytes) : null;
  } else {
    const snapshot = await readContextCatalog(source);
    if (snapshot.status === 'unreadable') throw new RecordSelectionError('CONTEXT_CATALOG_UNREADABLE', 'Could not read the WebDAV context catalog.');
    catalog = snapshot.status === 'found' ? snapshot.text : null;
  }
  return { from: request.from, plan: planContextRename(before, catalog, request.from, request.to) };
}

type Pending = Awaited<ReturnType<typeof prepare>> & {
  fingerprint: string; key: string; scope: string; approval: CollectionWriteApproval; result?: Promise<ReturnType<typeof reply>>;
};

export function registerRenameTag(server: McpServer, folder: string, selection: CollectionSelection) {
  const requests = new Map<string, Pending>();
  const tool = 'rename_tag';
  return server.registerTool(tool, {
    description: 'Rename a context throughout the collection or rename an active project tag and update open references. Use the recent source for a project. The user approves the affected file changes before writing.',
    inputSchema: z.strictObject({ request_id: z.uuid().describe('Reuse the same UUID to retry this operation.'), change }),
    outputSchema: toolOutput.rename_tag,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, async ({ request_id, change: command }, ctx) => {
    const identity = writeIdentity(tool, request_id, command);
    try {
      const session = await collectionWriteSession(selection, folder, identity);
      const recovered = await session.recover();
      if (recovered) return writeResult(recovered);
      let request = requests.get(identity.key);
      if (!request) {
        const loaded = await loadTaskCollection(session.source);
        if (loaded.error !== null) return reply({ code: 'COLLECTION_UNREADABLE', message: loaded.error }, true);
        const prepared = await prepare(session.source, loaded.collection, command);
        request = requests.get(identity.key);
        if (!request) {
          const prefix = command.kind === 'context' ? '@' : '+';
          const preview = collectionPreview(prepared.plan, `Rename ${prefix}${prepared.from} to ${prefix}${command.to}?`);
          if (!prepared.plan.order.length && !prepared.plan.catalog) {
            return reply({ status: 'unchanged', kind: command.kind, from: prepared.from, to: command.to, changedFiles: [] });
          }
          const approval = await session.prepare(prepared.plan, preview);
          request = requests.get(identity.key) ?? { ...prepared, key: randomUUID(), scope: session.scope, fingerprint: identity.fingerprint, approval };
          requests.set(identity.key, request);
        }
      }
      if (request.fingerprint !== identity.fingerprint) return writeResult({ status: 'request_conflict' });
      if (request.scope !== session.scope) return writeResult({ status: 'conflict' });
      if (request.result) return request.result;
      const { from, key, plan } = request;
      const changedFiles = plan.catalog ? [...plan.order, contextsFile] : plan.order;
      const { kind, to } = command;
      if (!Object.hasOwn(ctx.mcpReq.inputResponses ?? {}, key)) {
        return requestApproval(server, ctx, key, { message: request.approval.preview, requestedSchema: confirm });
      }
      request.result = acceptedContent(ctx.mcpReq.inputResponses, key, confirm)?.confirm === true
        ? request.approval.apply({ status: 'renamed', kind, from, to, changedFiles }).then(writeResult)
          .catch(() => reply({ code: 'TAG_RENAME_UNCONFIRMED', message: 'Could not confirm the rename. Read the affected files before retrying.' }, true))
          .finally(() => requests.delete(identity.key))
        : Promise.resolve(reply({ status: 'declined' }));
      return request.result;
    } catch (error) {
      if (error instanceof FieldError) return reply({ code: 'INVALID_PROJECT_TAG', field: error.field, message: error.message }, true);
      if (error instanceof RecordSelectionError) return reply({ code: error.code, message: error.message }, true);
      const message = error instanceof Error && !(error as NodeJS.ErrnoException).code
        ? error.message : 'Could not prepare the rename. Read the collection before retrying.';
      return reply({ code: 'TAG_RENAME_FAILED', message }, true);
    }
  });
}

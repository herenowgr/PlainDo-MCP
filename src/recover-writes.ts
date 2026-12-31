import { createHmac, randomBytes } from 'node:crypto';
import { collectionRoot } from './verified-files.js';
import { dirname, join } from 'node:path';

import { acceptedContent } from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';
import { collectionFiles, contextsFile, isChecklistPath } from '@plaindo/gtdtxt-core';
import { z } from 'zod';

import { requestApproval } from './approval.js';

import { inspectPendingWrite, listPendingWrites, resumePendingWrite } from './write-journal.js';
import { acquireCollectionLock } from './collection-lock.js';
import { isLiteralCollectionPath, isNotePath } from './collection-path.js';
import type { CollectionSelection } from './collection-selection.js';
import { inspectInterruptedFile, localStageIsBusy, recoverLocalStage } from './replace-local-file.js';
import { pinDirectory } from './verified-files.js';
import { toolOutput } from './tool-output.js';
import { dismissPendingWebDavWrite, inspectPendingWebDavWrite, listPendingWebDavWrites, resumePendingWebDavWrite } from './webdav-write-journal.js';

const confirm = z.object({ confirm: z.boolean().describe('Resume this exact approved write plan.') });
const confirmDismiss = z.object({ confirm: z.boolean().describe('Keep the current versions and stop tracking this operation.') });
const confirmRestore = z.object({ confirm: z.boolean().describe('Restore the verified original file.') });

function reply(report: Record<string, unknown>, isError = false) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(report) }], structuredContent: report, isError };
}

export function registerWriteRecovery(server: McpServer, folder: string, selection: CollectionSelection) {
  const approvalSecret = randomBytes(32);
  const recover = server.registerTool('recover_interrupted_file', {
    description: 'Restore the verified original file after an interrupted direct write left it missing. Use a collection-relative list, checklist, or note path. Requires approval. Never replaces an existing file.',
    inputSchema: z.strictObject({ path: z.string().refine((path) => path === contextsFile || collectionFiles.some((file) => file === path) ||
      isLiteralCollectionPath(path) && (isChecklistPath(path) || isNotePath(path))) }),
    outputSchema: toolOutput.recover_interrupted_file,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ path }, ctx) => {
    try {
      const root = await collectionRoot(folder);
      const target = join(root, path);
      const verify = await pinDirectory(dirname(target));
      if (await localStageIsBusy(target)) return reply({ code: 'FILE_BUSY', path }, true);
      const revision = await inspectInterruptedFile(target);
      if (!revision) return reply({ code: 'RECOVERABLE_FILE_NOT_FOUND', path }, true);
      const key = createHmac('sha256', approvalSecret).update(JSON.stringify([root, path, revision])).digest('hex');
      if (!Object.hasOwn(ctx.mcpReq.inputResponses ?? {}, key)) {
        return requestApproval(server, ctx, key, {
          message: `Restore the original copy of ${path}? This does not apply the interrupted edit.`, requestedSchema: confirmRestore,
        });
      }
      if (acceptedContent(ctx.mcpReq.inputResponses, key, confirmRestore)?.confirm !== true) return reply({ status: 'declined', path });
      const release = await acquireCollectionLock(root);
      if (!release) return reply({ code: 'FILE_BUSY', path }, true);
      try {
        await verify();
        if (!await recoverLocalStage(target, revision)) return reply({ code: 'FILE_BUSY', path }, true);
        return reply({ status: 'restored', path });
      } finally {
        await release();
      }
    } catch {
      return reply({ code: 'FILE_RECOVERY_CONFLICT', path, message: 'The file or its recovery state could not be verified.' }, true);
    }
  });
  server.registerTool('list_pending_writes', {
    description: 'Find approved writes that are still pending in the configured collection. Shows request IDs, operations, affected files, and whether to resume, wait, or review conflicting changes. Read only.',
    inputSchema: z.strictObject({}),
    outputSchema: toolOutput.list_pending_writes,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => {
    try {
      const root = await collectionRoot(folder);
      const remote = selection.writeTarget();
      if (!remote && typeof selection.source() !== 'string') {
        return reply({ code: 'WEBDAV_RECONNECT_REQUIRED', message: 'Reconnect to the WebDAV collection in MCP settings.' }, true);
      }
      const { operations, unreadable } = remote ? await listPendingWebDavWrites(root, remote) : await listPendingWrites(root);
      return reply({ operations: operations.map((operation) => ({
        ...operation, nextAction: operation.tool === 'calendar_transfer' ? 'review'
          : operation.status === 'ready' ? 'resume' : operation.status === 'busy' ? 'wait' : 'review',
      })), unreadable });
    } catch {
      return reply({ code: 'WRITE_JOURNAL_UNREADABLE', message: 'Could not read the write journal for the configured collection.' }, true);
    }
  });

  server.registerTool('resume_pending_write', {
    description: 'Resume one compatible approved write selected from list_pending_writes. Conflicting files are kept for review. For a WebDAV operation that cannot continue, dismiss keeps every current version and stops tracking it without writing to WebDAV. The user approves the recovery before it writes or changes the journal.',
    inputSchema: z.strictObject({ request_id: z.uuid().describe('Request ID from list_pending_writes.'),
      dismiss: z.boolean().optional().describe('Stop tracking a WebDAV operation instead of resuming it. Files already saved stay saved.') }),
    outputSchema: toolOutput.resume_pending_write,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, async ({ request_id, dismiss }, ctx) => {
    const requestId = request_id.toLowerCase();
    try {
      const root = await collectionRoot(folder);
      const remote = selection.writeTarget();
      if (!remote && typeof selection.source() !== 'string') {
        return reply({ code: 'WEBDAV_RECONNECT_REQUIRED', message: 'Reconnect to the WebDAV collection in MCP settings.' }, true);
      }
      const entry = remote ? await inspectPendingWebDavWrite(root, remote, requestId) : await inspectPendingWrite(root, requestId);
      if (entry.status === 'completed') return reply({ status: 'already_completed', requestId });
      if (entry.status !== 'pending') return reply({ code: 'PENDING_WRITE_NOT_FOUND', requestId }, true);
      const { summary, revision } = entry;
      if (summary.tool === 'calendar_transfer') {
        return reply({ code: 'CALENDAR_TRANSFER_REQUIRED', requestId, message: summary.description, nextAction: 'review' }, true);
      }
      if (dismiss) {
        if (!remote) return reply({ code: 'DISMISS_UNAVAILABLE', requestId, message: 'Only WebDAV operations can be dismissed.' }, true);
        const key = createHmac('sha256', approvalSecret).update(JSON.stringify(['dismiss', root, remote.endpoint, remote.account,
          requestId, revision])).digest('hex');
        if (!Object.hasOwn(ctx.mcpReq.inputResponses ?? {}, key)) {
          const message = [`Stop tracking ${summary.tool} request ${requestId} at ${remote.endpoint}?`,
            'Every file keeps its current version. The remaining writes will not be applied.',
            ...(summary.description ? [summary.description] : []),
            ...summary.files.map(({ file, state }) => `- ${file}: ${state === 'saved' ? 'already saved' : 'not applied'}`),
          ].join('\n');
          return requestApproval(server, ctx, key, { message, requestedSchema: confirmDismiss });
        }
        if (acceptedContent(ctx.mcpReq.inputResponses, key, confirmDismiss)?.confirm !== true) return reply({ status: 'declined', requestId });
        const { status } = await dismissPendingWebDavWrite(root, remote, requestId, revision);
        if (status === 'dismissed') return reply({ status, requestId });
        return reply({ code: status === 'busy' ? 'PENDING_WRITE_BUSY' : status === 'conflict' ? 'PENDING_WRITE_CONFLICT' : 'PENDING_WRITE_NOT_FOUND', requestId }, true);
      }
      if (summary.status !== 'ready') {
        const code = summary.status === 'busy' ? 'PENDING_WRITE_BUSY' : summary.status === 'conflict' ? 'PENDING_WRITE_CONFLICT' : 'PENDING_WRITE_UNREADABLE';
        return reply({ code, ...summary, nextAction: summary.status === 'busy' ? 'wait' : 'review' }, true);
      }

      const key = createHmac('sha256', approvalSecret).update(JSON.stringify([root, remote?.endpoint, remote?.account,
        remote?.revision, requestId, revision, summary.files])).digest('hex');
      if (!Object.hasOwn(ctx.mcpReq.inputResponses ?? {}, key)) {
        const message = [`Resume ${summary.tool} request ${requestId}${remote ? ' at ' + remote.endpoint : ''}?`,
          ...(summary.description ? [summary.description] : []),
          ...summary.files.map(({ file, state }) => `- ${file}: ${state === 'saved' ? 'already saved' : 'write pending'}`),
        ].join('\n');
        return requestApproval(server, ctx, key, { message, requestedSchema: confirm });
      }
      if (acceptedContent(ctx.mcpReq.inputResponses, key, confirm)?.confirm !== true) return reply({ status: 'declined', requestId });

      const result = remote ? await resumePendingWebDavWrite(root, remote, requestId, revision) : await resumePendingWrite(root, requestId, revision);
      if (result.status === 'updated') return reply({ status: 'resumed', requestId, result: result.report });
      if (result.status === 'completed') return reply({ status: 'already_completed', requestId });
      if (result.status === 'not_found') return reply({ code: 'PENDING_WRITE_NOT_FOUND', requestId }, true);
      if (result.status === 'partial' || result.status === 'unconfirmed') {
        return reply({ code: result.status === 'partial' ? 'PENDING_WRITE_PARTIAL' : 'PENDING_WRITE_UNCONFIRMED',
          requestId, saved: result.saved, pending: result.pending, message: result.message ?? 'List pending writes again to review the saved and remaining files.' }, true);
      }
      if (result.status === 'refused') return reply({ code: 'WEBDAV_WRITE_REFUSED', requestId, message: result.message }, true);
      return reply({ code: result.status === 'busy' ? 'PENDING_WRITE_BUSY' : 'PENDING_WRITE_CONFLICT', requestId }, true);
    } catch {
      return reply({ code: 'PENDING_WRITE_UNREADABLE', requestId, message: 'List pending writes again to check the operation before retrying.' }, true);
    }
  });
  return recover;
}

import { randomUUID } from 'node:crypto';
import { collectionRoot } from './verified-files.js';
import { join } from 'node:path';

import { acceptedContent } from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { requestApproval } from './approval.js';
import { collectionDate } from './collection-date.js';
import type { CollectionSelection } from './collection-selection.js';
import { appendInboxRecord, inboxFile } from './inbox-file.js';
import { fileRevision, readWritableList } from './replace-local-file.js';
import { runWriteJournal, writeIdentity } from './write-journal.js';
import type { JournalResult } from './write-journal.js';
import { toolError, toolOutput } from './tool-output.js';
import { webDavCapture } from './webdav-capture.js';

const confirmation = z.object({ confirm: z.boolean().describe('Append the shown record to Inbox.') });
const captureText = z.string().max(4096)
  .refine((value) => !/[\u0000-\u001f\u007f\u2028\u2029]/u.test(value), 'Enter a single line of text.')
  .trim().min(1);

function captureResult(status: 'added' | 'declined' | 'write_failed', record: string) {
  const report = { status, file: inboxFile, record };
  const text = status === 'write_failed'
    ? 'Could not confirm the Inbox write. Read Inbox before making a new capture request.'
    : JSON.stringify(report);
  return { content: [{ type: 'text' as const, text }],
    structuredContent: status === 'write_failed' ? { ...report, code: 'INBOX_WRITE_UNCONFIRMED', message: text } : report,
    isError: status === 'write_failed' };
}

function fromJournal(result: JournalResult) {
  if (result.status === 'updated' && typeof result.report.record === 'string') return captureResult('added', result.report.record);
  if (result.status === 'request_conflict') {
    return toolError('REQUEST_ID_CONFLICT', 'This request_id already identifies a different operation.');
  }
  return captureResult('write_failed', '');
}

type Capture = {
  text: string;
  record: string;
  confirmationKey: string;
  result?: Promise<ReturnType<typeof captureResult>>;
};

function captureRecord(text: string, formatter: Intl.DateTimeFormat) {
  const { today } = collectionDate(formatter);
  const priority = /^\([A-Z]\)\s+/u.exec(text)?.[0];
  return priority ? `${priority.trim()} ${today} ${text.slice(priority.length)}` : `${today} ${text}`;
}

export function registerAddToInbox(server: McpServer, folder: string, formatter: Intl.DateTimeFormat, selection: CollectionSelection) {
  const captures = new Map<string, Capture>();
  const remoteCapture = webDavCapture(server, folder);
  let pendingWrite = Promise.resolve();

  return server.registerTool('add_to_inbox', {
    description: 'Capture one unprocessed item in the active Inbox. The client must collect approval for the exact record and destination before it is written. Reuse the same request_id when retrying an unconfirmed capture.',
    inputSchema: z.strictObject({
      text: captureText.describe('The capture text, on one line. The server adds the creation date.'),
      request_id: z.uuid().describe('A unique UUID for this capture. Use the same UUID if the result is uncertain.'),
    }),
    outputSchema: toolOutput.add_to_inbox,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ text, request_id }, ctx) => {
    if (typeof selection.source() !== 'string') {
      const target = selection.writeTarget();
      if (!target) return toolError('WEBDAV_RECONNECT_REQUIRED', 'Reconnect to the WebDAV collection in MCP settings.');
      return remoteCapture(target, text, captureRecord(text, formatter), request_id, ctx);
    }
    const identity = writeIdentity('add_to_inbox', request_id, text);
    let capture = captures.get(request_id);
    if (capture && capture.text !== text) {
      return toolError('REQUEST_ID_CONFLICT', 'This request_id already identifies a different capture.');
    }
    try {
      const recovered = await runWriteJournal(await collectionRoot(folder), identity);
      if (recovered) return fromJournal(recovered);
    } catch {
      return captureResult('write_failed', capture?.record ?? '');
    }
    if (capture?.result) return capture.result;

    if (!capture) {
      const record = captureRecord(text, formatter);
      capture = { text, record, confirmationKey: randomUUID() };
      captures.set(request_id, capture);
    }

    const { record, confirmationKey } = capture;
    if (!Object.hasOwn(ctx.mcpReq.inputResponses ?? {}, confirmationKey)) {
      return requestApproval(server, ctx, confirmationKey, {
        message: `Append this line to ${inboxFile}?\n\n${record}`,
        requestedSchema: confirmation,
      });
    }

    if (acceptedContent(ctx.mcpReq.inputResponses, confirmationKey, confirmation)?.confirm !== true) {
      capture.result = Promise.resolve(captureResult('declined', record));
      return capture.result;
    }

    capture.result = pendingWrite.then(async () => {
      try {
        const root = await collectionRoot(folder);
        const result = await runWriteJournal(root, identity, async () => {
          const current = await readWritableList(join(root, inboxFile));
          const previous = current ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(current.bytes) : '';
          return { changes: [{ file: inboxFile, before: current ? fileRevision(current.bytes) : null,
            after: appendInboxRecord(previous, record) }], report: { status: 'added', file: inboxFile, record } };
        });
        return result?.status === 'updated' ? captureResult('added', record) : captureResult('write_failed', record);
      } catch {
        return captureResult('write_failed', record);
      }
    }).finally(() => captures.delete(request_id));
    pendingWrite = capture.result.then(() => undefined);
    return capture.result;
  });
}

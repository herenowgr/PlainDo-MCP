import { randomUUID } from 'node:crypto';

import { acceptedContent } from '@modelcontextprotocol/server';
import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import { isStrongEtag } from '@plaindo/dav-core';
import { z } from 'zod';

import { requestApproval } from './approval.js';
import type { WebDavWriteTarget } from './collection-selection.js';
import { refusalReason, refusedWrite } from './dav-write-refusal.js';
import { appendInboxRecord, inboxFile } from './inbox-file.js';
import { collectionState } from './private-collection-state.js';
import { fileRevision } from './replace-local-file.js';
import { toolError } from './tool-output.js';
import { collectionRoot } from './verified-files.js';
import { clearWebDavUndo, rememberWebDavUndo, webDavUndoBlock } from './webdav-undo.js';

const approval = z.object({ confirm: z.boolean().describe('Append the shown record to the selected WebDAV Inbox.') });
const fingerprint = z.string().regex(/^[0-9a-f]{64}$/u);
const receipt = z.strictObject({
  version: z.literal(1), fingerprint, record: z.string(), after: fingerprint, status: z.enum(['pending', 'added', 'rejected']),
  // ETag of the approved Inbox, or null when the capture creates it. Older receipts do not have it.
  etag: z.string().nullable().optional(),
});
type Receipt = z.infer<typeof receipt>;
type ReceiptStore = NonNullable<Awaited<ReturnType<typeof collectionState>>>;

type Plan = {
  target: WebDavWriteTarget;
  key: string;
  fingerprint: string;
  record: string;
  etag: string | null;
  before: string | null;
  expires: number;
};

const approvalLifetime = 5 * 60_000;

function captureResult(status: 'added' | 'declined', record: string) {
  const report = { status, file: inboxFile, record };
  return { content: [{ type: 'text' as const, text: JSON.stringify(report) }], structuredContent: report, isError: false };
}

function conflicted() {
  return toolError('WEBDAV_CAPTURE_CHANGED', 'The WebDAV collection or Inbox changed. Read it again and use a new request_id for a fresh approval.');
}

function unconfirmed() {
  return toolError('WEBDAV_CAPTURE_UNCONFIRMED', 'Could not confirm the WebDAV Inbox write. Retry with the same request_id to check its outcome.');
}

function inboxSnapshot(value: Awaited<ReturnType<WebDavWriteTarget['storage']['get']>>) {
  return { etag: value?.etag ?? null, before: value ? fileRevision(value.bytes) : null };
}

async function sendCapture(root: string, target: WebDavWriteTarget, requestId: string, state: ReceiptStore, pending: Receipt,
  current: Awaited<ReturnType<WebDavWriteTarget['storage']['get']>>) {
  const previous = current ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(current.bytes) : '';
  const after = Buffer.from(appendInboxRecord(previous, pending.record), 'utf8');
  // The conditions below let only one copy of an approved capture succeed.
  if (pending.etag === undefined || pending.etag !== (current?.etag ?? null) || fileRevision(after) !== pending.after) return unconfirmed();
  if (!target.active()) {
    await state.save({ ...pending, status: 'rejected' });
    return conflicted();
  }
  try {
    if (pending.etag) await target.storage.update(inboxFile, after, pending.etag, 'text/plain; charset=utf-8');
    else await target.storage.create(inboxFile, after, 'text/plain; charset=utf-8');
  } catch (error) {
    const status = refusedWrite(error);
    if (status === undefined) throw error;
    const arrived = status === 412 ? await target.storage.get(inboxFile) : undefined;
    if (!arrived || fileRevision(arrived.bytes) !== pending.after) {
      await state.save({ ...pending, status: 'rejected' });
      if (status === 412) return conflicted();
      return toolError('WEBDAV_CAPTURE_DENIED', refusalReason(status, 'the Inbox') + ' Nothing was added. Use a new request_id to try again.');
    }
  }
  const confirmed = await target.storage.get(inboxFile);
  if (!confirmed || fileRevision(confirmed.bytes) !== pending.after) return unconfirmed();
  if (isStrongEtag(confirmed.etag)) {
    await rememberWebDavUndo(root, target, requestId, 'Add to the WebDAV Inbox: ' + pending.record, [{
      file: inboxFile, before: current ? previous : null, after: { hash: pending.after, etag: confirmed.etag! },
    }]);
  }
  await state.save({ ...pending, status: 'added' });
  return captureResult('added', pending.record);
}

export function webDavCapture(server: McpServer, folder: string) {
  const plans = new Map<string, Plan>();

  return async (target: WebDavWriteTarget, text: string, record: string, requestId: string, context: ServerContext) => {
    for (const [id, plan] of plans) if (plan.expires <= Date.now()) plans.delete(id);
    const operation = fileRevision(JSON.stringify([target.endpoint, target.account, text]));
    const label = 'webdav-capture-' + fileRevision(JSON.stringify([target.endpoint, target.account, requestId]));
    const plan = plans.get(requestId);
    if (plan && plan.fingerprint !== operation) return toolError('REQUEST_ID_CONFLICT', 'This request_id identifies another capture.');
    try {
      const root = await collectionRoot(folder);
      const store = await collectionState(root, label, false);
      const existing = await store?.read();
      if (existing !== undefined) {
        const saved = receipt.parse(existing);
        if (saved.fingerprint !== operation) return toolError('REQUEST_ID_CONFLICT', 'This request_id identifies another capture.');
        if (saved.status === 'added') return captureResult('added', saved.record);
        if (saved.status === 'rejected') return conflicted();
        const release = await store?.lock();
        if (!release || !store) return unconfirmed();
        let unlockSettings: Awaited<ReturnType<WebDavWriteTarget['lockSettings']>>;
        try {
          const latest = receipt.parse(await store.read());
          if (latest.status !== 'pending') return latest.status === 'added' ? captureResult('added', latest.record) : conflicted();
          unlockSettings = await target.lockSettings();
          if (!unlockSettings || !target.active()) return unconfirmed();
          const current = await target.storage.get(inboxFile);
          if (!current || fileRevision(current.bytes) !== latest.after) {
            return await sendCapture(root, target, requestId, store, latest, current);
          }
          await store.save({ ...latest, status: 'added' });
          return captureResult('added', latest.record);
        } finally {
          try { await unlockSettings?.(); }
          finally { await release(); }
        }
      }

      if (!plan || plan.target !== target) {
        if (plan) plans.delete(requestId);
        if (!target.active()) return conflicted();
        const current = await target.storage.get(inboxFile);
        const { etag, before } = inboxSnapshot(current);
        if (current && !isStrongEtag(etag ?? undefined)) {
          return toolError('WEBDAV_VERSION_REQUIRED', 'The WebDAV server must provide a strong ETag to update an existing Inbox.');
        }
        if (current) new TextDecoder('utf-8', { fatal: true }).decode(current.bytes);
        const next = { target, key: randomUUID(), fingerprint: operation, record, etag, before, expires: Date.now() + approvalLifetime };
        plans.set(requestId, next);
        const result = requestApproval(server, context, next.key, {
          message: `Append this line to the WebDAV Inbox at ${target.endpoint}?\n\n${record}`,
          requestedSchema: approval,
        });
        if ('isError' in result && result.isError) plans.delete(requestId);
        return result;
      }

      if (!Object.hasOwn(context.mcpReq.inputResponses ?? {}, plan.key)) {
        return requestApproval(server, context, plan.key, {
          message: `Append this line to the WebDAV Inbox at ${target.endpoint}?\n\n${plan.record}`,
          requestedSchema: approval,
        });
      }
      if (acceptedContent(context.mcpReq.inputResponses, plan.key, approval)?.confirm !== true) {
        plans.delete(requestId);
        return captureResult('declined', plan.record);
      }

      const state = await collectionState(root, label, true);
      const unlock = await state?.lock();
      if (!state || !unlock) return toolError('WEBDAV_CAPTURE_BUSY', 'Another client is processing this WebDAV capture. Retry with the same request_id.');
      let unlockSettings: Awaited<ReturnType<WebDavWriteTarget['lockSettings']>>;
      try {
        if (!target.active()) return conflicted();
        const handled = await state.read();
        if (handled !== undefined) {
          const previous = receipt.parse(handled);
          if (previous.fingerprint !== operation) return toolError('REQUEST_ID_CONFLICT', 'This request_id identifies another capture.');
          if (previous.status === 'added') return captureResult('added', previous.record);
          return previous.status === 'rejected' ? conflicted() : unconfirmed();
        }
        unlockSettings = await target.lockSettings();
        if (!unlockSettings || !target.active()) return conflicted();
        const current = await target.storage.get(inboxFile);
        const snapshot = inboxSnapshot(current);
        if (snapshot.before !== plan.before || snapshot.etag !== plan.etag || !target.active()) return conflicted();
        const blocked = await webDavUndoBlock(root, target);
        if (blocked) return toolError('WEBDAV_WRITE_REFUSED', blocked);
        const previous = current ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(current.bytes) : '';
        const pending: Receipt = { version: 1, fingerprint: operation, record: plan.record, etag: plan.etag, status: 'pending',
          after: fileRevision(Buffer.from(appendInboxRecord(previous, plan.record), 'utf8')) };
        await clearWebDavUndo(root, target);
        await state.save(pending);
        return await sendCapture(root, target, requestId, state, pending, current);
      } finally {
        plans.delete(requestId);
        try { await unlockSettings?.(); }
        finally { await unlock(); }
      }
    } catch {
      return unconfirmed();
    }
  };
}

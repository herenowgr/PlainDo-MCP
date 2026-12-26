import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { acceptedContent } from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';
import { changeCalendarEvent, matchesOpenXchangeWrite, readCalendarEvent, sameCalendarData, writeCalendarEvent } from '@plaindo/dav-core/events';
import { collectionFiles, contextsFile } from '@plaindo/gtdtxt-core';
import { z } from 'zod';

import { requestApproval } from './approval.js';
import { calendarEntries } from './calendar-accounts.js';
import type { CalendarState } from './calendar-accounts.js';
import { readCalendarTransfers } from './calendar-transfer-journal.js';
import { acquireCollectionLock } from './collection-lock.js';
import type { CollectionSelection } from './collection-selection.js';
import { collectionState } from './private-collection-state.js';
import { deleteLocalFile, fileRevision, readWritableList, recoverLocalStage, replaceLocalFile } from './replace-local-file.js';
import { toolError } from './tool-output.js';
import { collectionRoot } from './verified-files.js';
import { applyWebDavUndo, discardWebDavUndo, latestWebDavUndo } from './webdav-undo.js';
import { listPendingWebDavWrites } from './webdav-write-journal.js';

const undoStep = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('list'), file: z.enum([...collectionFiles, contextsFile]), before: z.string().nullable(), after: z.string().nullable(),
  }),
  z.strictObject({
    kind: z.literal('event'), calendarId: z.string(), calendar: z.string(), url: z.string(),
    before: z.string().nullable(), after: z.object({ data: z.string(), etag: z.string() }).nullable(),
  }),
]);
const latestSchema = z.strictObject({
  id: z.uuid(), description: z.string(), steps: z.array(undoStep).min(1),
  progress: z.array(z.string().nullable()), attempting: z.boolean(),
});
const undoState = z.strictObject({ version: z.literal(1), latest: latestSchema.nullable() });
type LatestUndo = z.infer<typeof latestSchema>;
export type UndoStep = z.infer<typeof undoStep>;

async function loadLatest(root: string) {
  const store = await collectionState(root, 'latest-undo', false);
  const value = await store?.read();
  return value === undefined ? null : undoState.parse(value).latest;
}

export async function assertUndoAvailable(root: string) {
  const store = await collectionState(root, 'latest-undo', true);
  if (!store) throw new Error('Private undo state is unavailable.');
  const value = await store.read();
  const latest = value === undefined ? null : undoState.parse(value).latest;
  if (latest?.attempting || latest?.progress.length) {
    throw new Error('Finish the interrupted Undo before making another change.');
  }
}

export async function rememberUndo(root: string, id: string, description: string, steps: UndoStep[]) {
  if (!steps.length) return;
  const store = await collectionState(root, 'latest-undo', true);
  if (!store) throw new Error('Private undo state is unavailable.');
  const release = await store.lock();
  if (!release) throw new Error('Another Undo operation is active.');
  try {
    const saved = await store.read();
    const latest = saved === undefined ? null : undoState.parse(saved).latest;
    if (latest?.id === id) return;
    if (latest?.attempting || latest?.progress.length) throw new Error('Finish the interrupted Undo first.');
    await store.save(undoState.parse({ version: 1, latest: { id, description, steps, progress: [], attempting: false } }));
  } finally { await release(); }
}

function describeStep(step: UndoStep) {
  return step.kind === 'list' ? step.file : 'calendar event';
}

function eventTransport(state: CalendarState, step: Extract<UndoStep, { kind: 'event' }>) {
  const entry = calendarEntries(state).find(({ summary, calendar }) =>
    summary.id === step.calendarId && calendar.url === step.calendar && summary.writable && summary.active);
  if (!entry) throw new Error('Reconnect the original writable calendar before undoing this change.');
  return entry.account.transport.events;
}

async function inspectStep(root: string, state: CalendarState, step: UndoStep) {
  if (step.kind === 'list') {
    const path = join(root, step.file);
    const read = () => readWritableList(path);
    const current = await read();
    const revision = current ? fileRevision(current.bytes) : null;
    const desired = step.before === null ? null : fileRevision(step.before);
    return {
      revision, initial: revision === step.after, restored: revision === desired,
      restore: async () => {
        if (step.before === null) {
          if (!current || await deleteLocalFile(path, current, read) !== 'deleted') throw new Error('The task list changed.');
        } else if (await replaceLocalFile(path, current, Buffer.from(step.before), read) !== 'updated') {
          throw new Error('The task list changed.');
        }
      },
    };
  }
  const transport = eventTransport(state, step);
  const current = await readCalendarEvent(transport, step.calendar, step.url);
  const equal = (saved: string, expected: string) => sameCalendarData(saved, expected) || matchesOpenXchangeWrite(saved, expected);
  return {
    revision: current?.etag ?? null,
    initial: step.after === null ? current === null : !!current && current.etag === step.after.etag && equal(current.data, step.after.data),
    restored: step.before === null ? current === null : !!current?.etag && equal(current.data, step.before),
    restore: async () => {
      if (current) await changeCalendarEvent(transport, current, step.before);
      else if (step.before !== null) await writeCalendarEvent(transport, step.calendar, step.url, null, step.before);
    },
  };
}

export async function undoLastChange(root: string, state: CalendarState, latest: LatestUndo, save: () => Promise<void>) {
  for (const [index, step] of latest.steps.entries()) {
    if (step.kind === 'list' && latest.attempting && index === latest.progress.length) {
      if (!await recoverLocalStage(join(root, step.file))) throw new Error('A list write is still being recovered.');
    }
    const current = await inspectStep(root, state, step);
    const completed = index < latest.progress.length;
    const resuming = index === latest.progress.length && latest.attempting;
    if (completed ? !current.restored || current.revision !== latest.progress[index]
      : !current.initial && !(resuming && current.restored)) {
      throw new Error(`The ${describeStep(step)} changed after the original operation. The newer version was kept.`);
    }
  }

  while (latest.progress.length < latest.steps.length) {
    const index = latest.progress.length;
    const step = latest.steps[index];
    for (const [saved, revision] of latest.progress.entries()) {
      const current = await inspectStep(root, state, latest.steps[saved]);
      if (!current.restored || current.revision !== revision) throw new Error('An already restored item changed before Undo finished.');
    }
    const current = await inspectStep(root, state, step);
    if (!current.restored || !latest.attempting) {
      if (!current.initial) throw new Error(`The ${describeStep(step)} changed before Undo could finish.`);
      latest.attempting = true;
      await save();
      try { await current.restore(); }
      catch { /* Verify the restored version even if the operation timed out. */ }
    }
    const verified = await inspectStep(root, state, step);
    if (!verified.restored) throw new Error(`Could not confirm restoration of the ${describeStep(step)}. Retry Undo to check its status.`);
    latest.progress.push(verified.revision);
    latest.attempting = false;
    await save();
  }
}

const approval = z.object({ confirm: z.boolean().describe('Undo the displayed latest operation.') });
const discardApproval = z.object({ confirm: z.boolean().describe('Keep the current versions and forget the displayed operation.') });
const resultSchema = z.object({ status: z.enum(['preview', 'undone', 'declined', 'nothing_to_undo', 'partial', 'discarded']), message: z.string() });

export function registerUndo(server: McpServer, folder: string, state: () => Promise<CalendarState>, selection: CollectionSelection) {
  let prompt: { operationId: string; key: string } | undefined;
  const response = (status: z.infer<typeof resultSchema>['status'], message: string) => {
    const report = { status, message };
    return { content: [{ type: 'text' as const, text: JSON.stringify(report) }], structuredContent: report };
  };
  return server.registerTool('undo_last_change', {
    description: 'Use preview_only to explain the latest supported change without writing. Undo that change after explicit approval. Restore and verify original versions before removing copies created by a transfer. Ask the user to resolve intervening edits. Complete a pending transfer or prior Undo first. For a WebDAV collection, discard forgets the latest change, including an interrupted Undo, and keeps every current version.',
    inputSchema: z.strictObject({ preview_only: z.boolean().optional(),
      discard: z.boolean().optional().describe('Forget the latest WebDAV change without restoring anything.') }), outputSchema: resultSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, async ({ preview_only: previewOnly, discard }, context) => {
    try {
      const root = await collectionRoot(folder);
      if (typeof selection.source() !== 'string') {
        const remote = selection.writeTarget();
        if (!remote) return toolError('WEBDAV_RECONNECT_REQUIRED', 'Reconnect to the WebDAV collection in MCP settings.');
        const latest = await latestWebDavUndo(root, remote);
        if (!latest) return response('nothing_to_undo', 'There is no current change to undo.');
        if (previewOnly) return response('preview', latest.description);
        if (discard) {
          const key = 'discard-' + latest.revision;
          if (!Object.hasOwn(context.mcpReq.inputResponses ?? {}, key)) {
            return requestApproval(server, context, key, { requestedSchema: discardApproval,
              message: `Forget the latest change${latest.partial ? ' and its interrupted Undo' : ''} at ${remote.endpoint}?\n\n`
                + `Every item keeps its current version and this change can no longer be undone.\n\n${latest.description}` });
          }
          if (acceptedContent(context.mcpReq.inputResponses, key, discardApproval)?.confirm !== true) return response('declined', 'Nothing changed.');
          return await discardWebDavUndo(root, remote, latest.revision) ? response('discarded', 'The current versions were kept.')
            : toolError('UNDO_CHANGED', 'The latest change changed after your preview. Review it again.');
        }
        if ((await readCalendarTransfers(root, remote)).some(({ status }) => status !== 'completed')) {
          return toolError('TRANSFER_PENDING', 'Resolve the pending transfer before undoing the latest change.');
        }
        const pending = await listPendingWebDavWrites(root, remote);
        if (pending.operations.length || pending.unreadable.length) {
          return toolError('WRITE_PENDING', 'Resolve pending WebDAV writes before undoing the latest change.');
        }
        if (!prompt || prompt.operationId !== latest.revision) prompt = { operationId: latest.revision, key: randomUUID() };
        if (!Object.hasOwn(context.mcpReq.inputResponses ?? {}, prompt.key)) {
          return requestApproval(server, context, prompt.key, {
            message: `Undo the latest change at ${remote.endpoint}?\n\n${latest.description}`, requestedSchema: approval,
          });
        }
        const key = prompt.key;
        prompt = undefined;
        if (acceptedContent(context.mcpReq.inputResponses, key, approval)?.confirm !== true) return response('declined', 'Undo cancelled.');
        const result = await applyWebDavUndo(root, remote, latest.revision, latest.includesCalendar ? await state() : undefined);
        if (result.status === 'undone' || result.status === 'partial') return response(result.status, result.message);
        return toolError(`UNDO_${result.status.toUpperCase()}`, result.message);
      }
      if (discard) return toolError('DISCARD_UNAVAILABLE', 'Only WebDAV changes can be discarded.');
      const latest = await loadLatest(root);
      if (previewOnly) {
        return latest ? response('preview', latest.description) : response('nothing_to_undo', 'There is no current change to undo.');
      }
      if ((await readCalendarTransfers(root)).some(({ status }) => status !== 'completed')) {
        return toolError('TRANSFER_PENDING', 'Resolve the pending transfer before undoing the latest change.');
      }
      if (!latest) return response('nothing_to_undo', 'There is no current change to undo.');
      if (!prompt || prompt.operationId !== latest.id) prompt = { operationId: latest.id, key: randomUUID() };
      if (!Object.hasOwn(context.mcpReq.inputResponses ?? {}, prompt.key)) {
        return requestApproval(server, context, prompt.key, { message: 'Undo the latest change?\n\n' + latest.description, requestedSchema: approval });
      }
      const key = prompt.key;
      prompt = undefined;
      if (acceptedContent(context.mcpReq.inputResponses, key, approval)?.confirm !== true) return response('declined', 'Undo cancelled.');
      const releaseCollection = latest.steps.some(({ kind }) => kind === 'list') ? await acquireCollectionLock(root) : undefined;
      if (latest.steps.some(({ kind }) => kind === 'list') && !releaseCollection) return toolError('UNDO_BUSY', 'Another collection write is active.');
      try {
        const store = await collectionState(root, 'latest-undo', true);
        const release = await store?.lock();
        if (!release || !store) return toolError('UNDO_BUSY', 'Another confirmation or Undo is in progress.');
        try {
          const current = undoState.parse(await store.read()).latest;
          if (!current || current.id !== latest.id) return toolError('UNDO_CHANGED', 'The latest change changed after your preview. Review it again.');
          try {
            await undoLastChange(root, await state(), current, () => store.save({ version: 1, latest: current }));
            await store.save({ version: 1, latest: null });
            return response('undone', 'The previous state was restored and verified.');
          } catch (error) {
            const message = error instanceof Error ? error.message : 'Undo could not be verified.';
            if (current.progress.length || current.attempting) return response('partial', message);
            return toolError('UNDO_CONFLICT', message);
          }
        } finally { await release(); }
      } finally { await releaseCollection?.(); }
    } catch (error) {
      return toolError('UNDO_UNAVAILABLE', error instanceof Error ? error.message : 'Could not verify the latest change.');
    }
  });
}

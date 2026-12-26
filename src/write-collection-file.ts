import { randomUUID } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';

import { acceptedContent } from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';
import { contextsFile, isSavedContext, readContexts, uniqueContexts, updateContextsText } from '@plaindo/gtdtxt-core';
import { z } from 'zod';

import { requestApproval } from './approval.js';

import { isLiteralCollectionPath, isNotePath } from './collection-path.js';
import { fileRevision, readWritableList, replaceLocalFile } from './replace-local-file.js';
import { loadTaskRecords } from './task-records.js';
import { acquireCollectionLock } from './collection-lock.js';
import { collectionRoot } from './verified-files.js';
import { toolOutput } from './tool-output.js';
import { WindowsAccessError } from './windows-acl.js';

const context = z.string().trim().transform((value) => value.replace(/^@/u, ''))
  .refine((value) => isSavedContext(value) && !value.startsWith('@'), 'Use one saved context name.');
const revision = z.string().regex(/^[a-f0-9]{64}$/u).nullable();
const approval = z.object({ confirm: z.boolean().describe('Apply the displayed file change.') });
const change = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('contexts'), expected_revision: revision, add: z.array(context).optional(), remove: z.array(context).optional() }),
  z.strictObject({ kind: z.literal('note'), expected_revision: revision,
    path: z.string().refine((path) => isLiteralCollectionPath(path) && isNotePath(path), 'Use a supported text note path under files/.'),
    text: z.string(),
  }),
]);

function reply(report: Record<string, unknown>, isError = false) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(report) }], structuredContent: report, isError };
}

async function noteParent(root: string, parent: string, create: boolean) {
  if (parent === root) return;
  if (create && parent === join(root, 'files')) {
    await mkdir(parent).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
  }
  const resolved = await realpath(parent).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' || create || parent !== join(root, 'files')) throw error;
  });
  if (resolved && relative(parent, resolved)) throw new Error('Use a regular files directory.');
}

export function registerWriteCollectionFile(server: McpServer, folder: string) {
  const previews = new Map<string, string>();
  return server.registerTool('write_collection_file', {
    description: 'Add or remove saved contexts, or create or replace a local text note under files/. Supply the revision from read_collection_file or null for a new file. The user approves the proposed change before writing.',
    inputSchema: z.strictObject({ change }),
    outputSchema: toolOutput.write_collection_file,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ change: request }, ctx) => {
    const path = request.kind === 'contexts' ? contextsFile : request.path;
    try {
      const root = await collectionRoot(folder);
      const target = join(root, path);
      const parent = dirname(target);
      async function snapshot() {
        await noteParent(root, parent, false);
        return readWritableList(target);
      }
      const before = await snapshot();
      const currentRevision = before ? fileRevision(before.bytes) : null;
      if (request.expected_revision !== currentRevision) {
        return reply({ code: 'FILE_CONFLICT', message: 'The file changed or already exists. Read it again before retrying.' }, true);
      }
      const current = before ? new TextDecoder('utf-8', { fatal: true }).decode(before.bytes) : '';
      let updated: string;
      let summary: string;
      const removedContexts = new Set<string>();
      if (request.kind === 'contexts') {
        const saved = readContexts(current);
        const add = uniqueContexts(request.add ?? []).filter((name) => !saved.includes(name));
        const remove = new Set((request.remove ?? []).filter((name) => saved.includes(name)));
        for (const name of remove) removedContexts.add(name);
        if (add.some((name) => request.remove?.includes(name)) || request.add?.some((name) => remove.has(name))) {
          return reply({ code: 'INVALID_CONTEXT_CHANGE', message: 'Choose either add or remove for each context.' }, true);
        }
        if (remove.size) {
          const records = await loadTaskRecords(root);
          if (records.error !== null) return reply({ code: 'COLLECTION_UNREADABLE', message: records.error }, true);
          if (records.records.some(({ record }) => record.contexts.some((name) => remove.has(name)))) {
            return reply({ code: 'CONTEXT_IN_USE', message: 'Remove the context from its records before removing it from the catalog.' }, true);
          }
        }
        updated = updateContextsText(current, add, remove);
        summary = [`Update ${contextsFile}?`, ...add.map((name) => `+ @${name}`), ...[...remove].map((name) => `- @${name}`)].join('\n');
      } else {
        updated = request.text;
        summary = `${before ? 'Replace' : 'Create'} ${path}?\n\n${before ? `Before:\n${current}\n\n` : ''}After:\n${updated}`;
      }
      if ((before || request.kind === 'contexts') && updated === current) return reply({ status: 'unchanged', path, revision: currentRevision });

      const fingerprint = fileRevision(JSON.stringify([root, path, currentRevision, updated]));
      let key = previews.get(fingerprint);
      if (!key) {
        key = randomUUID();
        previews.set(fingerprint, key);
      }
      if (!Object.hasOwn(ctx.mcpReq.inputResponses ?? {}, key)) {
        return requestApproval(server, ctx, key, { message: summary, requestedSchema: approval });
      }
      previews.delete(fingerprint);
      if (acceptedContent(ctx.mcpReq.inputResponses, key, approval)?.confirm !== true) return reply({ status: 'declined', path });

      const bom = before?.bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? '\uFEFF' : '';
      const bytes = Buffer.from(bom + updated, 'utf8');
      const release = await acquireCollectionLock(root);
      if (!release) return reply({ code: 'FILE_BUSY', message: 'Another collection write is pending.' }, true);
      let saved;
      try {
        if (request.kind === 'note') await noteParent(root, parent, true);
        const stillUnused = async () => {
          if (!removedContexts.size) return true;
          const records = await loadTaskRecords(root);
          return records.error === null &&
            !records.records.some(({ record }) => record.contexts.some((name) => removedContexts.has(name)));
        };
        saved = await replaceLocalFile(target, before, bytes, snapshot, stillUnused);
      } finally {
        await release();
      }
      if (saved !== 'updated') return reply({ code: saved === 'busy' ? 'FILE_BUSY' : 'FILE_CONFLICT', message: 'Read the file before retrying.' }, true);
      return reply({ status: before ? 'updated' : 'created', path, revision: fileRevision(bytes) });
    } catch (error) {
      if (error instanceof WindowsAccessError) {
        return reply({ code: 'WINDOWS_WRITE_ACCESS_FAILED', path,
          message: `${error.message} Check the collection's Windows permissions and read the file before retrying. Do not bypass the access checks.` }, true);
      }
      return reply({ code: 'COLLECTION_FILE_WRITE_FAILED', message: 'Could not confirm the write. Read the file before retrying.' }, true);
    }
  });
}

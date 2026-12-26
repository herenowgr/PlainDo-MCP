import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';

import { acceptedContent } from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';
import { isStrongEtag } from '@plaindo/dav-core';
import {
  attachmentPath, changeRecordFileLink, collectionFiles, draftRecordLine, editExternalLocations, externalLocationLink,
  FieldError, isTemplatePath, parseDocument, saveRecord,
} from '@plaindo/gtdtxt-core';
import { z } from 'zod';

import { requestApproval } from './approval.js';

import { isLiteralCollectionPath, resolveCollectionEntry } from './collection-path.js';
import type { CollectionSelection } from './collection-selection.js';
import { fileRevision, readWritableList, replaceLocalFile } from './replace-local-file.js';
import { acquireCollectionLock } from './collection-lock.js';
import { refusalReason, refusedWrite } from './dav-write-refusal.js';
import { collectionRoot } from './verified-files.js';
import { editorFields, oneLine, recordFields, recordSource } from './record-write-input.js';
import { loadTaskCollection } from './task-records.js';
import { toolOutput } from './tool-output.js';
import { assertUndoAvailable, rememberUndo } from './undo.js';
import { clearWebDavUndo, rememberWebDavUndo, webDavUndoBlock } from './webdav-undo.js';

const confirmEdit = z.object({ confirm: z.boolean().describe('Apply the displayed record edit.') });

function reply(report: Record<string, unknown>, isError = false) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(report) }], structuredContent: report, isError };
}

function conflict() {
  return reply({ code: 'RECORD_CONFLICT', message: 'The list has changed. Read it again and select the intended record.' }, true);
}

export function registerEditRecord(server: McpServer, folder: string, selection: CollectionSelection) {
  const previews = new Map<string, string>();
  return server.registerTool('edit_record', {
    description: 'Edit an existing open GTD.txt record in its current list. Use source from a recent record read. The user approves the before-and-after preview before the file changes. Use file_link for a collection attachment or checklist. Use external_location for an absolute file or folder path stored as metadata without accessing the target.',
    inputSchema: z.strictObject({
      source: recordSource,
      description: oneLine.optional(),
      fields: recordFields.optional().describe('Changed GTD.txt fields. Separate tags with spaces and supply links as arrays.'),
      file_link: z.strictObject({ action: z.enum(['link', 'unlink']), path: z.string().refine(isLiteralCollectionPath) }).optional(),
      external_location: z.discriminatedUnion('action', [
        z.strictObject({ action: z.literal('link'), path: z.string().min(1).describe('Literal absolute file or folder path.') }),
        z.strictObject({ action: z.literal('unlink'), index: z.int().nonnegative().describe('Index from externalLocations in the selected record.') }),
      ]).optional(),
    }),
    outputSchema: toolOutput.edit_record,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ source, description, fields: changes, file_link, external_location }, ctx) => {
    const { file, line, revision } = source;
    try {
      const active = selection.source();
      const remote = typeof active === 'string' ? undefined : selection.writeTarget();
      if (typeof active !== 'string' && !remote) {
        return reply({ code: 'WEBDAV_RECONNECT_REQUIRED', message: 'Reconnect to the WebDAV collection in MCP settings.' }, true);
      }
      const root = await collectionRoot(folder);
      const path = join(root, file);
      const snapshot = () => readWritableList(path);

      const previous = remote ? undefined : await snapshot();
      const remotePrevious = remote && await remote.storage.get(file);
      const originalBytes = remotePrevious?.bytes ?? previous?.bytes;
      if (!originalBytes || fileRevision(originalBytes) !== revision) return conflict();
      const result = await loadTaskCollection(remote ? active : root);
      if (result.error !== null) return reply({ code: 'COLLECTION_UNREADABLE', message: result.error }, true);
      const { collection } = result;
      if (fileRevision(collection[file]) !== revision) return conflict();
      const original = parseDocument(collection[file]).lines[line];
      if (original?.record?.status !== 'open') return reply({ code: 'INVALID_RECORD', message: 'Select an open record.' }, true);

      if (file_link && changes?.file !== undefined) throw new FieldError('file', 'Choose either file_link or a replacement file list.');
      if (file_link?.action === 'link') {
        const valid = typeof active === 'string'
          ? await resolveCollectionEntry(root, file_link.path).then((resolved) => lstat(resolved))
            .then((entry) => entry.isFile() && entry.nlink === 1).catch(() => false)
          : await active.stat(file_link.path).then((entry) => !!entry && !entry.collection);
        if (isTemplatePath(file_link.path) || !valid) {
          throw new FieldError('file', 'Choose a regular collection file or an existing checklist copy.');
        }
      }
      let raw = draftRecordLine(original.raw, description ?? original.record.description, editorFields(changes));
      if (file_link) raw = changeRecordFileLink(raw, file_link.path, file_link.action);
      if (external_location?.action === 'link') {
        const encoded = externalLocationLink(external_location.path);
        if (encoded === undefined) throw new FieldError('path', 'Use a literal absolute file or folder path.');
        raw = editExternalLocations(raw, [], [encoded]);
      } else if (external_location?.action === 'unlink') {
        const locations = original.record.metadata.filter(({ key }) => key === 'path');
        if (external_location.index >= locations.length) throw new FieldError('path', 'Choose an index from the selected record’s external locations.');
        raw = editExternalLocations(raw, [external_location.index], []);
      }
      if (raw === original.raw) return reply({ status: 'unchanged', source });
      const draft = parseDocument(raw).lines[0]?.record;
      if (file === 'projects.txt' && draft?.projects[0] !== original.record.projects[0]) {
        return reply({ code: 'PROJECT_TAG_CHANGE', message: 'Use rename_tag to change the project tag across the collection.' }, true);
      }
      if (changes?.file !== undefined && draft?.metadata.some(({ key, value }) => key === 'file' && !attachmentPath(value))) {
        return reply({ code: 'INVALID_RECORD_EDIT', field: 'file', message: 'Use collection-relative file links.' }, true);
      }
      const updated = saveRecord(collection, { destination: file, raw, source: { file, line, raw: original.raw } });
      if (collectionFiles.some((other) => other !== file && collection[other] !== updated[other])) {
        return reply({ code: 'MULTI_FILE_EDIT', message: 'This edit would also change another list.' }, true);
      }

      const etag = remotePrevious?.etag;
      if (remote && !isStrongEtag(etag)) {
        return reply({ code: 'WEBDAV_VERSION_REQUIRED', message: 'The WebDAV server must provide a strong ETag to edit this list.' }, true);
      }
      const fingerprint = fileRevision(JSON.stringify([root, remote?.endpoint, remote?.account, remote?.revision, etag,
        file, line, revision, raw, ...(remote ? collectionFiles.map((name) => fileRevision(collection[name])) : [])]));
      let key = previews.get(fingerprint);
      if (!key) {
        key = randomUUID();
        previews.set(fingerprint, key);
      }
      if (!Object.hasOwn(ctx.mcpReq.inputResponses ?? {}, key)) {
        return requestApproval(server, ctx, key, {
          message: `Edit one item in ${file}${remote ? ' at ' + remote.endpoint : ''}?\n\nBefore: ${original.raw}\nAfter: ${raw}`,
          requestedSchema: confirmEdit,
        });
      }
      previews.delete(fingerprint);
      if (acceptedContent(ctx.mcpReq.inputResponses, key, confirmEdit)?.confirm !== true) return reply({ status: 'declined', source });

      const next = Buffer.from(updated[file], 'utf8');
      if (remote && etag) {
        const unlock = await remote.lockSettings();
        if (!unlock) return conflict();
        try {
          const current = await loadTaskCollection(active);
          if (current.error !== null || collectionFiles.some((name) => current.collection[name] !== collection[name]) || !remote.active()) return conflict();
          if (typeof active !== 'string' && file_link?.action === 'link') {
            const entry = await active.stat(file_link.path);
            if (!entry || entry.collection || !remote.active()) return conflict();
          }
          const blocked = await webDavUndoBlock(root, remote);
          if (blocked) return reply({ code: 'WEBDAV_WRITE_REFUSED', message: blocked }, true);
          try {
            await remote.storage.update(file, next, etag, 'text/plain; charset=utf-8');
          } catch (error) {
            const status = refusedWrite(error);
            if (status === 412) return conflict();
            if (status !== undefined) {
              return reply({ code: 'WEBDAV_WRITE_REFUSED', message: refusalReason(status, file) + ' The record was not changed.' }, true);
            }
          }
          await clearWebDavUndo(root, remote);
          const confirmed = await remote.storage.get(file).catch(() => undefined);
          const revision = fileRevision(next);
          if (!confirmed || fileRevision(confirmed.bytes) !== revision) {
            return reply({ code: 'WEBDAV_EDIT_UNCONFIRMED', message: 'Could not confirm the remote edit. Read the list before trying again.' }, true);
          }
          if (isStrongEtag(confirmed.etag)) {
            await rememberWebDavUndo(root, remote, key, `Edit “${original.record.description}” in ${file}.`, [{
              file, before: collection[file], after: { hash: revision, etag: confirmed.etag! },
            }]);
          }
          return reply({ status: 'updated', source: { file, line, revision }, record: raw });
        } finally { await unlock(); }
      }
      if (!previous) return conflict();
      await assertUndoAvailable(root);
      const release = await acquireCollectionLock(root);
      if (!release) return reply({ code: 'RECORD_BUSY', message: 'Another collection write is pending.' }, true);
      let saved;
      try {
        saved = await replaceLocalFile(path, previous, next, snapshot, async () => {
          const current = await loadTaskCollection(root, collectionFiles.filter((other) => other !== file));
          return current.error === null && collectionFiles.every((other) => other === file || current.collection[other] === collection[other]);
        });
        if (saved === 'updated') await rememberUndo(root, key, `Edit “${original.record.description}” in ${file}.`, [{
          kind: 'list', file, before: previous.bytes.toString('utf8'), after: fileRevision(next),
        }]).catch(() => undefined);
      } finally {
        await release();
      }
      if (saved === 'conflict') return conflict();
      if (saved === 'busy') return reply({ code: 'RECORD_BUSY', message: 'A staged write already exists. Read the list before retrying.' }, true);
      return reply({ status: 'updated', source: { file, line, revision: fileRevision(next) }, record: raw });
    } catch (error) {
      if (error instanceof FieldError) return reply({ code: 'INVALID_RECORD_EDIT', field: error.field, message: error.message }, true);
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return conflict();
      return reply({ code: 'RECORD_EDIT_FAILED', message: 'Could not apply the edit. Read the list before retrying.' }, true);
    }
  });
}

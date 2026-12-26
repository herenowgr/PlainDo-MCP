import { readdir } from 'node:fs/promises';

import type { McpServer } from '@modelcontextprotocol/server';
import { DavHttpError } from '@plaindo/dav-core';
import {
  attachmentPath, checklistEntries, contextsFile, isChecklistPath, isTemplatePath,
  metadataValues, normalizeAttachmentPath, readContexts, uniqueContexts, weeklyReviewTemplate,
} from '@plaindo/gtdtxt-core';
import { z } from 'zod';

import { builtInWeeklyReview, checklistRevision } from './checklist-file.js';
import { readContextCatalog } from './collection.js';
import type { SelectedCollection } from './collection-selection.js';
import { isLiteralCollectionPath, isNotePath, isTextPath, resolveCollectionEntry } from './collection-path.js';
import { fileRevision } from './replace-local-file.js';
import { loadTaskRecords } from './task-records.js';
import { collectionRoot, localEntry, readVerifiedFile } from './verified-files.js';
import { toolError, toolOutput } from './tool-output.js';
import { listWebDavDirectory } from './webdav-collection-storage.js';

function fileError(error: unknown): string {
  if (error instanceof DavHttpError) return `HTTP_${error.status}`;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ERR_ENCODING_INVALID_ENCODED_DATA' ? 'INVALID_UTF8' : code ?? 'UNKNOWN';
}

async function discoverChecklists(root: SelectedCollection, directory: string) {
  if (typeof root !== 'string') {
    return (await listWebDavDirectory(root, directory)).filter((entry) => !entry.collection)
      .map((entry) => entry.path).filter(isChecklistPath).sort((a, b) => a.localeCompare(b));
  }
  try {
    const entries = await readdir(await resolveCollectionEntry(root, directory), { withFileTypes: true });
    return entries.filter((entry) => entry.isFile())
      .map((entry) => `${directory}/${entry.name}`)
      .filter(isChecklistPath)
      .sort((a, b) => a.localeCompare(b));
  } catch (error) {
    if (fileError(error) === 'ENOENT') return [];
    throw error;
  }
}

function success(report: Record<string, unknown>) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(report) }], structuredContent: report, isError: false };
}

export function registerCollectionFiles(server: McpServer, selected: () => SelectedCollection) {
  return server.registerTool('read_collection_file', {
    description: 'List contexts, standalone checklists, and templates by omitting the path. Read a checklist, a text note under files/, a linked note, or the built-in Weekly Review template. Binary attachments are reported by reference.',
    inputSchema: z.strictObject({
      path: z.string().min(1).optional().describe('A literal collection-relative path from the results, an encoded link prefixed with file:, or weekly-review-template for the built-in guide.'),
    }),
    outputSchema: toolOutput.read_collection_file,
    annotations: { readOnlyHint: true },
  }, async ({ path }) => {
    const source = selected();
    if (path === builtInWeeklyReview) {
      return success({ kind: 'template', name: 'Weekly Review', entries: checklistEntries(weeklyReviewTemplate) });
    }

    if (path === undefined) {
      const result = await loadTaskRecords(source);
      if (result.error !== null) return toolError('COLLECTION_UNREADABLE', result.error);

      try {
        const root = typeof source === 'string' ? await collectionRoot(source) : source;
        const [catalog, checklists, templates] = await Promise.all([
          readContextCatalog(root), discoverChecklists(root, 'checklists'), discoverChecklists(root, 'checklists/templates'),
        ]);
        if (catalog.status === 'unreadable') return toolError('CONTEXT_CATALOG_UNREADABLE', `Could not read the GTD.txt context catalog (${catalog.reason}).`);

        const savedContexts = catalog.status === 'found' ? readContexts(catalog.text) : [];
        const contexts = uniqueContexts([...savedContexts, ...result.records.flatMap(({ record }) => record.contexts)])
          .sort((a, b) => a.localeCompare(b));
        const catalogRevision = catalog.status === 'found' ? fileRevision(catalog.text) : null;
        return success({ contexts, catalog: contextsFile, savedContexts, catalogRevision, checklists, templates, builtInTemplates: [builtInWeeklyReview] });
      } catch (error) {
        return toolError('COLLECTION_FILES_UNREADABLE', `Could not inspect the GTD.txt collection files (${fileError(error)}).`);
      }
    }

    const localPath = path.startsWith('file:') ? attachmentPath(path.slice('file:'.length)) : normalizeAttachmentPath(path);
    if (!localPath || (typeof source === 'string' && process.platform === 'win32' && localPath.includes(':'))) {
      return toolError('INVALID_COLLECTION_PATH', 'Use a valid collection-relative file: value or a listed checklist path.');
    }

    const checklist = isChecklistPath(localPath);
    if (!checklist && !isNotePath(localPath)) {
      const result = await loadTaskRecords(source);
      if (result.error !== null) return toolError('COLLECTION_UNREADABLE', result.error);
      if (!result.records.some((row) => metadataValues(row, 'file').some((value) => attachmentPath(value) === localPath))) {
        return toolError('ATTACHMENT_NOT_LINKED', 'This file is not linked from a GTD.txt record.');
      }
    }

    try {
      const binary = !checklist && !isTextPath(localPath);
      let bytes: Uint8Array;
      if (typeof source === 'string') {
        const resolved = await resolveCollectionEntry(await collectionRoot(source), localPath);
        if (binary) {
          const entry = await localEntry(resolved);
          if (!entry?.isFile() || entry.nlink !== 1n) return toolError('NOT_A_REGULAR_FILE', 'The collection path does not point to a regular file.');
          return success({ path: localPath, kind: 'attachment' });
        }
        bytes = await readVerifiedFile(resolved);
      } else {
        const entry = await source.stat(localPath);
        if (!entry) throw new DavHttpError(404);
        if (entry.collection) return toolError('NOT_A_REGULAR_FILE', 'The collection path does not point to a regular file.');
        if (binary) return success({ path: localPath, kind: 'attachment' });
        const resource = await source.get(localPath);
        if (!resource) throw new DavHttpError(404);
        bytes = resource.bytes;
      }
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch (error) {
        if (!checklist || fileError(error) !== 'INVALID_UTF8') throw error;
        return { ...toolError('INVALID_UTF8', 'Could not read the checklist contents (INVALID_UTF8).'),
          structuredContent: { code: 'INVALID_UTF8', path: localPath, revision: checklistRevision(bytes) } };
      }
      if (checklist) {
        const entries = checklistEntries(text);
        return success({ path: localPath, kind: isTemplatePath(localPath) ? 'template' : 'checklist', entries, revision: checklistRevision(bytes) });
      }
      return success({ path: localPath, kind: 'text', text, revision: fileRevision(bytes) });
    } catch (error) {
      return toolError('COLLECTION_FILE_UNREADABLE', `Could not read the GTD.txt collection file (${fileError(error)}).`);
    }
  });
}

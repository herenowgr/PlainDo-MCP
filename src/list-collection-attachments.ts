import { lstat, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';

import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { isLiteralCollectionPath, isTextPath, resolveCollectionEntry } from './collection-path.js';
import type { SelectedCollection } from './collection-selection.js';
import { collectionRoot } from './verified-files.js';
import { toolOutput } from './tool-output.js';
import { listWebDavDirectory } from './webdav-collection-storage.js';
import type { WebDavCollectionReader } from './webdav-collection-storage.js';

type Attachment = { path: string; kind: 'text' | 'attachment' };


async function attachmentInventory(root: string): Promise<Attachment[]> {
  const files: Attachment[] = [];
  const pending = ['files'];
  while (pending.length) {
    const path = pending.pop();
    if (path === undefined) break;
    const nativePath = join(root, path);
    const entry = await lstat(nativePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!entry || entry.isSymbolicLink()) continue;
    if (path === 'files' && !entry.isDirectory()) throw new Error('Expected files/ to be a directory.');

    const resolved = await resolveCollectionEntry(root, path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' && error.code !== 'OUTSIDE_COLLECTION') throw error;
    });
    if (!resolved || relative(nativePath, resolved)) continue;
    if (entry.isDirectory()) {
      const entries = await readdir(resolved).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return [];
      });
      for (const name of entries) {
        const child = `${path}/${name}`;
        if (isLiteralCollectionPath(child)) pending.push(child);
      }
    } else if (entry.isFile() && entry.nlink === 1) {
      files.push({ path, kind: isTextPath(path) ? 'text' : 'attachment' });
    }
  }
  return files.sort((left, right) => left.path.localeCompare(right.path));
}

async function webDavAttachments(source: WebDavCollectionReader): Promise<Attachment[]> {
  const files: Attachment[] = [];
  const pending = await listWebDavDirectory(source, 'files');
  const visited = new Set<string>();
  while (pending.length) {
    const entry = pending.pop()!;
    if (visited.has(entry.path)) continue;
    visited.add(entry.path);
    if (entry.collection) {
      for (const child of await source.list(entry.path)) pending.push(child);
    } else files.push({ path: entry.path, kind: isTextPath(entry.path) ? 'text' : 'attachment' });
  }
  return files.sort((left, right) => left.path.localeCompare(right.path));
}

export function registerListCollectionAttachments(server: McpServer, selected: () => SelectedCollection) {
  return server.registerTool('list_collection_attachments', {
    description: 'Find notes and attachments in the active collection files/ directory, including unlinked files. Returns literal relative paths and file kinds without reading file contents. Use a returned path when linking a file to a record.',
    inputSchema: z.strictObject({}),
    outputSchema: toolOutput.list_collection_attachments,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => {
    const source = selected();
    try {
      const files = typeof source === 'string' ? await attachmentInventory(await collectionRoot(source)) : await webDavAttachments(source);
      const report = { directory: 'files', files };
      return { content: [{ type: 'text', text: JSON.stringify(report) }], structuredContent: report, isError: false };
    } catch {
      const report = { code: 'ATTACHMENTS_UNREADABLE', message: typeof source === 'string'
        ? 'Could not list the local files directory.' : 'Could not list the WebDAV files directory.' };
      return { content: [{ type: 'text', text: JSON.stringify(report) }], structuredContent: report, isError: true };
    }
  });
}

import type { McpServer } from '@modelcontextprotocol/server';
import { collectionFiles, foldSearchText, searchTerms, selectViewRows } from '@plaindo/gtdtxt-core';
import { z } from 'zod';

import { collectionDate } from './collection-date.js';
import type { CollectionSource } from './collection.js';
import { actionAvailability, contextTagSchema, listNameSchema, loadTaskRecords, projectTagSchema, taskRecord } from './task-records.js';
import { toolError, toolOutput } from './tool-output.js';

const searchInput = z.strictObject({
  query: z.string().trim().refine((query) => searchTerms(query).length > 0)
    .optional().describe('Text to find in the record. All words must match.'),
  project: projectTagSchema.optional(),
  context: contextTagSchema.optional(),
  lists: z.array(listNameSchema).min(1).optional().describe('Lists to search. Include done here to search the archive.'),
}).refine(({ query, project, context }) => query || project || context, {
  message: 'Provide at least one of query, project, or context.',
});

export function registerSearch(server: McpServer, select: () => CollectionSource, formatter: Intl.DateTimeFormat): void {
  server.registerTool('search', {
    description: 'Find GTD.txt records by text, project, or context. Matching ignores case and accents. The archive is searched only when done is explicitly selected.',
    inputSchema: searchInput,
    outputSchema: toolOutput.search,
    annotations: { readOnlyHint: true },
  }, async ({ query, project, context, lists }) => {
    const requested = lists?.map((list) => `${list}.txt`);
    const files = collectionFiles.filter((file) => requested ? requested.includes(file) : file !== 'done.txt');
    const source = select();
    const result = await loadTaskRecords(source, files);

    if (result.error !== null) {
      return toolError('COLLECTION_UNREADABLE', result.error);
    }

    const projectTag = project === undefined ? undefined : foldSearchText(project.replace(/^\+/u, ''));
    const contextTag = context === undefined ? undefined : foldSearchText(context.replace(/^@/u, ''));
    const { today, timezone } = collectionDate(formatter);
    const matches = selectViewRows(result.records, { query }, today)
      .filter(({ record }) =>
        (projectTag === undefined || record.projects.some((tag) => foldSearchText(tag) === projectTag)) &&
        (contextTag === undefined || record.contexts.some((tag) => foldSearchText(tag) === contextTag)));
    const { actions, availabilityError } = matches.some((row) => row.file === 'todo.txt' && row.record.status === 'open')
      ? await actionAvailability(source, result.records, result.revisions, today)
      : { actions: undefined, availabilityError: undefined };
    const records = matches.map((row) => ({ file: row.file, ...taskRecord(row, result.revisions[row.file],
      row.file === 'todo.txt' ? actions?.get(row.line) : undefined) }));

    const report = { files, records, ...(actions ? { today, timezone } : {}), ...(availabilityError ? { availabilityError } : {}) };
    return {
      content: [{ type: 'text', text: JSON.stringify(report) }],
      structuredContent: report,
      isError: false,
    };
  });
}

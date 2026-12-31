import type { McpServer } from '@modelcontextprotocol/server';
import { actionViews, readContexts, energyLevels, isCalendarDate, selectViewRows, uniqueContexts } from '@plaindo/gtdtxt-core';
import { z } from 'zod';

import { collectionDate } from './collection-date.js';
import { readContextCatalog } from './collection.js';
import type { CollectionSource } from './collection.js';
import { contextTagSchema, loadTaskRecords, projectTagSchema, taskRecord } from './task-records.js';
import { toolError, toolOutput } from './tool-output.js';

const nextActionsInput = z.strictObject({
  context: contextTagSchema.optional(),
  project: projectTagSchema.optional(),
  max_minutes: z.int().positive().optional().describe('Maximum estimated duration in minutes, inclusive.'),
  energy: z.enum(energyLevels.map(({ context }) => context)).optional()
    .describe('Required energy tag without the @ prefix.'),
  today: z.string().refine(isCalendarDate, { message: 'Use a valid calendar date in YYYY-MM-DD format.' })
    .optional().describe('Override the effective date for this query.'),
});

export function registerListNextActions(server: McpServer, select: () => CollectionSource, formatter: Intl.DateTimeFormat): void {
  server.registerTool('list_next_actions', {
    description: [
      'List available GTD.txt actions using the same dependency, subtask, project, and start-date rules as PlainDo.',
      'Optionally filter by context, project, time, or energy. Apply any filters the user asks for.',
      'If the user asks to see the list, show every match. Group long lists by context, show each action once, and use a separate group for actions without a context.',
      'For a broad request for suggestions, give the total and a short selection when there are many matches. Say how many you are showing.',
      'Distinguish availability from a due date and surface warnings on the actions you show.',
    ].join(' '),
    inputSchema: nextActionsInput,
    outputSchema: toolOutput.list_next_actions,
    annotations: { readOnlyHint: true },
  }, async ({ context, project, max_minutes, energy, today: requestedDate }) => {
    const date = collectionDate(formatter);
    const today = requestedDate ?? date.today;
    const source = select();
    const result = await loadTaskRecords(source);
    if (result.error !== null) {
      return toolError('COLLECTION_UNREADABLE', result.error);
    }

    const contextTag = context?.replace(/^@/u, '');
    const projectTag = project?.replace(/^\+/u, '');
    let availableContexts: string[] | undefined;
    if (contextTag && !result.records.some(({ record }) => record.contexts.includes(contextTag))) {
      const catalog = await readContextCatalog(source);
      if (catalog.status === 'unreadable') {
        return toolError('CONTEXT_CATALOG_UNREADABLE', `Could not read the GTD.txt context catalog (${catalog.reason}).`);
      }

      const saved = catalog.status === 'found' ? readContexts(catalog.text) : [];
      if (!saved.includes(contextTag)) {
        availableContexts = uniqueContexts([
          ...saved,
          ...result.records.flatMap(({ record }) => record.contexts),
        ]).sort((a, b) => a.localeCompare(b));
      }
    }

    const next = actionViews(result.records, today).next;
    const records = selectViewRows(next, { context: contextTag, project: projectTag, maxEstimate: max_minutes, energy }, today)
      .map((row) => taskRecord(row, result.revisions[row.file], row));

    const report = {
      today,
      timezone: date.timezone,
      records,
      ...(availableContexts === undefined ? {} : { availableContexts }),
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(report) }],
      structuredContent: report,
      isError: false,
    };
  });
}

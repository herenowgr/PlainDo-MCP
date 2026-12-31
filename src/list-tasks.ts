import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { collectionDate } from './collection-date.js';
import type { CollectionSource } from './collection.js';
import { actionAvailability, listNameSchema, loadTaskRecords, taskRecord } from './task-records.js';
import { toolError, toolOutput } from './tool-output.js';

export function registerListTasks(server: McpServer, select: () => CollectionSource, formatter: Intl.DateTimeFormat): void {
  server.registerTool('list_tasks', {
    description: 'Read one GTD.txt list in file order. Use inbox for unprocessed captures, todo for actions and subtasks, projects for desired outcomes, waitingfor for commitments from other people, somedaymaybe for deferred ideas, ticklers for items to reconsider on a date, reference for non-actionable information, horizons for areas of focus, goals, vision, and principles, and done for archived completions and cancellations. Use list_next_actions to find actions that are available now.',
    inputSchema: z.strictObject({
      list: listNameSchema.describe('The GTD.txt list name without the .txt extension.'),
    }),
    outputSchema: toolOutput.list_tasks,
    annotations: { readOnlyHint: true },
  }, async ({ list }) => {
    const file = `${list}.txt` as const;
    const source = select();
    const result = await loadTaskRecords(source, [file]);

    if (result.error !== null) {
      return toolError('LIST_UNREADABLE', result.error);
    }

    const { today, timezone } = collectionDate(formatter);
    const { actions, availabilityError } = await actionAvailability(source, result.records, result.revisions, today);
    const report = { list, file, records: result.records.map((row) => taskRecord(row, result.revisions[row.file], actions.get(row.line))),
      ...(list === 'todo' ? { today, timezone } : {}), ...(availabilityError ? { availabilityError } : {}) };
    return {
      content: [{ type: 'text', text: JSON.stringify(report) }],
      structuredContent: report,
      isError: false,
    };
  });
}

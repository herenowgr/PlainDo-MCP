import type { McpServer } from '@modelcontextprotocol/server';
import { actionViews, projectDetails } from '@plaindo/gtdtxt-core';
import { z } from 'zod';

import { collectionDate } from './collection-date.js';
import type { CollectionSource } from './collection.js';
import { loadTaskRecords } from './task-records.js';
import { toolError, toolOutput } from './tool-output.js';

export function registerListProjects(server: McpServer, select: () => CollectionSource, formatter: Intl.DateTimeFormat): void {
  server.registerTool('list_projects', {
    description: 'List open GTD.txt projects with their action and Waiting For counts, next action availability, and whether each needs attention.',
    inputSchema: z.strictObject({}),
    outputSchema: toolOutput.list_projects,
    annotations: { readOnlyHint: true },
  }, async () => {
    const { today, timezone } = collectionDate(formatter);
    const result = await loadTaskRecords(select());
    if (result.error !== null) {
      return toolError('COLLECTION_UNREADABLE', result.error);
    }

    const { records } = result;
    const views = actionViews(records, today);
    const projects = records
      .filter(({ file, record }) => file === 'projects.txt' && record.status === 'open')
      .map((row) => {
        const { tag, available, blocked, waiting, needsAttention, reason } = projectDetails(row, records, views);
        return {
          description: row.record.description,
          tag: tag ?? null,
          openActionCount: available.length + blocked.length,
          hasNextAction: available.length > 0,
          waitingForCount: waiting.length,
          needsAttention,
          ...(reason === undefined ? {} : { reason }),
        };
      });

    const report = { today, timezone, projects };
    return {
      content: [{ type: 'text', text: JSON.stringify(report) }],
      structuredContent: report,
      isError: false,
    };
  });
}

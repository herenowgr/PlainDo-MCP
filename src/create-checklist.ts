import { randomUUID } from 'node:crypto';

import type { McpServer } from '@modelcontextprotocol/server';
import { isTemplatePath } from '@plaindo/gtdtxt-core';
import { z } from 'zod';

import { checklistEditResult } from './checklist-errors.js';
import { builtInWeeklyReview, createChecklist } from './checklist-file.js';
import { isLiteralCollectionPath } from './collection-path.js';
import { oneLine } from './record-write-input.js';
import { writeIdentity } from './write-journal.js';
import { toolOutput } from './tool-output.js';

export function registerCreateChecklist(server: McpServer, folder: string) {
  return server.registerTool('create_checklist', {
    description: 'Create a blank checklist, an unchecked copy of a template, or a new reusable template. Supply a UUID as request_id and reuse it with identical inputs to retry without making a duplicate.',
    inputSchema: z.strictObject({
      kind: z.enum(['blank', 'copy', 'template']).optional().describe('Defaults to copy if template is provided and blank otherwise.'),
      template: z.string().refine((path) => path === builtInWeeklyReview ||
        (isLiteralCollectionPath(path) && isTemplatePath(path)),
      'Use a listed template path or weekly-review-template.').optional(),
      name: z.string().trim().min(1).optional().describe('Required for blank checklists and new templates. A copy can use the template name.'),
      items: z.array(oneLine).optional().describe('Items in a new reusable template, one per array entry. Empty strings can separate groups.'),
      request_id: z.uuid().optional().describe('Reuse the same UUID for the same creation after an uncertain result.'),
    }).refine(({ kind, template, name, items }) => {
      if (kind === 'template') return Boolean(name && items !== undefined && !template);
      if (kind === 'copy' || template) return Boolean(kind !== 'blank' && template && items === undefined);
      return Boolean(name && items === undefined);
    }, {
      message: 'Supply a name for a blank checklist, a template for a copy, or a name and items for a reusable template.',
    }),
    outputSchema: toolOutput.create_checklist,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ kind, template, name, items, request_id }) => {
    try {
      const options = { kind: kind ?? (template ? 'copy' : 'blank'), template, name, items } as const;
      const identity = writeIdentity('create_checklist', request_id ?? randomUUID(), options);
      const report = await createChecklist(folder, options, identity);
      return { content: [{ type: 'text', text: JSON.stringify(report) }], structuredContent: report, isError: false };
    } catch (error) {
      const report = checklistEditResult(error)
        ?? { code: 'CHECKLIST_CREATE_FAILED', message: 'Could not confirm checklist creation. Retry with the same request ID, or list saved checklists before starting a new request.' };
      return { content: [{ type: 'text', text: JSON.stringify(report) }], structuredContent: report, isError: true };
    }
  });
}

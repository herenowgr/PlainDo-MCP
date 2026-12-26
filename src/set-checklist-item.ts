import type { McpServer } from '@modelcontextprotocol/server';
import { isChecklistPath, isTemplatePath, normalizeAttachmentPath } from '@plaindo/gtdtxt-core';
import { z } from 'zod';

import { checklistEditResult } from './checklist-errors.js';
import { writeChecklistItem } from './checklist-file.js';
import { toolOutput } from './tool-output.js';

const checklistPath = z.string().refine((path) =>
  normalizeAttachmentPath(path) === path && isChecklistPath(path) && !isTemplatePath(path) &&
    (process.platform !== 'win32' || !path.includes(':')),
'Use the literal path of a saved checklist. Templates cannot be checked.');

export function registerSetChecklistItem(server: McpServer, folder: string) {
  return server.registerTool('set_checklist_item', {
    description: 'Check or uncheck one item in a saved local checklist when the user asks. Read it with read_collection_file to get the exact path, item line, and revision. If it changed, reread and confirm which item to update before retrying.',
    inputSchema: z.strictObject({
      path: checklistPath.describe('Literal path of a saved checklist returned by read_collection_file.'),
      line: z.int().nonnegative().describe('Zero-based item line from the checklist read.'),
      checked: z.boolean().describe('True to check the item; false to uncheck it.'),
      expected_revision: z.string().regex(/^[a-f0-9]{64}$/u).describe('The revision returned by the checklist read.'),
    }),
    outputSchema: toolOutput.set_checklist_item,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ path, line, checked, expected_revision }) => {
    try {
      const report = await writeChecklistItem(folder, path, line, checked, expected_revision);
      return { content: [{ type: 'text', text: JSON.stringify(report) }], structuredContent: report, isError: false };
    } catch (error) {
      const report = checklistEditResult(error)
        ?? { code: 'CHECKLIST_WRITE_FAILED', message: 'Could not update the checklist. Read it before retrying.' };
      return { content: [{ type: 'text', text: JSON.stringify(report) }], structuredContent: report, isError: true };
    }
  });
}

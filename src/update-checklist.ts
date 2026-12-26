import { randomUUID } from 'node:crypto';

import { acceptedContent } from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';
import { appendChecklistItem, checklistEntries, checklistItems, isChecklistPath, isTemplatePath, uncheckAll } from '@plaindo/gtdtxt-core';
import { z } from 'zod';

import { requestApproval } from './approval.js';

import { ChecklistEditError, checklistEditResult } from './checklist-errors.js';
import { openChecklistRevision } from './checklist-file.js';
import { isLiteralCollectionPath } from './collection-path.js';
import { oneLine } from './record-write-input.js';
import { fileRevision } from './replace-local-file.js';
import { toolOutput } from './tool-output.js';

const changeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('append'), text: oneLine.trim().min(1) }),
  z.strictObject({ kind: z.literal('uncheck_all') }),
  z.strictObject({ kind: z.literal('delete') }),
]);
const confirmDeletion = z.object({ confirm: z.boolean().describe('Permanently delete the selected checklist file.') });

function reply(report: Record<string, unknown>, isError = false) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(report) }], structuredContent: report, isError };
}

export function registerUpdateChecklist(server: McpServer, folder: string) {
  const previews = new Map<string, string>();
  return server.registerTool('update_checklist', {
    description: 'Append one unchecked item, uncheck all items, or delete a saved checklist or template. Deletion shows the selected file and requires user approval. Use the current revision from read_collection_file.',
    inputSchema: z.strictObject({
      path: z.string().refine((path) => isLiteralCollectionPath(path) && isChecklistPath(path), 'Use a listed checklist or template path.'),
      expected_revision: z.string().regex(/^[a-f0-9]{64}$/u),
      change: changeSchema,
    }),
    outputSchema: toolOutput.update_checklist,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ path, expected_revision, change }, ctx) => {
    try {
      const template = isTemplatePath(path);
      if (change.kind !== 'delete' && template) throw new ChecklistEditError('CHECKLIST_TEMPLATE', 'Choose a saved checklist for item changes.');
      const checklist = await openChecklistRevision(folder, path, expected_revision);
      if (change.kind !== 'delete') {
        const before = checklist.text();
        const after = change.kind === 'append' ? appendChecklistItem(before, change.text) : uncheckAll(before);
        return reply({ ...(await checklist.replace(after)), path, entries: checklistEntries(after) });
      }

      const fingerprint = fileRevision(JSON.stringify([checklist.target, expected_revision]));
      let key = previews.get(fingerprint);
      if (!key) {
        key = randomUUID();
        previews.set(fingerprint, key);
      }
      if (!Object.hasOwn(ctx.mcpReq.inputResponses ?? {}, key)) {
        let contents: string;
        try {
          const count = checklistItems(checklist.text()).length;
          contents = `Items in this file: ${count}.`;
        } catch {
          contents = 'The file contents are not valid UTF-8.';
        }
        const message = `Permanently delete ${template ? 'the template' : 'the checklist'} ${path}?\n\n` +
          `${contents} Existing GTD.txt record links remain as written.`;
        return requestApproval(server, ctx, key, { message, requestedSchema: confirmDeletion });
      }
      previews.delete(fingerprint);
      if (acceptedContent(ctx.mcpReq.inputResponses, key, confirmDeletion)?.confirm !== true) return reply({ status: 'declined', path });
      await checklist.remove();
      return reply({ status: 'deleted', path });
    } catch (error) {
      const edit = checklistEditResult(error);
      if (edit) return reply(edit, true);
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return reply({ code: 'CHECKLIST_CONFLICT', message: 'The file is missing or was moved. Read the checklist list again.' }, true);
      }
      return reply({ code: 'CHECKLIST_WRITE_FAILED', message: 'Could not confirm the checklist change. Read it again before retrying.' }, true);
    }
  });
}

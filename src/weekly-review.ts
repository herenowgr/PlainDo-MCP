import { randomUUID } from 'node:crypto';

import type { McpServer } from '@modelcontextprotocol/server';
import { checklistItems, checklistName, foldSearchText, isChecklistPath, isTemplatePath } from '@plaindo/gtdtxt-core';
import { z } from 'zod';

import { builtInWeeklyReview } from './checklist-file.js';
import { fileRevision } from './replace-local-file.js';
import { isLiteralCollectionPath, resolveCollectionEntry } from './collection-path.js';
import type { SelectedCollection } from './collection-selection.js';
import { collectionRoot, readVerifiedFile } from './verified-files.js';
import { managedWeeklyReviews, weeklyResetReceipt } from './weekly-review-reset.js';
import { RecordSelectionError } from './record-write-input.js';
import { toolOutput } from './tool-output.js';

const defaultPath = 'checklists/weekly-review.txt';
const savedChecklist = (path: string) => isLiteralCollectionPath(path) && isChecklistPath(path) && !isTemplatePath(path);

function reply(report: Record<string, unknown>, isError = false) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(report) }], structuredContent: report, isError };
}

function suggestedTools(text: string) {
  const step = foldSearchText(text);
  if (/^(?:process your inbox|empty (?:the|your) inbox)/u.test(step)) return {
    read: [{ tool: 'list_tasks', arguments: { list: 'inbox' } }], writes: ['organize_record'],
  };
  if (/^(?:gather loose papers|empty your head|capture any new ideas)/u.test(step)) return { writes: ['add_to_inbox'] };
  if (step.startsWith('review next actions')) return {
    read: [{ tool: 'list_next_actions', arguments: {} }], writes: ['apply_record_lifecycle', 'organize_record'],
  };
  if (step.startsWith('review waiting for')) return {
    read: [{ tool: 'list_tasks', arguments: { list: 'waitingfor' } }], writes: ['apply_record_lifecycle', 'edit_record'],
  };
  if (step.startsWith('review projects')) return {
    read: [{ tool: 'list_projects', arguments: {} }], writes: ['organize_record', 'edit_record'],
  };
  if (step.startsWith('review someday')) return {
    read: [{ tool: 'list_tasks', arguments: { list: 'somedaymaybe' } }], writes: ['organize_record', 'delete_record'],
  };
  if (step.startsWith('review any other checklists')) return { read: [{ tool: 'read_collection_file', arguments: {} }] };
  if (step.includes('calendar')) return { external: 'Ask the user to review their calendar and capture any follow-up actions in Inbox.', writes: ['add_to_inbox'] };
  return {};
}

export function registerWeeklyReview(server: McpServer, selected: () => SelectedCollection) {
  return server.registerTool('weekly_review', {
    description: 'Read the Weekly Review checklist and progress for the active collection. Follow any actions returned with the review. WebDAV reviews are read-only and report when preparation cannot be verified.',
    inputSchema: z.strictObject({ path: z.string().refine(savedChecklist, 'Choose a saved checklist, not a template.').optional() }),
    outputSchema: toolOutput.weekly_review,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ path }) => {
    const source = selected();
    let managed;
    try {
      const active = typeof source === 'string' ? await collectionRoot(source) : source;
      const reviews = await managedWeeklyReviews(active);
      if (path === undefined) {
        const linked = [...new Set(reviews.map(({ review }) => review.path))];
        if (linked.length > 1) return reply({ status: 'choose_checklist', checklists: linked });
        path = linked[0] ?? defaultPath;
      }
      const matching = reviews.filter(({ review }) => review.path === path);
      if (matching.length > 1) return reply({ status: 'ambiguous_review', path });
      [managed] = matching;
      let bytes: Uint8Array;
      if (typeof active === 'string') {
        const file = await resolveCollectionEntry(active, path);
        bytes = await readVerifiedFile(file);
      } else {
        const entry = await active.stat(path);
        if (entry?.collection) return reply({ code: 'CHECKLIST_UNREADABLE', message: 'The Weekly Review path is a directory.' }, true);
        const resource = entry && await active.get(path);
        if (!resource) return reply({ status: 'missing_checklist', path });
        bytes = resource.bytes;
      }
      const revision = fileRevision(bytes);
      if (managed) {
        if (typeof active !== 'string' && managed.review.reset) {
          return reply({ status: 'reset_unverified', path, revision, reviewDate: managed.review.date });
        }
        if (typeof active === 'string' && !(await weeklyResetReceipt(active, managed.review)).ready) {
          return reply({ status: 'reset_required', path, revision, reviewDate: managed.review.date,
            prepare: { tool: 'prepare_weekly_review', arguments: { source: managed.source, expected_revision: revision } } });
        }
      }
      const items = checklistItems(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      const nextItem = items.find(({ checked }) => !checked) ?? null;
      const guidance = nextItem ? suggestedTools(nextItem.text) : undefined;
      const readGuidance = guidance?.read;
      return reply({
        status: nextItem ? 'ready' : items.length ? 'complete' : 'empty_checklist', path, revision, items, nextItem,
        progress: { checked: items.filter(({ checked }) => checked).length, total: items.length },
        ...(nextItem && typeof source === 'string' ? {
          guidance,
          markDone: { tool: 'set_checklist_item', arguments: { path, line: nextItem.line, checked: true, expected_revision: revision } },
        } : readGuidance ? { guidance: { read: readGuidance } } : {}),
      });
    } catch (error) {
      if (error instanceof RecordSelectionError) return reply({ code: error.code, message: error.message }, true);
      if (path && (error as NodeJS.ErrnoException).code === 'ENOENT') return reply({ status: 'missing_checklist', path,
        ...(managed ? {} : { start: { tool: 'create_checklist',
          arguments: { template: builtInWeeklyReview, name: checklistName(path), request_id: randomUUID() } } }) });
      return reply({ code: 'CHECKLIST_UNREADABLE', message: 'Could not read the selected Weekly Review checklist.' }, true);
    }
  });
}

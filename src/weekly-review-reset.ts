import { createHmac, randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { acceptedContent } from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';
import { checklistItems, decodeWeeklyChecklistReceipt, prepareWeeklyChecklist, uncheckAll, weeklyChecklistReceiptPath, weeklyReview } from '@plaindo/gtdtxt-core';
import type { WeeklyChecklistFiles } from '@plaindo/gtdtxt-core';
import { z } from 'zod';

import { requestApproval } from './approval.js';
import { checklistEditResult } from './checklist-errors.js';

import { acquireCollectionLock } from './collection-lock.js';
import { isLiteralCollectionPath } from './collection-path.js';
import type { CollectionSource } from './collection.js';
import { readSelectedRecord, RecordSelectionError, recordSource } from './record-write-input.js';
import { fileRevision, readWritableList, replaceLocalFile } from './replace-local-file.js';
import { loadTaskCollection, loadTaskRecords } from './task-records.js';
import { collectionRoot, pinDirectory, readVerifiedFile, verifiedFile } from './verified-files.js';
import { toolOutput } from './tool-output.js';

type Review = NonNullable<ReturnType<typeof weeklyReview>>;
const approval = z.object({ confirm: z.boolean().describe('Prepare this occurrence using the saved checklist and shared reset receipt.') });
const sourceSchema = recordSource.extend({ file: z.literal('todo.txt') });
const resetInput = z.strictObject({ source: sourceSchema, expected_revision: z.string().regex(/^[a-f0-9]{64}$/u) });
const decode = (bytes: Buffer) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
// PlainDo's Android device-folder service uses this strong ETag for the exact UTF-8 bytes.
const etag = (bytes: Buffer) => `"sha256-${fileRevision(bytes)}"`;

export async function managedWeeklyReviews(folder: CollectionSource) {
  const result = await loadTaskRecords(folder, ['todo.txt']);
  if (result.error !== null) throw new RecordSelectionError('COLLECTION_UNREADABLE', result.error);
  return result.records.flatMap((row) => {
    const review = weeklyReview(row);
    if (!review || !isLiteralCollectionPath(review.path)) return [];
    return [{ review, source: { file: 'todo.txt' as const, line: row.line, revision: result.revisions['todo.txt']! } }];
  });
}

export async function weeklyResetReceipt(root: string, review: Review) {
  if (!review.reset) return { state: undefined, revision: null, ready: true };
  const receipt = await verifiedFile(join(root, weeklyChecklistReceiptPath(review)));
  const state = receipt ? decodeWeeklyChecklistReceipt(decode(receipt.bytes), review.path) : undefined;
  return { state, revision: receipt ? fileRevision(receipt.bytes) : null, ready: state?.status === 'done' };
}

async function selectedReview(root: string, source: z.infer<typeof sourceSchema>) {
  const loaded = await loadTaskCollection(root, ['todo.txt']);
  if (loaded.error !== null) throw new RecordSelectionError('COLLECTION_UNREADABLE', loaded.error);
  const review = weeklyReview(readSelectedRecord(loaded.collection, source));
  if (!review?.reset || !isLiteralCollectionPath(review.path)) {
    throw new RecordSelectionError('INVALID_WEEKLY_REVIEW', 'Select a managed Weekly Review with automatic reset enabled.');
  }
  const matching = (await managedWeeklyReviews(root)).filter((entry) => entry.review.path === review.path);
  if (matching.length !== 1 || matching[0].source.revision !== source.revision) {
    throw new RecordSelectionError('AMBIGUOUS_WEEKLY_REVIEW', 'Resolve multiple open occurrences using this checklist, or reread the review.');
  }
  return review;
}

function resetFiles(root: string, review: Review, original: Buffer, targetText: string | undefined,
  validate: () => Promise<boolean>): WeeklyChecklistFiles {
  const receiptPath = weeklyChecklistReceiptPath(review);
  function target(path: string) {
    if (path !== review.path && path !== receiptPath) throw new Error('Unapproved Weekly Review file.');
    return join(root, path);
  }
  return {
    async readText(path) {
      const current = await verifiedFile(target(path));
      return current ? { status: 200, text: decode(current.bytes), etag: etag(current.bytes) } : { status: 404 };
    },
    async readChecklist(path) {
      const current = await verifiedFile(target(path));
      return current ? { text: decode(current.bytes), etag: etag(current.bytes) } : null;
    },
    async writeText(path, text, condition) {
      if (!await validate()) return { status: 412 };
      if (path === review.path && (targetText === undefined || 'create' in condition || condition.etag !== etag(original) ||
          text !== targetText)) {
        return { status: 412 };
      }
      const location = target(path);
      const snapshot = () => readWritableList(location);
      const current = await snapshot();
      if ('create' in condition ? !!current : !current || etag(current.bytes) !== condition.etag) return { status: 412 };
      const outcome = await replaceLocalFile(location, current, Buffer.from(text, 'utf8'), snapshot, validate);
      return { status: outcome === 'updated' ? current ? 204 : 201 : outcome === 'conflict' ? 412 : 423 };
    },
  };
}

function reply(report: Record<string, unknown>, isError = false) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(report) }], structuredContent: report, isError };
}

export function registerWeeklyReviewReset(server: McpServer, folder: string) {
  const secret = randomBytes(32);
  return server.registerTool('prepare_weekly_review', {
    description: 'Prepare a managed PlainDo Weekly Review occurrence once. Use the prepare action returned by weekly_review. Requires approval to reset the checklist and record the occurrence.',
    inputSchema: resetInput,
    outputSchema: toolOutput.prepare_weekly_review,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ source, expected_revision }, ctx) => {
    try {
      const root = await collectionRoot(folder);
      const review = await selectedReview(root, source);
      const receipt = await weeklyResetReceipt(root, review);
      if (receipt.ready) return reply({ status: 'already_prepared', path: review.path });
      const original = await readVerifiedFile(join(root, review.path));
      if (fileRevision(original) !== expected_revision) return reply({ code: 'CHECKLIST_CONFLICT' }, true);
      const originalText = decode(original);
      const keepsChecks = receipt.state?.status === 'pending' && receipt.state.source !== etag(original);
      // A stale receipt can be finished without resetting the newer checklist.
      const targetText = keepsChecks ? undefined : uncheckAll(originalText);
      const key = createHmac('sha256', secret).update(JSON.stringify([root, source, expected_revision, receipt.revision])).digest('hex');
      if (!Object.hasOwn(ctx.mcpReq.inputResponses ?? {}, key)) {
        const checked = checklistItems(originalText).filter((item) => item.checked).length;
        const details = keepsChecks ? 'Keep the latest checklist contents and finish the interrupted reset.' :
          `Uncheck ${checked} checked item(s) and record preparation for this occurrence.`;
        return requestApproval(server, ctx, key, {
          message: `Prepare the Weekly Review for ${review.date} in ${review.path}?\n${details}`, requestedSchema: approval,
        });
      }
      if (acceptedContent(ctx.mcpReq.inputResponses, key, approval)?.confirm !== true) return reply({ status: 'declined', path: review.path });

      const release = await acquireCollectionLock(root);
      if (!release) return reply({ code: 'CHECKLIST_BUSY' }, true);
      try {
        await selectedReview(root, source);
        const currentReceipt = await weeklyResetReceipt(root, review);
        if (currentReceipt.ready) return reply({ status: 'already_prepared', path: review.path });
        if (currentReceipt.revision !== receipt.revision || fileRevision(await readVerifiedFile(join(root, review.path))) !== expected_revision) {
          return reply({ code: 'CHECKLIST_CONFLICT' }, true);
        }
        const internal = join(root, '.gtd');
        await mkdir(internal, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error;
        });
        await pinDirectory(internal);
        const occurrenceStillMatches = async () => {
          try {
            await selectedReview(root, source);
            return true;
          } catch (error) {
            if (error instanceof RecordSelectionError) return false;
            throw error;
          }
        };
        const warning = await prepareWeeklyChecklist(resetFiles(root, review, original, targetText, occurrenceStillMatches), review);
        if (!(await weeklyResetReceipt(root, review)).ready) return reply({ code: 'WEEKLY_REVIEW_RESET_FAILED' }, true);
        return reply({ status: 'prepared', path: review.path, ...(warning ? { warning } : {}) });
      } finally {
        await release();
      }
    } catch (error) {
      if (error instanceof RecordSelectionError) return reply({ code: error.code, message: error.message }, true);
      const edit = checklistEditResult(error);
      if (edit) return reply(edit, true);
      return reply({ code: 'WEEKLY_REVIEW_RESET_FAILED', message: 'Reread the Weekly Review before retrying.' }, true);
    }
  });
}

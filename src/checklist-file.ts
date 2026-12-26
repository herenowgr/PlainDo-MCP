import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, realpath } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { availableChecklistPath, checklistEntries, checklistFolder, checklistItems, checklistName,
  isTemplatePath, setChecked, templateCopy, templateFolder, uncheckedTemplateText, weeklyReviewTemplate } from '@plaindo/gtdtxt-core';

import { ChecklistEditError } from './checklist-errors.js';
import { isLiteralCollectionPath } from './collection-path.js';
import { acquireCollectionLock } from './collection-lock.js';
import { deleteLocalFile, replaceLocalFile } from './replace-local-file.js';
import { pendingChecklistPaths, runWriteJournal } from './write-journal.js';
import type { WriteIdentity } from './write-journal.js';
import { collectionRoot, readVerifiedFile, verifiedFile } from './verified-files.js';
import { managedWeeklyReviews, weeklyResetReceipt } from './weekly-review-reset.js';

export const builtInWeeklyReview = 'weekly-review-template';
const decodeChecklist = (bytes: Buffer) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);

export function checklistRevision(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

type ChecklistCreation = { kind: 'blank' | 'copy' | 'template'; template?: string; name?: string; items?: string[] };

async function prepareChecklist(root: string, { kind, template, name, items }: ChecklistCreation) {
  let text = '';
  if (kind === 'template') text = uncheckedTemplateText(items?.join('\n') ?? '');
  if (kind === 'copy') {
    text = templateCopy(await readTemplate(root, template ?? builtInWeeklyReview));
  }
  const requestedName = name ?? (template && template !== builtInWeeklyReview ? checklistName(template) : 'weekly-review');
  const targetFolder = kind === 'template' ? templateFolder : checklistFolder;
  const proposed = availableChecklistPath(requestedName, new Set(), targetFolder);
  if (!proposed || !isLiteralCollectionPath(proposed)) {
    throw new ChecklistEditError('INVALID_CHECKLIST_NAME', 'Choose a name that can be used for a checklist file on Windows.');
  }
  for (const relativePath of kind === 'template' ? [checklistFolder, templateFolder] : [checklistFolder]) {
    const directory = join(root, relativePath);
    await mkdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    if (relative(directory, await realpath(directory)) || !(await lstat(directory)).isDirectory()) {
      throw new ChecklistEditError('UNSAFE_CHECKLIST', 'Use a regular checklists directory inside the collection.');
    }
  }

  const taken = new Set((await readdir(join(root, targetFolder))).map((file) => `${targetFolder}/${file}`));
  for (const path of await pendingChecklistPaths(root)) taken.add(path);
  const caseFold = process.platform === 'win32' ? new Set(Array.from(taken, (path) => path.toLowerCase())) : undefined;
  let path = availableChecklistPath(requestedName, taken, targetFolder);
  while (path && caseFold?.has(path.toLowerCase())) {
    taken.add(path);
    path = availableChecklistPath(requestedName, taken, targetFolder);
  }
  if (!path) throw new ChecklistEditError('INVALID_CHECKLIST_NAME', 'Could not choose a name for this checklist.');
  return {
    changes: [{ file: path, before: null, after: text }],
    report: { path, kind: kind === 'template' ? 'template' : 'checklist',
      revision: checklistRevision(Buffer.from(text)), entries: checklistEntries(text) },
  };
}

async function readTemplate(root: string, template: string): Promise<string> {
  if (template === builtInWeeklyReview) return weeklyReviewTemplate;
  const source = join(root, template);
  const [resolved, entry] = await Promise.all([realpath(source), lstat(source)]);
  if (relative(source, resolved) || !entry.isFile()) {
    throw new ChecklistEditError('UNSAFE_TEMPLATE', 'Use a regular template file inside checklists/templates.');
  }
  return decodeChecklist(await readVerifiedFile(source));
}

export async function createChecklist(folder: string, options: ChecklistCreation, identity: WriteIdentity) {
  const root = await collectionRoot(folder);
  const prepare = () => prepareChecklist(root, options);
  for (let attempt = 0; attempt < 20; attempt++) {
    const result = await runWriteJournal(root, identity, prepare);
    if (result?.status === 'updated') return result.report;
    if (result?.status === 'request_conflict') {
      throw new ChecklistEditError('REQUEST_ID_CONFLICT', 'This UUID already identifies another operation.');
    }
    if (result?.status !== 'busy') break;
    await delay(20);
  }
  throw new ChecklistEditError('CHECKLIST_CREATE_FAILED', 'Could not confirm checklist creation. Retry with the same request ID.');
}

async function readWritableChecklist(path: string) {
  const [parent, entry] = await Promise.all([
    realpath(dirname(path)), lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    }),
  ]);
  if (!entry) return undefined;
  if (relative(dirname(path), parent) || !entry.isFile() || entry.nlink !== 1n) {
    throw new ChecklistEditError('UNSAFE_CHECKLIST', 'Use a regular checklist file inside the collection.');
  }
  if ((entry.mode & 0o222n) === 0n) {
    throw new ChecklistEditError('CHECKLIST_READ_ONLY', 'The checklist file is read-only.');
  }
  return verifiedFile(path);
}

export async function openChecklistRevision(folder: string, path: string, revision: string) {
  const root = await collectionRoot(folder);
  const target = join(root, path);
  const snapshot = () => readWritableChecklist(target);
  const before = await snapshot();
  if (!before || checklistRevision(before.bytes) !== revision) {
    throw new ChecklistEditError('CHECKLIST_CONFLICT', 'The checklist changed. Read it again before selecting the item.');
  }
  const text = () => decodeChecklist(before.bytes);
  function verify(result: string) {
    if (result === 'busy') throw new ChecklistEditError('CHECKLIST_BUSY', 'Another checklist write is pending. Read the file before retrying.');
    if (result === 'conflict') throw new ChecklistEditError('CHECKLIST_CONFLICT', 'The checklist changed. Read it again before retrying.');
  }
  async function commit(operation: () => Promise<string>) {
    const release = await acquireCollectionLock(root);
    if (!release) return verify('busy');
    try { verify(await operation()); } finally { await release(); }
  }
  async function requirePreparedReview() {
    if (isTemplatePath(path)) return;
    const matching = (await managedWeeklyReviews(root)).filter(({ review }) => review.path === path);
    if (matching.length > 1 || matching.length === 1 && !(await weeklyResetReceipt(root, matching[0].review)).ready) {
      throw new ChecklistEditError('WEEKLY_REVIEW_RESET_REQUIRED',
        'Read the Weekly Review and prepare its current occurrence before editing this checklist.');
    }
  }

  return {
    target,
    text,
    async replace(updated: string) {
      const bytes = Buffer.from(updated, 'utf8');
      if (bytes.equals(before.bytes)) {
        await requirePreparedReview();
        return { status: 'unchanged', revision };
      }
      await commit(async () => {
        await requirePreparedReview();
        return replaceLocalFile(target, before, bytes, snapshot);
      });
      return { status: 'updated', revision: checklistRevision(bytes) };
    },
    async remove() {
      await commit(() => deleteLocalFile(target, before, snapshot));
    },
  };
}

export async function writeChecklistItem(folder: string, path: string, line: number, checked: boolean, revision: string) {
  const checklist = await openChecklistRevision(folder, path, revision);
  const text = checklist.text();
  const item = checklistItems(text).find((candidate) => candidate.line === line);
  if (!item) throw new ChecklistEditError('INVALID_ITEM', 'This line does not contain a checklist item.');
  const result = await checklist.replace(setChecked(text, line, checked));
  return { ...result, path, item: { ...item, checked } };
}

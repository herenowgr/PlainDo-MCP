import {
  actionViews, archiveOrigin, attachmentPath, collectionFiles, dependencyIds, displayMetadataValue, emptyCollection,
  externalLocation, isCalendarDate, isChecklistPath, metadataValues, parseRecurrence, readRecords,
  dueDateWarning, recordDueDate, recordEstimateMinutes,
} from '@plaindo/gtdtxt-core';
import type { Collection, CollectionFile, LocatedRecord } from '@plaindo/gtdtxt-core';
import { isProjectToken } from '@plaindo/gtdtxt-core/parser/tokens';
import { z } from 'zod';

import { readCollection } from './collection.js';
import type { CollectionSource } from './collection.js';
import { fileRevision } from './replace-local-file.js';

type ListName = CollectionFile extends `${infer Name}.txt` ? Name : never;
export const listNameSchema = z.enum(
  collectionFiles.map((file) => file.slice(0, -'.txt'.length) as ListName),
);

export function isProjectTag(value: string) {
  return isProjectToken(value.startsWith('+') ? value : `+${value}`);
}

export const projectTagSchema = z.string().trim().regex(/^(?:\+\S+|[^+\s]\S*)$/u)
  .refine(isProjectTag, 'Use one project tag.')
  .describe('Exact project tag, optionally prefixed with +.');
export const contextTagSchema = z.string().trim().regex(/^(?:@\S+|[^@\s]\S*)$/u)
  .describe('Exact context tag, optionally prefixed with @.');

export async function loadTaskCollection(folder: CollectionSource, files?: readonly CollectionFile[]): Promise<
  { collection: Collection; error: null } | { error: string }
> {
  const result = await readCollection(folder, files);
  if (result.folderError !== null) {
    return { error: `Could not open the configured GTD.txt folder (${result.folderError}).` };
  }

  const collection = emptyCollection();
  for (const list of result.lists) {
    if (list.status === 'unreadable') {
      return { error: `Could not read the GTD.txt list ${list.file} (${list.reason}).` };
    }
    if (list.status === 'found') collection[list.file] = list.text;
  }

  return { collection, error: null };
}

export async function loadTaskRecords(folder: CollectionSource, files?: readonly CollectionFile[]): Promise<
  { records: LocatedRecord[]; revisions: Partial<Record<CollectionFile, string>>; error: null } | { error: string }
> {
  const result = await loadTaskCollection(folder, files);
  if (result.error !== null) return result;
  const revisions = Object.fromEntries((files ?? collectionFiles).map((file) => [file, fileRevision(result.collection[file])]));
  return { records: readRecords(result.collection), revisions, error: null };
}

type Action = ReturnType<typeof actionViews>['all'][number];

export async function actionAvailability(folder: CollectionSource, rows: LocatedRecord[], revisions: Partial<Record<CollectionFile, string>>, today: string) {
  const actions = new Map<number, Action>();
  if (!rows.some((row) => row.file === 'todo.txt' && row.record.status === 'open')) return { actions };
  const complete = Object.keys(revisions).length === collectionFiles.length
    ? { records: rows, revisions, error: null }
    : await loadTaskRecords(folder);
  if (complete.error !== null) return { actions, availabilityError: complete.error };
  if (complete.revisions['todo.txt'] !== revisions['todo.txt']) {
    return { actions, availabilityError: 'The action list changed while checking availability. Read it again.' };
  }
  for (const action of actionViews(complete.records, today).all) actions.set(action.line, action);
  return { actions };
}

export function taskRecord(row: LocatedRecord, revision: string | undefined, action?: Action) {
  const parsed: LocatedRecord['record'] & { relationshipWarning?: string } = row.record;
  const { relationshipWarning, ...record } = parsed;
  const ids = metadataValues(row, 'id');
  const parents = metadataValues(row, 'parent');
  const prerequisites = dependencyIds(row);
  const starts = metadataValues(row, 't');
  const dueDate = recordDueDate(row);
  const warning = [...new Set([action?.warning, relationshipWarning, dueDateWarning(row)])].filter(Boolean).join(' ');
  const estimates = recordEstimateMinutes(row);
  const [repeat] = metadataValues(row, 'rec');
  const recurrence = repeat === undefined ? undefined : parseRecurrence(repeat);
  const recurrenceNote = recurrence && row.file === 'todo.txt' && record.status === 'open' && parents.length === 0
    ? repeatDateNote(recurrence.scheduled, starts, metadataValues(row, 'due'))
    : undefined;
  const people = metadataValues(row, 'who').map((value) => displayMetadataValue('who', value));
  const [horizon, ...extraHorizons] = metadataValues(row, 'h');
  const urls = metadataValues(row, 'url');
  const links = metadataValues(row, 'file').map((value) => {
    const path = attachmentPath(value);
    return { value, path: path ?? null, kind: path && isChecklistPath(path) ? 'checklist' : 'file' };
  });
  const externalLocations = metadataValues(row, 'path').map((value, index) => ({
    index, value, path: externalLocation(value) ?? null,
  }));
  const archiveSource = row.file === 'done.txt' ? archiveOrigin(row) : undefined;
  const originalPriorities = metadataValues(row, 'pri');
  const legacyPriority = originalPriorities.length === 1 && /^[A-Z]$/u.test(originalPriorities[0])
    ? originalPriorities[0]
    : undefined;
  const originalPriority = record.priority ?? legacyPriority;

  return {
    ...record,
    ...(revision ? { source: { file: row.file, line: row.line, revision } } : {}),
    ...(ids.length === 1 ? { id: ids[0] } : {}),
    ...(parents.length === 1 ? { parentId: parents[0] } : {}),
    ...(prerequisites.length ? { prerequisiteIds: prerequisites } : {}),
    ...(starts.length === 1 && isCalendarDate(starts[0]) ? { startDate: starts[0] } : {}),
    ...(dueDate === undefined ? {} : { dueDate }),
    ...(Number.isFinite(estimates) ? { estimateMinutes: estimates } : {}),
    ...(recurrence ? { recurrence } : {}),
    ...(recurrenceNote ? { recurrenceNote } : {}),
    ...(people.length ? { waitingFor: people } : {}),
    ...(row.file === 'horizons.txt' && !extraHorizons.length && /^[2-5]$/u.test(horizon ?? '') ? { horizon: Number(horizon) } : {}),
    ...(urls.length ? { urls } : {}),
    ...(links.length ? { fileLinks: links } : {}),
    ...(externalLocations.length ? { externalLocations } : {}),
    ...(archiveSource ? { archiveSource } : {}),
    ...(row.file === 'done.txt' && originalPriority ? { originalPriority } : {}),
    ...(warning ? { warning } : {}),
    ...(action ? {
      available: !action.reason,
      ...(action.reason ? { reason: action.reason } : {}),
      ...(action.missingPrerequisites.length ? { missingPrerequisites: action.missingPrerequisites } : {}),
    } : {}),
  };
}

function repeatDateNote(scheduled: boolean, starts: readonly string[], deadlines: readonly string[]) {
  if (starts.length > 1 || deadlines.length > 1) {
    return 'This action has more than one start or due date. Completing it without resolving the dates creates no next occurrence.';
  }
  if (starts.some((value) => !isCalendarDate(value)) || deadlines.some((value) => !isCalendarDate(value))) {
    return 'The start or due date is invalid. Completing this action without correcting the date creates no next occurrence.';
  }
  if (starts.length || deadlines.length) return undefined;
  return scheduled
    ? 'A scheduled repeat requires a start or due date. Completing this action without either creates no next occurrence.'
    : 'The next occurrence gets a start date (t:) calculated from the actual completion date. It has no due date unless one was already set.';
}

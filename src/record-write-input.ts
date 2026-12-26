import { attachmentPath, collectionFiles, editableFiles, FieldError, indexIdentities, metadataValues, parseDocument, readRecords } from '@plaindo/gtdtxt-core';
import type { Collection, CollectionFile } from '@plaindo/gtdtxt-core';
import { z } from 'zod';

import { fileRevision } from './replace-local-file.js';
import { isProjectTag } from './task-records.js';

const collectionSource = z.strictObject({
  file: z.enum(collectionFiles), line: z.int().nonnegative(), revision: z.string().regex(/^[a-f0-9]{64}$/u),
});
export const recordSource = collectionSource.extend({ file: z.enum(editableFiles) });
export const archiveSource = collectionSource.extend({ file: z.literal('done.txt') });

export const oneLine = z.string().refine((value) => !/[\r\n\u0000\u2028\u2029]/u.test(value), 'Use a single line.');

const targetId = z.strictObject({ id: z.string().trim().regex(/^[^\s,\u0000-\u001f\u007f]+$/u) });
export const relationshipTarget = z.union([recordSource, targetId]);
export const prerequisiteTarget = z.union([collectionSource, targetId]);

export class RecordSelectionError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export function readSelectedRecord<File extends CollectionFile>(
  collection: Collection, selection: { file: File; line: number; revision: string },
) {
  const { file, line, revision } = selection;
  if (fileRevision(collection[file]) !== revision) throw new RecordSelectionError('RECORD_CONFLICT', 'A selected list has changed. Read it again.');
  const row = parseDocument(collection[file]).lines[line];
  if (!row?.record) throw new RecordSelectionError('INVALID_RECORD', 'A selected line does not contain a record.');
  return { file, line, raw: row.raw, record: row.record };
}

export function archivePrerequisiteId(collection: Collection, row: ReturnType<typeof readSelectedRecord>): { id: string } {
  const [id] = metadataValues(row, 'id');
  if (!id || !indexIdentities(readRecords(collection)).resolve(id)) {
    throw new FieldError('after', 'Choose an archived prerequisite with an existing unique ID.');
  }
  return { id };
}

export const recordFields = z.strictObject({
  projects: oneLine.refine((value) => (value.match(/\S+/gu) ?? []).every(isProjectTag), 'Use valid project tags.').optional(),
  contexts: oneLine.optional(), priority: z.string().regex(/^[A-Z]?$/u).optional(),
  t: oneLine.optional(), due: oneLine.optional(), est: oneLine.optional(), rec: oneLine.optional(),
  who: oneLine.optional(), h: oneLine.optional(), url: z.array(oneLine).optional(),
  file: z.array(oneLine).optional().describe('Replacement file links. Use literal collection-relative paths or prefix an encoded stored value with file:.'),
});

export function editorFields(input?: z.infer<typeof recordFields>) {
  const { url, file, ...otherFields } = input ?? {};
  const paths = file?.map((value) => {
    if (!value.startsWith('file:')) return value;
    const path = attachmentPath(value.slice(5));
    if (!path || !oneLine.safeParse(path).success) throw new FieldError('file', 'Use collection-relative file links.');
    return path;
  });
  return { ...otherFields, ...(url === undefined ? {} : { url: url.join('\n') }),
    ...(paths === undefined ? {} : { file: paths.join('\n') }) };
}

import { join } from 'node:path';

import { collectionFiles, contextsFile, parseDocument } from '@plaindo/gtdtxt-core';
import type { Collection, CollectionFile, OccurrenceProof } from '@plaindo/gtdtxt-core';

import { fileRevision, readWritableList } from './replace-local-file.js';
import { loadTaskCollection } from './task-records.js';
import { runWriteJournal } from './write-journal.js';
import type { JournalChange, JournalResult, WriteIdentity } from './write-journal.js';

export type CollectionWrite = {
  before: Collection;
  after: Collection;
  order: CollectionFile[];
  catalog?: { before: string | null; after: string };
  occurrenceProof?: OccurrenceProof;
};

function changedLines(before: string, after: string) {
  const counts = new Map<string, number>();
  for (const { raw } of parseDocument(before).lines) counts.set(raw, (counts.get(raw) ?? 0) + 1);
  return parseDocument(after).lines.flatMap(({ raw }) => {
    const remaining = counts.get(raw) ?? 0;
    if (!remaining) return [raw];
    counts.set(raw, remaining - 1);
    return [];
  });
}

export function collectionPreview({ before, after, order, catalog }: CollectionWrite, summary: string): string {
  const difference = (file: string, original: string, updated: string) => [file,
    ...changedLines(updated, original).map((line) => `- ${line}`),
    ...changedLines(original, updated).map((line) => `+ ${line}`),
  ].join('\n');
  const differences = order.map((file) => difference(file, before[file], after[file]));
  if (catalog) differences.push(difference(contextsFile, catalog.before ?? '', catalog.after));
  return [summary, ...differences].join('\n\n');
}

export async function applyCollectionWrite(root: string, plan: CollectionWrite, identity: WriteIdentity,
  report: Record<string, unknown>): Promise<JournalResult> {
  return (await runWriteJournal(root, identity, async () => {
    const current = await loadTaskCollection(root);
    if (current.error !== null || collectionFiles.some((file) => plan.before[file] !== current.collection[file])) return;
    const changes: JournalChange[] = [];
    for (const file of plan.order) {
      const snapshot = await readWritableList(join(root, file));
      if (!(snapshot?.bytes ?? Buffer.alloc(0)).equals(Buffer.from(plan.before[file]))) return;
      changes.push({ file, before: snapshot ? fileRevision(snapshot.bytes) : null, after: plan.after[file] });
    }
    if (plan.catalog) {
      const currentCatalog = await readWritableList(join(root, contextsFile));
      const before = currentCatalog ? fileRevision(currentCatalog.bytes) : null;
      if (before !== (plan.catalog.before === null ? null : fileRevision(plan.catalog.before))) return;
      changes.push({ file: contextsFile, before, after: plan.catalog.after });
    }
    const unchangedLists = collectionFiles.filter((file) => !plan.order.includes(file))
      .map((file) => ({ file, revision: fileRevision(plan.before[file]) }));
    return { changes, report, occurrenceProof: plan.occurrenceProof, unchangedLists };
  })) ?? { status: 'conflict' };
}

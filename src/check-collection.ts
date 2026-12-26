import { collectionDate } from './collection-date.js';
import { readCollection } from './collection.js';
import type { CollectionSource } from './collection.js';

export async function checkCollection(folder: string, formatter: Intl.DateTimeFormat, source: CollectionSource = folder) {
  const { today, timezone } = collectionDate(formatter);
  const { lists, folderError } = await readCollection(source);
  const found: string[] = [];
  const missing: string[] = [];
  const unreadable: { file: string; reason: string }[] = [];

  for (const list of lists) {
    switch (list.status) {
      case 'found':
        found.push(list.file);
        break;
      case 'missing':
        missing.push(list.file);
        break;
      case 'unreadable':
        unreadable.push({ file: list.file, reason: list.reason });
        break;
    }
  }

  return { folder, today, timezone, folderError, found, missing, unreadable };
}

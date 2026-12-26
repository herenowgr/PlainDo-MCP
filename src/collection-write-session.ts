import type { CollectionSelection } from './collection-selection.js';
import { applyCollectionWrite } from './collection-write.js';
import type { CollectionWrite } from './collection-write.js';
import { RecordSelectionError } from './record-write-input.js';
import { collectionRoot } from './verified-files.js';
import { applyWebDavWrite, prepareWebDavWrite, resumeWebDavWrite, savedWebDavOccurrenceProofs, WebDavWritePreparationError } from './webdav-write-journal.js';
import { runWriteJournal, savedOccurrenceProofs } from './write-journal.js';
import type { JournalResult, WriteIdentity } from './write-journal.js';

export type CollectionWriteApproval = {
  preview: string;
  apply(report: Record<string, unknown>): Promise<JournalResult>;
};

export async function collectionWriteSession(selection: CollectionSelection, folder: string, identity: WriteIdentity) {
  const active = selection.source();
  const target = typeof active === 'string' ? undefined : selection.writeTarget();
  if (typeof active !== 'string' && !target) {
    throw new RecordSelectionError('WEBDAV_RECONNECT_REQUIRED', 'Reconnect to the WebDAV collection in MCP settings.');
  }
  const root = await collectionRoot(folder);
  const scope = JSON.stringify([root, target?.endpoint, target?.account, target?.revision]);
  return {
    scope, source: target ? active : root,
    recover: () => target ? resumeWebDavWrite(root, target, identity) : runWriteJournal(root, identity),
    proofs: (archived: string) => target ? savedWebDavOccurrenceProofs(root, target, archived) : savedOccurrenceProofs(root, archived),
    async prepare(plan: CollectionWrite, preview: string): Promise<CollectionWriteApproval> {
      if (target) {
        const approved = await prepareWebDavWrite(target, plan, `WebDAV collection: ${target.endpoint}\n\n${preview}`).catch((error: unknown) => {
          if (error instanceof WebDavWritePreparationError) throw new RecordSelectionError(error.code, error.message);
          throw error;
        });
        return { preview: approved.preview, apply: (report) => applyWebDavWrite(root, target, identity, approved, report) };
      }
      return {
        preview,
        apply: (report) => typeof selection.source() === 'string'
          ? applyCollectionWrite(root, plan, identity, report) : Promise.resolve({ status: 'conflict' }),
      };
    },
  };
}

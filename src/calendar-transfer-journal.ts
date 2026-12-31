import { editableFiles } from '@plaindo/gtdtxt-core';
import { z } from 'zod';

import { collectionState } from './private-collection-state.js';

export const calendarRef = z.object({
  id: z.string().length(64), accountId: z.string().length(64),
  calendar: z.string(), url: z.string(), data: z.string(), etag: z.string().optional(),
});
const recordRef = z.object({
  file: z.enum(editableFiles), raw: z.string(), revision: z.string(), before: z.string().nullable(),
});
const common = {
  id: z.uuid(), fingerprint: z.string().length(64), preview: z.string(),
  status: z.enum(['prepared', 'destination_saved']),
  destinationTag: z.string().optional(),
};
const webDavScope = {
  endpoint: z.string().url(),
  account: z.string(),
  settingsRevision: z.uuid(),
};
const remote = z.strictObject({
  ...webDavScope,
  beforeTag: z.string().nullable(),
  after: z.string(),
  phase: z.enum(['ready', 'attempting', 'saved']),
  afterTag: z.string().optional(),
});

const transfer = z.discriminatedUnion('direction', [
  z.object({ ...common, direction: z.literal('task_to_event'), source: recordRef, destination: calendarRef, webDav: remote.optional() }),
  z.object({ ...common, direction: z.literal('event_to_task'), source: calendarRef, destination: recordRef, webDav: remote.optional() }),
  z.object({ ...common, direction: z.literal('event_to_event'), source: calendarRef, destination: calendarRef }),
]);
const receipt = z.object({ id: z.uuid(), fingerprint: z.string().length(64), status: z.literal('completed'),
  webDav: z.object(webDavScope).optional(),
  verifiedTransfer: transfer.optional() });
const journal = z.strictObject({ version: z.literal(1), transfers: z.array(z.union([transfer, receipt])) });
export type CalendarTransfer = z.infer<typeof transfer>;
type TransferEntry = CalendarTransfer | z.infer<typeof receipt>;

export async function readAllCalendarTransfers(root: string) {
  const path = await collectionState(root, 'calendar-transfers', false);
  const value = await path?.read();
  return value === undefined ? [] : journal.parse(value).transfers;
}

export async function readCalendarTransfers(root: string, scope?: { endpoint: string; account: string }) {
  return (await readAllCalendarTransfers(root)).filter((entry) => {
    const remote = 'webDav' in entry ? entry.webDav : undefined;
    return remote ? scope?.endpoint === remote.endpoint && scope.account === remote.account : !scope;
  });
}

export async function withCalendarTransfers<T>(root: string, work: (
  transfers: TransferEntry[], save: (transfers: TransferEntry[]) => Promise<void>,
) => Promise<T>): Promise<T> {
  const path = await collectionState(root, 'calendar-transfers', true);
  if (!path) throw new Error('The private calendar transfer journal is unavailable.');
  const release = await path.lock();
  if (!release) throw new Error('Another calendar transfer is in progress.');
  try {
    const value = await path.read();
    const transfers = value === undefined ? [] : journal.parse(value).transfers;
    return await work(transfers, (updated) => path.save(journal.parse({ version: 1, transfers: updated })));
  } finally { await release(); }
}

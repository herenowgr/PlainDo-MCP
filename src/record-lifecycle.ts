import { randomUUID } from 'node:crypto';

import { acceptedContent } from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';
import { activateTicklers, archiveClosedRecord, archiveOrigin, canRestoreAsDuplicate, closeRecordChange, closureImpact,
  collectionFiles, dependencyIds, isCalendarDate, metadataValues, parseDocument, readRecords, restoreRecord, unchangedSuccessor } from '@plaindo/gtdtxt-core';
import type { Collection, CollectionFile, LocatedRecord, OccurrenceProof } from '@plaindo/gtdtxt-core';
import { z } from 'zod';

import { requestApproval } from './approval.js';

import { collectionDate } from './collection-date.js';
import type { CollectionSelection } from './collection-selection.js';
import { collectionPreview } from './collection-write.js';
import { collectionWriteSession } from './collection-write-session.js';
import type { CollectionWriteApproval } from './collection-write-session.js';
import type { CollectionWrite } from './collection-write.js';
import { archiveSource, readSelectedRecord, RecordSelectionError, recordSource } from './record-write-input.js';
import { loadTaskCollection } from './task-records.js';
import { writeIdentity } from './write-journal.js';
import type { JournalResult } from './write-journal.js';
import { toolOutput } from './tool-output.js';
import type { recurrenceChoices } from './tool-output.js';

const closureFields = {
  source: recordSource, date: z.string().refine(isCalendarDate).optional(),
  descendants: z.enum(['complete', 'cancel']).optional(), cancel_project_only: z.boolean().optional(),
};
const recurrenceFields = {
  rule: z.string().nullable().optional().describe('A recorded repeat value, or null to complete without repeating.'),
  project: z.string().min(1).nullable().optional().describe('A recorded project tag without +, or null to repeat without a project.'),
};
const recurrenceChoice = z.strictObject(recurrenceFields);
const descendantSource = recordSource.extend({ file: z.literal('todo.txt') });
const actionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('complete'), ...closureFields,
    recurrence: recurrenceChoice.optional(),
    descendant_recurrence: z.array(z.strictObject({ source: descendantSource, ...recurrenceFields })).optional()
      .describe('For Complete all, use the exact source returned for each subtask in descendantChoices.'),
  }),
  z.strictObject({ kind: z.literal('cancel'), ...closureFields }),
  z.strictObject({ kind: z.literal('archive'), source: recordSource }),
  z.strictObject({ kind: z.literal('restore'), source: archiveSource,
    as_copy: z.boolean().optional().describe('Create a separate non-repeating action and keep the archive and successor. Only for a completed recurring occurrence.') }),
  z.strictObject({ kind: z.literal('activate_ticklers') }),
]);
const confirm = z.object({ confirm: z.boolean().describe('Apply the displayed record changes.') });
type Action = z.infer<typeof actionSchema>;
type Plan = CollectionWrite & { preview: string; details: Record<string, unknown> };
type Choices = z.infer<typeof recurrenceChoices>;
type Choice = z.infer<typeof recurrenceChoice>;
type DescendantChoices = { source: z.infer<typeof descendantSource>; title: string; choices: Choices };
type RecurrenceRequest = { status: 'choose_recurrence'; choices: Choices; descendantChoices?: DescendantChoices[] };
type TicklerReport = { activated: number; today: string; blocked?: number; warning?: string };
type DescendantImpact = { line: number; title: string; recurrenceChoices?: Choices; recurrenceWarning?: string };
type SavedProofs = (archived: string) => Promise<OccurrenceProof[]>;

class LifecycleError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function reply(report: Record<string, unknown>, isError = false) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(report) }], structuredContent: report, isError };
}

function makePlan(before: Collection, after: Collection, destination: CollectionFile, source: CollectionFile,
  summary: string, details: Record<string, unknown>): Plan {
  const previous = parseDocument(before[destination]).lines;
  const additions = parseDocument(after[destination]).lines.slice(previous.length);
  const existingLines = new Set(previous.map(({ raw }) => raw));
  const existingIds = new Set(previous.flatMap(({ record }) => record?.metadata.filter(({ key }) => key === 'id').map(({ value }) => value) ?? []));
  if (additions.some(({ record }) => record?.metadata.some(({ key, value }) => key === 'id' && existingIds.has(value)))) {
    throw new LifecycleError('RECORD_ALREADY_PRESENT', 'A matching record is already at the destination. Review the affected lists before retrying.');
  }
  // Records without an ID can legitimately repeat, for example the same errand completed twice in one day.
  const repeated = additions.filter(({ raw, record }) => record && existingLines.has(raw));
  if (repeated.length) {
    summary += `\n${destination} already contains ${repeated.length === 1 ? 'an identical record' : repeated.length + ' identical records'}. `
      + 'Approve only if this is a separate item. Decline if you are retrying an unfinished operation.';
  }
  const changed = collectionFiles.filter((file) => file !== destination && file !== source && before[file] !== after[file]);
  const plan = { before, after, order: [destination, ...changed, source] };
  return { ...plan, details, preview: collectionPreview(plan, summary) };
}

function relatedToRestore(row: LocatedRecord, destination: CollectionFile, records: LocatedRecord[]) {
  const id = metadataValues(row, 'id')[0];
  const references = new Set([...dependencyIds(row), ...metadataValues(row, 'parent')]);
  const project = destination === 'projects.txt' ? row.record.projects[0] : undefined;
  return records.filter((candidate) => {
    if (candidate.file === row.file && candidate.line === row.line) return false;
    if (metadataValues(candidate, 'id').some((value) => references.has(value))) return true;
    if (candidate.file === 'done.txt' || candidate.record.status !== 'open') return false;
    return !!(id && [...dependencyIds(candidate), ...metadataValues(candidate, 'parent')].includes(id) ||
      project && candidate.record.projects.includes(project));
  }).map(({ file, record }) => `- ${file}: ${record.description}`);
}

async function prepareRestore(proofs: SavedProofs, before: Collection, action: Extract<Action, { kind: 'restore' }>, today: string): Promise<Plan> {
  const row = readSelectedRecord(before, action.source);
  const destination = archiveOrigin(row);
  if (!destination || row.record.status === 'open') throw new LifecycleError('INVALID_ARCHIVE_SOURCE', 'Select a closed entry with a valid original list.');
  const records = readRecords(before);
  const asCopy = action.as_copy === true;
  const recurring = canRestoreAsDuplicate(row);
  if (asCopy && !recurring) throw new LifecycleError('INVALID_RESTORE_COPY', 'Only a completed recurring occurrence can be restored as a separate copy.');
  let proof: OccurrenceProof | undefined;
  let successorCount = 0;
  if (recurring && !asCopy) {
    const candidates = (await proofs(row.raw)).flatMap((saved) => {
      const successor = unchangedSuccessor(records, saved);
      return successor ? [{ saved, count: successor.length }] : [];
    });
    if (candidates.length !== 1) {
      throw new LifecycleError('RECURRENCE_PROOF_REQUIRED',
        'The next occurrence could not be verified. Ask whether to create a separate copy without recurrence and keep both existing records.');
    }
    proof = candidates[0].saved;
    successorCount = candidates[0].count;
  }
  const after = restoreRecord(before, row, asCopy ? { duplicateOn: today } : { proof });
  const entries = parseDocument(after[destination]).lines;
  const restored = entries.at(-1)!.raw;
  if (entries.slice(0, -1).some(({ raw }) => raw === restored)) {
    throw new LifecycleError('RECORD_ALREADY_PRESENT', 'A matching record is already at the original list. Review the affected lists before retrying.');
  }
  const related = asCopy ? [] : relatedToRestore(row, destination, records);
  const summary = [
    asCopy ? `Create a separate copy in ${destination} and keep the archive and any successor?` : `Restore this record to ${destination}?`,
    ...(successorCount ? [`Remove the verified next occurrence (${successorCount} record(s)).`] : []),
    ...(related.length ? ['Related records:', ...related] : []),
  ].join('\n');
  const relatedLists = collectionFiles.filter((file) => file !== destination && file !== 'done.txt' && before[file] !== after[file]);
  const plan: CollectionWrite = { before, after, order: asCopy ? [destination] : [destination, ...relatedLists, 'done.txt'] };
  return { ...plan, preview: collectionPreview(plan, summary), details: { destination, record: restored, asCopy, removedSuccessorCount: successorCount } };
}

function selectedRule(choices?: Choices, choice?: Choice) {
  return choices?.rules.find(({ value }) => value === choice?.rule) ??
    (choice?.rule === undefined && !choices?.chooseRule ? choices?.rules[0] : undefined);
}

function missingChoice(choices?: Choices, choice?: Choice): Choices | undefined {
  if (!choices || choice?.rule === null) return;
  const selected = selectedRule(choices, choice);
  if ((choices.chooseRule && choice?.rule === undefined) ||
      (selected && !selected.warning && choices.projects.length > 0 && choice?.project === undefined)) return choices;
}

async function prepare(proofs: SavedProofs, before: Collection, action: Action, today: string): Promise<Plan | RecurrenceRequest | (TicklerReport & { status: 'unchanged' })> {
  if (action.kind === 'restore') return prepareRestore(proofs, before, action, today);
  if (action.kind === 'activate_ticklers') {
    const { collection, activated, blocked } = activateTicklers(before, today);
    const details: TicklerReport = { activated: activated.length, today };
    let prompt = `Move ${activated.length} due ${activated.length === 1 ? 'tickler' : 'ticklers'} into Inbox?`;
    if (blocked.length) {
      const reason = blocked.length === 1
        ? '1 tickler stays in ticklers.txt because moving it would change its title.'
        : `${blocked.length} ticklers stay in ticklers.txt because moving them would change their titles.`;
      prompt += `\n${reason}`;
      // The report points to the lines that remain after any approved moves.
      const skipped = new Set(blocked);
      const lines = parseDocument(collection['ticklers.txt']).lines.flatMap(({ raw }, i) => skipped.has(raw) ? [i + 1] : []);
      details.blocked = blocked.length;
      details.warning = `${reason} Reword ${lines.length === 1 ? 'line' : 'lines'} ${lines.join(', ')}.`;
    }
    if (!activated.length) return { status: 'unchanged', ...details };
    return makePlan(before, collection, 'inbox.txt', 'ticklers.txt', prompt, details);
  }

  const selection = readSelectedRecord(before, action.source);
  const { file } = selection;
  if (action.kind === 'archive') {
    return makePlan(before, archiveClosedRecord(before, selection), 'done.txt', file, `Archive this closed record from ${file}?`, {});
  }

  const completedOn = action.date ?? today;
  const impact: ReturnType<typeof closureImpact> & { recurrenceChoices?: Choices; descendantRecurrence?: DescendantImpact[] } =
    closureImpact(before, selection, action.kind === 'complete' ? completedOn : undefined);
  if (impact.descendants && !action.descendants) {
    throw new LifecycleError('SUBTASK_CHOICE_REQUIRED', `${impact.descendants} open subtask(s). Specify how to close them before previewing.`);
  }
  const recurrence = action.kind === 'complete' ? action.recurrence : undefined;
  if (recurrence && !Object.hasOwn(impact, 'recurrenceChoices')) {
    throw new LifecycleError('RECURRENCE_CHOICE_UNAVAILABLE', 'Explicit repeat choices require the revised Core package.');
  }
  const { recurrenceChoices: choices, descendantRecurrence, ...effects } = impact;
  const childRows = file === 'todo.txt' && action.kind === 'complete' && action.descendants === 'complete'
    ? descendantRecurrence ?? [] : [];
  const childChoices = new Map<number, Choice>();
  const submitted = action.kind === 'complete' ? action.descendant_recurrence ?? [] : [];
  for (const { source, rule, project } of submitted) {
    if (action.source.revision !== source.revision) {
      throw new LifecycleError('RECORD_CONFLICT', 'A selected subtask list has changed. Read it again and choose the repeat settings again.');
    }
    if (childChoices.has(source.line)) {
      throw new LifecycleError('INVALID_DESCENDANT_RECURRENCE', 'Use each offered subtask source at most once.');
    }
    const offered = childRows.find((row) => row.line === source.line)?.recurrenceChoices;
    if (!offered) {
      throw new LifecycleError('INVALID_DESCENDANT_RECURRENCE', 'Choose repeats only for subtasks offered for Complete all.');
    }
    if (rule != null && !offered.rules.some(({ value }) => value === rule)) {
      throw new LifecycleError('INVALID_DESCENDANT_RECURRENCE', 'Choose one of the offered repeat values for the subtask.');
    }
    if (project != null && !offered.projects.includes(project)) {
      throw new LifecycleError('INVALID_DESCENDANT_RECURRENCE', 'Choose one of the offered projects for the subtask.');
    }
    childChoices.set(source.line, { rule, project });
  }
  const pendingRoot = missingChoice(choices, recurrence);
  const pendingChildren = childRows.flatMap(({ line, title, recurrenceChoices }) => {
    const pending = missingChoice(recurrenceChoices, childChoices.get(line));
    return pending ? [{ source: { file: 'todo.txt' as const, line, revision: action.source.revision }, title, choices: pending }] : [];
  });
  if (pendingRoot || pendingChildren.length) return {
    status: 'choose_recurrence',
    choices: pendingRoot ?? { rules: [], chooseRule: false, projects: [] },
    ...(pendingChildren.length ? { descendantChoices: pendingChildren } : {}),
  };

  const outcome = action.kind === 'complete' ? 'completed' as const : 'cancelled' as const;
  const options = {
    outcome, date: completedOn, descendants: action.descendants, cancelExclusive: action.cancel_project_only,
    recurrence, descendantRecurrence: Object.fromEntries(childChoices),
  };
  const result: ReturnType<typeof closeRecordChange> & { nextOccurrences?: string[] } = closeRecordChange(before, selection, options);
  const recurrenceWarning = recurrence?.rule === null ? 'No next occurrence will be created.' :
    selectedRule(choices, recurrence)?.warning ?? effects.recurrenceWarning;
  const childWarnings = childRows.flatMap(({ line, title, recurrenceChoices, recurrenceWarning }) => {
    const choice = childChoices.get(line);
    const warning = choice?.rule === null ? 'No next occurrence will be created.' :
      selectedRule(recurrenceChoices, choice)?.warning ?? recurrenceWarning;
    return warning ? [`${title}: ${warning}`] : [];
  });
  const summary = [
    `${action.kind === 'complete' ? 'Complete' : 'Cancel'} this record?\n`,
    `Open subtasks: ${impact.descendants}. Open dependents: ${impact.dependents}.`,
    ...(recurrenceWarning ? [recurrenceWarning] : []),
    ...childWarnings,
  ].join('\n');
  const plan = makePlan(before, result.collection, 'done.txt', file, summary,
    { impact: { ...effects, recurrenceWarning }, nextOccurrence: result.proof?.next,
      nextOccurrences: result.nextOccurrences ?? result.proof?.next });
  return { ...plan, occurrenceProof: result.proof };
}

function lifecycleResult(result: JournalResult) {
  if (result.status === 'updated') return reply(result.report);
  if (result.status === 'refused') return reply({ code: 'WEBDAV_WRITE_REFUSED', message: result.message }, true);
  if (result.status === 'partial' || result.status === 'unconfirmed') {
    return reply({ code: result.status === 'partial' ? 'PARTIAL_LIFECYCLE' : 'LIFECYCLE_UNCONFIRMED',
      saved: result.saved, pending: result.pending, message: result.message ?? 'Read the affected lists before resolving the unfinished operation.' }, true);
  }
  const code = result.status === 'request_conflict' ? 'REQUEST_ID_CONFLICT' : result.status === 'busy' ? 'RECORD_BUSY' : 'RECORD_CONFLICT';
  return reply({ code, message: 'Reread the collection before retrying.' }, true);
}

type Pending = { fingerprint: string; scope: string; plan: Plan; approval: CollectionWriteApproval; key: string; result?: Promise<ReturnType<typeof reply>> };

export function registerRecordLifecycle(server: McpServer, folder: string, formatter: Intl.DateTimeFormat, selection: CollectionSelection) {
  const requests = new Map<string, Pending>();
  return server.registerTool('apply_record_lifecycle', {
    description: 'Complete or cancel a record, archive a closed record, restore from done.txt, or move due Ticklers to Inbox. When the result is choose_recurrence, ask the user for any missing repeat or project choice using the options returned by the tool. They can also complete without repeating. Submit the user’s choice to obtain the approval preview. For descendantChoices use descendant_recurrence with the exact source of each subtask. Restore requires a recent archived source. Ask before requesting a separate copy of a recurring occurrence. The user approves the collection changes. Reuse the same request ID to retry.',
    inputSchema: z.strictObject({ request_id: z.uuid(), action: actionSchema }),
    outputSchema: toolOutput.apply_record_lifecycle,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, async ({ request_id, action }, ctx) => {
    const fingerprint = JSON.stringify(action);
    const identity = writeIdentity('apply_record_lifecycle', request_id, action);
    try {
      const session = await collectionWriteSession(selection, folder, identity);
      const recovered = await session.recover();
      if (recovered) return lifecycleResult(recovered);
      let request = requests.get(identity.key);
      if (!request) {
        const loaded = await loadTaskCollection(session.source);
        if (loaded.error !== null) return reply({ code: 'COLLECTION_UNREADABLE', message: loaded.error }, true);
        const today = collectionDate(formatter).today;
        const plan = await prepare(session.proofs, loaded.collection, action, today);
        request = requests.get(identity.key);
        if (!request) {
          if ('status' in plan) return reply(plan);
          const approval = await session.prepare(plan, plan.preview);
          request = requests.get(identity.key) ?? { fingerprint, scope: session.scope, plan, approval, key: randomUUID() };
          requests.set(identity.key, request);
        }
      }
      if (request.fingerprint !== fingerprint) return reply({ code: 'REQUEST_ID_CONFLICT', message: 'This UUID already identifies another operation.' }, true);
      if (request.scope !== session.scope) return lifecycleResult({ status: 'conflict' });
      if (request.result) return request.result;
      if (!Object.hasOwn(ctx.mcpReq.inputResponses ?? {}, request.key)) {
        return requestApproval(server, ctx, request.key, { message: request.approval.preview, requestedSchema: confirm });
      }
      const { plan } = request;
      request.result = acceptedContent(ctx.mcpReq.inputResponses, request.key, confirm)?.confirm === true
        ? request.approval.apply({ status: 'applied', ...plan.details, changedFiles: plan.order })
          .then(lifecycleResult).catch(() => reply({ code: 'LIFECYCLE_UNCONFIRMED', message: 'Read the affected lists before retrying.' }, true))
          .finally(() => requests.delete(identity.key))
        : Promise.resolve(reply({ status: 'declined' }));
      return request.result;
    } catch (error) {
      if (error instanceof LifecycleError || error instanceof RecordSelectionError) return reply({ code: error.code, message: error.message }, true);
      const message = error instanceof Error && !(error as NodeJS.ErrnoException).code
        ? error.message : 'Could not prepare the requested lifecycle change.';
      return reply({ code: 'LIFECYCLE_REJECTED', message }, true);
    }
  });
}

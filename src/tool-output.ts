import type { StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import { collectionFiles } from '@plaindo/gtdtxt-core';
import { z } from 'zod';

const file = z.enum(collectionFiles);
const strings = z.array(z.string());
const files = z.array(file);
const count = z.int().nonnegative();
const revision = z.string().regex(/^[a-f0-9]{64}$/u);
const date = z.iso.date();
const today = { today: date, timezone: z.string() };
const optionalDate = { today: date.optional(), timezone: z.string().optional() };
const source = z.object({ file, line: count, revision });
const item = z.object({ line: count, text: z.string(), checked: z.boolean() });
const entries = z.array(z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('item'), item }), z.object({ kind: z.literal('gap') }),
]));
const checklist = z.object({ kind: z.enum(['checklist', 'template']), path: z.string(), entries, revision });
const record = z.object({
  description: z.string(), status: z.enum(['open', 'completed', 'cancelled']), projects: strings, contexts: strings,
  metadata: z.array(z.object({ key: z.string(), value: z.string() })),
  priority: z.string().optional(), creationDate: z.string().optional(), closureDate: z.string().optional(),
  source, id: z.string().optional(), parentId: z.string().optional(), prerequisiteIds: strings.optional(),
  startDate: date.optional(), dueDate: date.optional(), estimateMinutes: z.number().nonnegative().optional(),
  recurrence: z.object({ interval: z.number().positive(), unit: z.enum(['d', 'w', 'm', 'y']), scheduled: z.boolean() }).optional(),
  recurrenceNote: z.string().optional(),
  waitingFor: strings.optional(), horizon: z.int().min(2).max(5).optional(), urls: strings.optional(),
  fileLinks: z.array(z.object({ value: z.string(), path: z.string().nullable(), kind: z.enum(['checklist', 'file']) })).optional(),
  externalLocations: z.array(z.object({ index: count, value: z.string(), path: z.string().nullable() })).optional(),
  archiveSource: file.optional(), originalPriority: z.string().optional(), available: z.boolean().optional(),
  reason: z.string().optional(), warning: z.string().optional(), missingPrerequisites: strings.optional(),
});
const declined = z.object({ status: z.literal('declined') });
const ticklerWarning = { blocked: count.optional(), warning: z.string().optional() };
const path = { path: z.string() };
const requestId = z.uuid();
const toolCall = z.object({ tool: z.string(), arguments: z.record(z.string(), z.unknown()) });
export const recurrenceChoices = z.object({
  rules: z.array(z.object({ value: z.string(), warning: z.string().optional() })),
  chooseRule: z.boolean(), projects: strings,
});
const descendantRecurrenceChoices = z.object({
  source: source.extend({ file: z.literal('todo.txt') }), title: z.string(), choices: recurrenceChoices,
});
const closureImpact = z.object({ descendants: count, dependents: count, exclusive: count, members: count, recurrenceWarning: z.string().optional() });
const affectedFile = z.object({ file: z.string(), state: z.enum(['pending', 'saved', 'conflict', 'busy', 'unreadable']) });

// Every success result is an object. Declare the object root even when the
// underlying schema is a union, so MCP clients validate the actual payload.
function output(schema: z.ZodType): StandardSchemaWithJSON {
  const standard = schema['~standard'];
  return { '~standard': {
    ...standard,
    jsonSchema: {
      input: (options) => ({ ...standard.jsonSchema.input(options), type: 'object' }),
      output: (options) => ({ ...standard.jsonSchema.output(options), type: 'object' }),
    },
  } };
}

export const toolOutput = {
  check_collection: output(z.object({ ...today, folder: z.string(), folderError: z.string().nullable(),
    found: files, missing: files, unreadable: z.array(z.object({ file, reason: z.string() })) })),
  list_tasks: output(z.object({ ...optionalDate, list: z.string(), file, records: z.array(record), availabilityError: z.string().optional() })),
  search: output(z.object({ ...optionalDate, files, records: z.array(record.extend({ file })), availabilityError: z.string().optional() })),
  list_next_actions: output(z.object({ ...today, records: z.array(record), availableContexts: strings.optional() })),
  list_projects: output(z.object({ ...today, projects: z.array(z.object({ description: z.string(), tag: z.string().nullable(),
    openActionCount: count, hasNextAction: z.boolean(), waitingForCount: count, needsAttention: z.boolean(), reason: z.string().optional() })) })),
  read_collection_file: output(z.union([
    z.object({ contexts: strings, catalog: z.literal('contexts.txt'), savedContexts: strings, catalogRevision: revision.nullable(),
      checklists: strings, templates: strings, builtInTemplates: strings }),
    checklist, z.object({ kind: z.literal('template'), name: z.string(), entries }),
    z.object({ ...path, kind: z.literal('text'), text: z.string(), revision }),
    z.object({ ...path, kind: z.literal('attachment') }),
  ])),
  list_collection_attachments: output(z.object({ directory: z.literal('files'), files: z.array(z.object({ ...path, kind: z.enum(['text', 'attachment']) })) })),
  create_checklist: output(checklist),
  delete_record: output(z.union([declined, z.object({ status: z.literal('deleted'), changedFiles: files,
    impact: z.object({ prerequisites: count, children: count, projectLinks: count, areaLinks: count.optional() }) })])),
  edit_record: output(z.union([
    z.object({ status: z.literal('updated'), source, record: z.string() }),
    z.object({ status: z.enum(['unchanged', 'declined']), source }),
  ])),
  edit_record_relationships: output(z.union([declined,
    z.object({ status: z.enum(['updated', 'unchanged']), changedFiles: files, source, record: z.string() })])),
  organize_record: output(z.union([declined,
    z.object({ status: z.literal('organized'), destination: file, record: z.string(), changedFiles: files })])),
  rename_tag: output(z.union([declined, z.object({ status: z.enum(['renamed', 'unchanged']),
    kind: z.enum(['context', 'project']), from: z.string(), to: z.string(),
    changedFiles: z.array(z.union([file, z.literal('contexts.txt')])) })])),
  apply_record_lifecycle: output(z.union([declined, z.object({ status: z.literal('unchanged'), activated: count, today: date, ...ticklerWarning }),
    z.object({ status: z.literal('choose_recurrence'), choices: recurrenceChoices,
      descendantChoices: z.array(descendantRecurrenceChoices).optional() }),
    z.object({ status: z.literal('applied'), changedFiles: files, impact: closureImpact.optional(), nextOccurrence: strings.optional(),
      nextOccurrences: strings.optional(),
      destination: file.optional(), record: z.string().optional(), asCopy: z.boolean().optional(),
      removedSuccessorCount: count.optional(), activated: count.optional(), today: date.optional(), ...ticklerWarning })])),
  add_to_inbox: output(z.object({ status: z.enum(['added', 'declined']), file: z.literal('inbox.txt'), record: z.string() })),
  set_checklist_item: output(z.object({ ...path, status: z.enum(['updated', 'unchanged']), revision, item })),
  update_checklist: output(z.union([
    z.object({ ...path, status: z.enum(['updated', 'unchanged']), revision, entries }),
    z.object({ ...path, status: z.enum(['deleted', 'declined']) }),
  ])),
  weekly_review: output(z.union([
    z.object({ status: z.literal('choose_checklist'), checklists: strings }),
    z.object({ ...path, status: z.literal('ambiguous_review') }),
    z.object({ ...path, status: z.literal('missing_checklist'), start: toolCall.optional() }),
    z.object({ ...path, status: z.literal('reset_required'), revision, reviewDate: date, prepare: toolCall }),
    z.object({ ...path, status: z.literal('reset_unverified'), revision, reviewDate: date }),
    z.object({ ...path, status: z.enum(['ready', 'complete', 'empty_checklist']), revision,
      items: z.array(item), nextItem: item.nullable(), progress: z.object({ checked: count, total: count }),
      guidance: z.object({ read: z.array(toolCall).optional(), writes: strings.optional(), external: z.string().optional() }).optional(),
      markDone: toolCall.optional() }),
  ])),
  prepare_weekly_review: output(z.object({ ...path, status: z.enum(['prepared', 'already_prepared', 'declined']), warning: z.string().optional() })),
  write_collection_file: output(z.union([
    z.object({ ...path, status: z.literal('declined') }),
    z.object({ ...path, status: z.enum(['created', 'updated', 'unchanged']), revision: revision.nullable() }),
  ])),
  recover_interrupted_file: output(z.object({ ...path, status: z.enum(['restored', 'declined']) })),
  list_pending_writes: output(z.object({ unreadable: z.array(requestId), operations: z.array(z.object({
    requestId, tool: z.string(), files: z.array(affectedFile), relatedConflicts: files, description: z.string().optional(),
    status: z.enum(['ready', 'busy', 'conflict', 'unreadable']), nextAction: z.enum(['resume', 'wait', 'review']),
  })) })),
  resume_pending_write: output(z.union([
    z.object({ status: z.enum(['declined', 'already_completed', 'dismissed']), requestId }),
    z.object({ status: z.literal('resumed'), requestId, result: z.record(z.string(), z.unknown()) }),
  ])),
};

export function toolError(code: string, message: string) {
  return { content: [{ type: 'text' as const, text: message }], structuredContent: { code, message }, isError: true as const };
}

# PlainDo-MCP documentation

## Scope

PlainDo-MCP is a local MCP server for desktop clients. The current development build reads the selected collection, supports approved Inbox capture and record changes, and can complete, cancel, archive, restore, and activate due Ticklers. It manages local notes, contexts, and checklists. The next Windows executable is planned to include the remaining local write workflows. The first platform is Windows x64 for ChatGPT desktop / Codex and Claude Desktop. The client launches the server as a child process over `stdio`. PlainDo and the server can read the same collection and apply the same GTD.txt rules through the shared core. The [GTD.txt protocol](https://github.com/herenowgr/GTD.txt/blob/main/README.md) defines collection syntax and record semantics.

Testers should start with a disposable copy of the sample collection and dedicated test calendars, especially when testing writes. [GTD.txt sample collection](https://github.com/herenowgr/GTD.txt/tree/main/examples)

## Server startup

The TypeScript project uses the [MCP TypeScript SDK v2](https://ts.sdk.modelcontextprotocol.io/v2/get-started/first-server) and requires Node.js 22.18 or later in the Node 22 line, or Node.js 24 and later. Launch the built entry point with `node dist/server.js --folder <folder>`. The server identifies itself as `plaindo-mcp`, accepts MCP initialization and ping requests, and uses stdout for MCP messages. A missing `--folder` argument or an invalid time zone is reported on stderr and exits with status `1`.

The standalone Linux builds run on x64 and ARM64 Linux with glibc and embed Node.js. Both accept the same `check`, `--folder` and `--timezone` arguments as the Windows executable. The Claude Desktop bundle runs the same entry point with the desktop client's Node.js runtime. Linux package tests cover the MCP SDK connection. Interactive Linux desktop client validation is pending.

The macOS build targets Apple Silicon and Intel with the same arguments and MCP tools. Candidate builds run separately on both architectures. The Claude Desktop extension uses one architecture-independent Node.js bundle. Native package verification and interactive client testing are required before advertising macOS support.

## Collection access

The `--folder` argument identifies the default local collection and its MCP settings profile. Relative paths resolve from the launching process's working directory. Quote paths containing spaces when entering the command in a shell. The reader opens the nine [recognized list files](https://github.com/herenowgr/GTD.txt/blob/main/README.md#the-files) as UTF-8 text and preserves their line endings. A missing list is equivalent to an empty list. A list entry that is unreadable, linked elsewhere, or not a regular file is reported separately. The local reader verifies the collection identity and compares the opened file handle with the expected path before and after reading. Local reads reject symbolic links, junctions and files with additional hard-link aliases. If the folder cannot be opened, the diagnostic reports a folder error. Each read call reads fresh data and leaves the files unchanged.

## Collection settings

Ask the client to open MCP settings using `open_mcp_settings` and open the five-minute link in your local browser. **Collection** manages storage. **Calendar** opens the separate CalDAV settings. To read a WebDAV collection, enter an HTTPS URL, username and password in the browser, then choose **Test connection**, browse the returned directories and choose **Use this collection**. Connection testing, browsing and choosing a directory send read requests only. Use `mcp_setup_status` to confirm that the settings were saved.

You can give the client an HTTPS WebDAV address without credentials or tokens. The `webdav_url` argument prefills the Collection form. The connection starts when you enter credentials in the browser and select **Test connection**.

WebDAV mode supports collection diagnostics, lists, search, Next Actions, projects, the task section of Today, notes, checklists, attachment references and read-only Weekly Review. After approval, MCP can capture, edit, move, complete, restore or delete records, rename tags, transfer tasks to or from CalDAV, and undo the latest supported change. Updates and deletes of existing resources require strong ETags. The server verifies the destination before removing a transfer source.

Retry an unconfirmed capture with the same `request_id`. The server checks its outcome and sends the approved line again only while the Inbox still has the approved version. If the server refuses a write, for example because a list is locked (HTTP 423), the tool names the list and the reason. `WEBDAV_WRITE_REFUSED` and `WEBDAV_CAPTURE_DENIED` mean that the refused write changed nothing. Reread the list after an unconfirmed direct edit. Use `list_pending_writes` and `resume_pending_write` to review and approve recovery of a multi-file task operation. A partly saved operation stays resumable while the remaining lists match the approved versions. Set `dismiss` to stop tracking an operation that cannot continue. Use `list_calendar_transfers` and the original operation ID for an interrupted calendar transfer. MCP preserves a newer version and reports a conflict when the approved versions fail verification. Recoverable list operations and Undo belong to the selected WebDAV account and collection. File and checklist writes and standalone relationship edits use the local collection. Select **Local folder → Use local folder** to resume it. Calendar accounts have separate settings.

The **Remember password on this device** option stores the password in the operating system's credential store. A password kept only for the current process requires reconnecting after restart. A failed or unavailable WebDAV connection is reported against the remote collection.

## Date and time zone

`--timezone <IANA time zone>` overrides the host's default time zone. The date is determined at the start of each diagnostic call. Results include `today` as `YYYY-MM-DD` and `timezone` as the effective IANA identifier.

For new record lines drafted in chat for manual copying, the server instructs the assistant to call `check_collection` and use its `today` value as the creation date on every line, including projects and tasks. Put the date after a leading priority, or first if no priority is present. Honor an explicit requested creation date or omission; preserve the dates or absence of dates on existing records. Drafting copyable lines does not authorize file writes. The server already supplies the creation date for new records created through `add_to_inbox` and `organize_record`. Dates remain optional in the GTD.txt protocol; these instructions guide client output rather than changing the file format.

## Collection diagnostics

The MCP tool `check_collection` takes no arguments and declares `readOnlyHint: true`. It returns `folder`, `today`, `timezone`, `found`, `missing`, `unreadable`, and `folderError`. The file lists use the protocol filenames. An `unreadable` entry includes its filename and a reason code. On a folder error, `folderError` is a reason code and the three file lists are empty. Otherwise `folderError` is `null`. Diagnostics report filenames and status without including task text.

Lists that contain malformed UTF-8 report `INVALID_UTF8`. A malformed list cannot establish that a prerequisite is missing. Action availability requires readable collection data.

Run the same diagnostic with `node dist/server.js check --folder <folder>` or with `plaindo-mcp check --folder <folder>` when the executable is installed. The CLI writes the report as JSON. A folder error or an unreadable list sets the MCP result's `isError` and makes the CLI exit with status `1`. Missing lists alone are a successful result.

## Capture to Inbox

`add_to_inbox` takes `text` and `request_id`. `text` is a single nonblank line of up to 4,096 UTF-16 code units, without control characters or line separators. The server trims surrounding whitespace and adds the creation date in the configured time zone, preserving any leading priority before that date. `request_id` is a UUID unique to the capture. A client reuses that ID and the same text when retrying the call.

The server asks the client to present the exact new line using MCP form elicitation. The write requires an accepted form with `confirm` set to true. A declined or cancelled form leaves Inbox unchanged. A client that does not advertise support for approval forms receives `APPROVAL_FORM_UNAVAILABLE` wherever a form is required. The request makes no new change. The tested Claude Desktop conversation could read the collection and toggle saved checklist items, but did not advertise approval forms for Inbox capture.

The tool returns `status`, `file`, and `record`. `added` means one line was appended, creating `inbox.txt` if needed. The existing bytes stay in place and the appended text follows the existing line-ending and final-newline conventions. `declined` means the form did not authorize a write. `write_failed` means the write outcome could not be confirmed, and the client should read Inbox before starting a new capture. The writer rejects non-regular files and file links.

Retry with the same request ID and text after a lost response. The local write journal resumes an approved capture or returns its saved receipt without appending another line. Reusing an ID with different text produces an error. Capture approval, decline, and retry have been verified with the SDK test client over `stdio` using the standalone Windows executable and the unpacked Claude bundle. Verification in the interactive desktop clients is pending.

## List tasks

`list_tasks` accepts one required `list` argument and declares `readOnlyHint: true`. Use a recognized list name without `.txt`: `inbox`, `todo`, `projects`, `waitingfor`, `somedaymaybe`, `ticklers`, `reference`, `horizons`, or `done`. For example, `{"list":"waitingfor"}` returns records from `waitingfor.txt`. For open actions in `todo`, the result includes `today`, `timezone`, and the availability fields from the shared PlainDo rules. If another list is unreadable or the action list changes during the check, the selected list still loads and `availabilityError` explains why derived fields were omitted.

The result contains `list`, `file`, and `records`. Only the requested file is read. Records come from the shared PlainDo parser in file order, with blank lines omitted. The tool description explains the role of each list so the client can select it from a natural-language request. Closed and cancelled entries are returned with their status.

A missing list returns an empty `records` array. The tool rejects unrecognized list names at argument validation. An unreadable requested list or a folder that cannot be opened produces a tool error. Problems with another list do not prevent reading the requested list.

## Record fields

Tools advertise an object-root `outputSchema` through `tools/list`. A successful tool call returns a `structuredContent` object that the server validates against that schema. Most tools also return a JSON text representation. `today` returns a readable Markdown agenda in its text content and the full result in `structuredContent`. Server-side validation of tool arguments and MCP input-required responses are separate from the successful output schema.

For application errors, use `isError` and inspect `structuredContent.code` when present. Optional fields such as `field`, `path`, and recovery details identify what to reread. `check_collection` returns its diagnostic object on both success and failure. Protocol validation errors from the SDK can be text-only. An `isError` response does not imply that a previously approved operation left no changes. For an unconfirmed write, inspect the collection and retry with the original request ID instead of issuing a new write. The caller should apply its own user-approval policy to every write-capable tool, including checklist tools that do not request an MCP form.

`list_tasks`, `search`, and `list_next_actions` return the same record fields in `structuredContent`. Each record contains `description`, `status` (`open`, `completed`, or `cancelled`), `projects`, `contexts`, and `metadata`. The parser supplies `priority`, `creationDate`, and `closureDate` when present. `metadata` keeps the original parsed key and value pairs in order, including repeated, invalid, and unknown fields. The tools also expose the following fields when applicable.

| Field | Interpretation |
| --- | --- |
| `id`, `parentId` | String values from a single `id:` or `parent:` field respectively. |
| `prerequisiteIds` | IDs from `after:` fields, split at commas. Use `list_next_actions` for availability after dependencies and other blockers are evaluated. |
| `startDate`, `dueDate` | A single valid `t:` or `due:` date respectively, in `YYYY-MM-DD`. |
| `warning` | A duplicate or invalid deadline outside `done.txt` is reported alongside any relationship warning. The action stays available if no other rule blocks it. An unclear deadline does not set `dueDate` or make the item overdue. |
| `estimateMinutes` | The first `est:` value when usable under the shared PlainDo rule. Hours are converted to minutes. |
| `recurrence` | `{ interval, unit, scheduled }` from the first `rec:` value when valid. `unit` is `d`, `w`, `m`, or `y`, and `scheduled` is true for the `+` form. Additional `rec:` values remain in `metadata`. |
| `recurrenceNote` | Explains what happens on completion for an open top-level recurring action when its date fields are missing, ambiguous, or invalid. A completion-relative repeat without dates creates a start date. A scheduled repeat without dates or a repeat with ambiguous dates creates no successor. |
| `waitingFor` | Display values from `who:` fields, with underscores decoded as spaces by the shared rule. |
| `horizon` | A single valid `h:` level from 2 through 5 in `horizons.txt`. Duplicate or invalid levels remain in the stored text without a derived `horizon` value. Outside Horizons, the revised Core reads `h:` as description text. |
| `urls`, `fileLinks` | `urls` preserves `url:` values. Each `fileLinks` entry contains the original `value`, the decoded collection-relative `path` or `null` for an invalid path, and `kind` (`checklist` or `file`). Listing a reference leaves the linked file unopened. |
| `archiveSource`, `originalPriority` | For `done.txt` records, `archiveSource` comes from a single recognized `from:` source and defaults to `todo.txt` when the field is absent. `originalPriority` uses the priority after `x ` when the installed Core recognizes it, and falls back to one valid legacy `pri:` value. |
| `externalLocations` | Each `path:` field is returned in record order with its zero-based `index`, original `value`, and decoded absolute `path` or `null` for an invalid value. This is record metadata. Filesystem reads are limited to files within the configured collection. |
| `source` | The `file`, zero-based physical `line`, and `revision` of the list at read time. `revision` is the SHA-256 digest of the UTF-8 list contents, including a leading BOM if present. Pass this object unchanged to select a record for editing. |

## Edit an existing record

`edit_record` accepts the `source` object from `list_tasks`, `search`, or `list_next_actions`, an optional `description`, and optional `fields`. Supported fields are `projects`, `contexts`, `priority`, `t`, `due`, `est`, `rec`, `who`, `h`, `url`, and `file`, subject to the shared PlainDo rules for the current list. Supply only the fields to change. Provide space-separated tags and arrays of individual links. An empty field value or link array clears that field.

To change one local file link, supply `file_link` with `action` (`link` or `unlink`) and a literal collection-relative `path`. The `link` action checks that the target is an existing regular collection file or saved checklist and encodes the path for `file:`. The `unlink` action removes the first matching link even if the target has gone missing. Other links and the target file remain unchanged. Supply either `file_link` or a replacement `fields.file` array in one edit. Use literal collection-relative paths in the replacement array, or prefix an encoded stored value with `file:`. Both `files/Plan%41.txt` and `file:files/Plan%2541.txt` refer to the file whose name contains the literal characters `%41`.

To change one external location, supply `external_location` with `action: "link"` and a literal absolute `path`, or with `action: "unlink"` and the `index` from `externalLocations` in the same record read. Linking stores an encoded `path:` value. Unlinking removes the selected occurrence, including an invalid or unavailable path. The before-and-after approval applies to the record only. Use `read_collection_file` for collection-relative `file:` links and checklists.

This operation edits one open record in its current list using the shared PlainDo editor. The server presents the original and proposed line using MCP form elicitation. Approval writes the revised line and returns `updated` with the new `source` and stored `record`. No effective change returns `unchanged`. Declining returns `declined` and leaves the file intact. If the list changes after the selected revision, including during approval, the tool returns `RECORD_CONFLICT`; reread the list and review the selection before retrying. Unknown metadata, unrelated records, the BOM, and their line endings are preserved. Edits to the text of the selected record follow the PlainDo editor's formatting rules. Moving records and changing a project's primary tag across lists require separate operations.

Keep phone prefixes such as `+30` in the description. A `+` followed only by ASCII digits stays in the description. Use project tags such as `+2027Plan` in `fields.projects`, in a `rename_tag` project target, or in a project filter for `search` or `list_next_actions`.

## Edit relationships in place

`edit_record_relationships` requires a `request_id` UUID and the `source` of an open record from a recent read. Supply `parent` to replace the parent or pass `null` to clear it. Supply `after` to replace the entire prerequisite list or pass an empty array to clear it. An omitted field keeps its current links. The record stays on the same line in the same list. Its existing ID and unrelated metadata are preserved.

Select each target by a unique `{ id }` or by a recent record `source`. A parent must be an open action in `todo.txt`, and only an open action in that list can receive a parent. An action in `todo.txt` or a project in `projects.txt` can depend on an action or project, including an archived prerequisite with an existing unique ID. When an eligible target is selected by source and has no ID, the shared PlainDo editor assigns one. The tool rejects missing or ambiguous IDs with `RELATIONSHIP_TARGET_MISSING` or `RELATIONSHIP_TARGET_AMBIGUOUS`. The shared editor checks cycles, allowed lists, and recurrence constraints. An invalid edit returns `INVALID_RELATIONSHIP` with the affected field when the editor identifies it.

With the revised Core, new IDs use the assigning list's prefix and random digits. The editor checks all nine lists, including references to absent records, before assigning an ID. A new prerequisite link must use a valid protocol ID. Existing IDs are preserved during moves and archival.

When reading an imported action, project, or horizon, report a malformed applicable `parent:` or `area:` ID in `warning` and preserve it in `metadata`. The link stays inactive even when a legacy record has the same ID. A valid ID is eligible according to the target's current list and the relationship rules.

The approval form includes every proposed line change, including assigned IDs. Declining returns `declined` and leaves the lists untouched. With approval, the server verifies the collection against the preview and writes other affected lists before the selected record's list. Success returns `status: "updated"`, the new `source`, the stored `record`, and `changedFiles`. An edit with no changes returns `unchanged` without presenting a form. A stale selection or preview returns `RECORD_CONFLICT`. `PARTIAL_RELATIONSHIP_EDIT` and `RELATIONSHIP_EDIT_UNCONFIRMED` report interrupted or uncertain outcomes. Review the affected lists and retry with the original request ID and arguments to recover an approved edit.

## Organize records

To defer an open project, use `organize_record` with its current source from `projects.txt` and `destination: "somedaymaybe.txt"`. The proposed move keeps its existing tag, ID, and creation date. Open actions and Waiting For records keep their project tags and follow the usual availability rules. If the project has fields the destination cannot use, the user must explicitly approve their removal before the move. To resume the project, move the deferred record back to `projects.txt`; the active tag must be unique.

`organize_record` creates an open record in an active list or moves an existing open record to another active list. Supply `destination` and a `request_id` UUID. To move, also supply `source` from a recent record read. To create, omit `source` and give a `description`; the server adds the collection's current date. Use the same `fields` as `edit_record` for metadata, contexts, and project membership. The permitted moves and list-specific metadata follow the shared PlainDo editor. `remove_incompatible` explicitly allows removal of metadata that the destination does not accept. The approval preview shows those removals.

Optional `parent` and `after` link related records by existing `id` or by a `source` object from a recent record read. The shared editor allocates missing IDs for eligible referenced records and preserves the moved record's ID, creation date, and unchanged fields. Set `parent` to `null` or `after` to an empty array to clear the respective link. If either is omitted, the current link is kept wherever the destination supports it.

When moving an action out of `todo.txt`, the shared editor checks the collection for open subtasks with `parent:` links to that action. If any remain, the move stops before approval or writing and reports that the subtask relationships must be resolved. The client supplies the usual record source and destination.

The client displays an MCP approval form showing the list changes. The server checks that the collection still matches that preview, writes the destination first, then any additional affected lists, and removes the original from the source last. A successful response returns `status: "organized"`, `destination`, `record`, and `changedFiles`. A rejected approval returns `declined` and leaves the lists untouched. A change before the first write returns `RECORD_CONFLICT`. If a later write fails, `PARTIAL_ORGANIZATION` reports confirmed and pending files and keeps the original when the removal fails. Retry the same approved operation with the same request ID after checking the affected lists. A matching record already at the destination is flagged when preparing a new operation.

## Rename a context or project tag

`rename_tag` accepts a `request_id` UUID and a `change` object. Names are case-sensitive. The prefix is optional in the input.

| `change.kind` | Inputs and behavior |
| --- | --- |
| `context` | Supply `from` and `to`. The old name must be saved in `contexts.txt` or used by a record. Replace exact context tokens across the collection, including archived records. Replace the saved context name in `contexts.txt` or add it if it was only used on records. The server creates the catalog if necessary. Unrelated contexts, metadata, comments, and line endings are preserved. Reserved energy tags are excluded. |
| `project` | Supply the `source` of an open record with one project tag in `projects.txt` and the new tag as `to`. Rename the project and replace exact references on open records in active lists under the shared PlainDo rules. Closed and archived records retain their historical tag. Other tags, metadata, IDs, and links are preserved. |

The server refuses an existing destination context or a conflicting active project tag. A missing context returns `CONTEXT_NOT_FOUND`, and an existing destination context returns `CONTEXT_ALREADY_EXISTS`. A stale project selection returns `RECORD_CONFLICT`. A valid rename with the same name returns `unchanged` without approval.

The approval form shows the affected lines in every file. The server checks the files against the preview before writing. It writes the context catalog or the selected project list after updating other affected lists. Success returns `status: "renamed"`, `kind`, `from`, `to`, and `changedFiles`. A declined form leaves the collection unchanged. `PARTIAL_TAG_RENAME` and `TAG_RENAME_UNCONFIRMED` report interrupted or uncertain outcomes. Retry the original approved request after reviewing the affected files.

## Delete a record

When Core reports active links to an area of focus, the approval shows their count. Deleting the area leaves those references in the project records. They become inactive until the area is restored. The result and any replay include that count in `impact.areaLinks` when present.

`delete_record` requires `source` from a recent record read and a `request_id` UUID. It can delete an open record or an archived record in `done.txt`. A closed record in another list must be archived first. Before writing, the server asks for approval using an MCP form that shows the selected record, the counts of affected prerequisite, child, and project membership records, and the proposed line changes. Declining leaves the collection unchanged.

Deletion uses the shared PlainDo rules. It removes the selected ID from referencing `after:` fields and preserves their remaining IDs. It clears `parent:` links to the deleted record and, for an active project, removes only that project's tag from its open members. A referenced record with an ambiguous ID cannot be deleted until the ambiguity is resolved. Other records, tags, and attached files are preserved.

When validating the revised Core package, check that deleting a project preserves the tags of imported actions with unresolved project membership, including actions that also have a prerequisite link to the deleted project. Only that prerequisite link is removed from such an action.

Before writing, the server checks that the collection still matches the approved preview. It applies reference changes before removing the selected record when multiple lists are involved. A successful response returns `status: "deleted"`, `impact`, and `changedFiles`. A stale preview returns `RECORD_CONFLICT`. `PARTIAL_DELETION` and `DELETION_UNCONFIRMED` report an unfinished or uncertain outcome. Reread the affected lists and retry with the original request ID and inputs to resume a compatible pending deletion.

## Complete, cancel, archive, restore, and activate Ticklers

`apply_record_lifecycle` accepts a `request_id` UUID and an `action` object. The client presents the proposed line changes on an approval form before writing. A declined form leaves the collection unchanged.

With the revised Core, `complete` returns `status: "choose_recurrence"` with the recorded rules and project tags when the user has a choice to make. This response makes no changes. Ask the user, then send `action.recurrence.rule` with the exact repeat value or `null` to complete without repeating. For a successor with several recorded project tags, set `action.recurrence.project` to the chosen tag without `+`, or `null` to repeat without a project. A choice request can reuse the same request ID until the server prepares the approval form. The approval plan and any subsequent retry use the same choice and request ID.

When `descendants` is `"complete"`, `choose_recurrence` can also return `descendantChoices` with each subtask's `source`, `title`, and `choices`. The root `choices` has empty rule and project lists when only subtasks need decisions. Ask for a decision on each subtask shown. Resubmit the choices in `action.descendant_recurrence` as entries with the exact returned `source` and the selected `rule` or `project`. Use `rule: null` to complete that subtask without repeating and `project: null` to repeat without a project. Keep choices already supplied when resubmitting to resolve additional choices. If the record sources are stale, read the current collection and confirm the choices again before preparing the write.

| `action.kind` | Behavior |
| --- | --- |
| `complete`, `cancel` | Close an open action, project, or Waiting For record selected by `source`. `date` defaults to the current date in the collection time zone. If the record has open subtasks, specify `descendants: "complete"` or `"cancel"`; cancelling the parent supports only `"cancel"`. `cancel_project_only` optionally cancels eligible tasks linked exclusively to the closing project. Other members keep their project tags. Shared PlainDo rules govern prerequisites and subtask constraints. |
| `archive` | Move a closed record selected by `source` from an active list to `done.txt`, preserving the existing closure and creation dates and adding the source when applicable. |
| `restore` | Reopen a closed record selected by a recent `source` from `done.txt`. A completed recurring occurrence may also be copied as a separate non-repeating action using `as_copy: true` after the user chooses that option. |
| `activate_ticklers` | Move eligible Ticklers with one valid `t:` date on or before the current collection date into `inbox.txt`. Keep their creation dates, IDs, and other metadata and remove the consumed `t:`. If none are eligible, return `unchanged`. |

Removing a leading `t:` can turn part of a title into a creation date or priority. These Ticklers stay in place. The result gives the number moved in `activated` and, when a title needs editing, the count in `blocked` and a `warning` with one-based line numbers in the remaining `ticklers.txt`. If all due items would change title, `unchanged` needs no approval or write. In a mixed batch the approval form reports both counts and shows only the proposed moves.

The MCP follows the pinned Core's recurrence rules. Completing an eligible action in `todo.txt` creates one next occurrence. When completing a parent and its open subtasks together, each eligible completed action creates its own successor. `nextOccurrences` reports all successors and `nextOccurrence` reports the selected action's successor used for restore verification. Completing a record in another list preserves `rec:` in the archive and creates no next occurrence. Remaining prerequisites can block completion, and cancellation creates no successor. The form shows the number of open subtasks and dependents and the applicable recurrence warnings.

If a projected repeat date or subtask date falls outside years 0001–9999, the form explains that the record will be archived with its original repeat field and no successor.

Restoring uses the original list from `from:`, with `todo.txt` as the default. It restores positional priority and keeps the original creation date, ID, and applicable metadata, while removing archive fields and the closure prefix. The preview shows the destination, the removed archive line, related records, and any successor lines to be removed. The shared restore rules check parent links, ID ambiguity, project tag uniqueness, and cycles before the approval form.

After completing an eligible recurring action, the MCP saves the original archive line and generated successor lines with its write receipt. A normal restore of a completed recurring occurrence requires that local receipt and a unique verified successor tree. The successor records must still be open and unchanged, and no record outside that tree may refer to them. The server removes the verified successor when writing the restored action. If the receipt is missing, the successor has changed, or its relationships cannot be verified, the tool returns `RECURRENCE_PROOF_REQUIRED`. An explicit copy keeps the archive and any successor and creates a new action dated today without the old ID, parent, or recurrence. A successful restore reports `destination`, `record`, `asCopy`, and `removedSuccessorCount`.

Before writing, the server verifies the collection against the approved preview. Closing, archiving, and activating Ticklers write the archive or Inbox first and the selected source list last. The result returns `status: "applied"`, `changedFiles`, and the applicable operation details. `RECORD_CONFLICT` reports a changed collection. If a record without an ID has an identical copy at the destination, the approval form says so and asks whether it is a separate item. `PARTIAL_LIFECYCLE` reports confirmed and pending files when an operation stops after some writes. Reuse the request ID and inputs to resume an interrupted write. The tool reports `RECORD_ALREADY_PRESENT` when the destination already contains the record's ID, or when restoring would duplicate a line in the original list.

Restore writes the original list before removing the archive line. Like other collection-wide writes, it rechecks the revisions of the lists it read, including lists that can gain a new reference to a successor.

## Recover interrupted writes

For `add_to_inbox`, `edit_record_relationships`, `organize_record`, `rename_tag`, `delete_record`, `apply_record_lifecycle`, and `create_checklist`, the server saves the approved write plan in `.gtd/mcp/` inside the configured collection before writing its files. A plan records each affected file's previous revision and intended contents. Plans based on the full collection also record revisions for the other lists. Creation plans record the reserved path. On success, the server replaces the plan with a receipt that records the result. The request ID is scoped to the collection and may not be reused across tools or with different inputs.

The server authenticates each plan and receipt with a local key stored outside the collection in the private `~/.plaindo-mcp/` directory on new installations. Upgraded installations reuse the prior local state directory to preserve approvals and pending operations. `PLAINDO_MCP_STATE_DIR` can select an alternate private directory whose parent already exists. The approval is bound to the identity and canonical path of the original collection. The server records completed receipts in the private state before completing the public journal. Restoring an older collection snapshot alone cannot make a consumed request writable again. Earlier journal formats and unsigned, modified, or copied journal entries cannot authorize a write. Review any partial effects and make a fresh request with a new ID and approval when appropriate. Both in-collection journals and local receipts can contain task or note content in plaintext. On Windows, the in-collection journal, approval key, and receipt files require private DACLs. The directory that holds the key and private receipts can grant read-only access for traversal and listing. The server refuses to use that directory if another principal can modify it.

After a server interruption, retry the same tool with exactly the same arguments and request ID. A saved receipt is returned without writing again, even if the collection has subsequently changed. A transient failure before a plan was saved can be retried with the same ID and a fresh approval. For a pending plan, the server compares the current bytes with the original and intended versions. It skips work already on disk and resumes only when the pending files and the saved dependency revisions still match. It also checks previously written destinations again before publishing a source change. If the operation conflicts, review the current lists before requesting a new plan. Starting the server and using read tools leave pending writes alone.

`list_pending_writes` takes no arguments and declares `readOnlyHint: true`. Use it to find an approved journaled operation when the original request ID or arguments have been lost. The result contains `operations` and an `unreadable` array of journal entry IDs that could not be verified or inspected. Each pending operation lists its `requestId`, original `tool`, short `description` when available, and collection-relative `files`. File states are `saved`, `pending`, `conflict`, `busy`, and `unreadable`. `relatedConflicts` lists other files whose saved revisions do not match. The operation's `status` and `nextAction` indicate whether to resume the plan, wait for an active write, or review the files and leave the plan pending. Completed receipts are omitted. Inspection leaves files, the journal, and locks unchanged.

For a pending `calendar_transfer`, use `transfer_calendar_item` with the original `request_id` and omit `change`. The file recovery tool returns `CALENDAR_TRANSFER_REQUIRED` and leaves the source untouched. Only the transfer tool can check both the file and the calendar before removing the source.

`resume_pending_write` takes the `request_id` from that listing for other operations. The client shows the selected operation, which files already reached disk, and which writes are still pending. Approval applies the exact saved plan under the collection lock and checks it against the current files. Success returns `resumed` with the original operation's `result`, or `already_completed` if a receipt already exists. Declining returns `declined` and leaves the plan pending. A conflict or unreadable file requires review and an active writer requires waiting. The tool preserves external edits and has no option to force a conflicting write. For a WebDAV collection, `dismiss: true` asks for approval to stop tracking the operation, writes nothing to WebDAV, keeps the files already saved, and returns `dismissed`. If all planned file changes had already reached disk before the interruption, recovery only records the receipt.

Local writes use owner information for collection and staging locks. An abandoned staging file can be removed only when its recorded local process has exited. Live writers and locks with unverified owners remain in place. Windows writes require a fixed local NTFS volume, trusted ownership and permissions on the target directory and its ancestors, and atomic hard-link publication for new files and locks. Invalid or externally writable storage fails the write. The Windows build uses built-in Windows PowerShell to check and apply DACLs without a user profile. Direct writes use the same collection lock as journaled writes. Context removal checks list references under that lock before publishing the updated catalog.

On Linux and macOS, use a local filesystem that supports hard links and a collection owned by the account running the server. Write directories and their ancestors must be owned by that account or root and may not be writable by group or other users. A root-owned sticky ancestor such as `/tmp` is allowed. Existing files must be owned by the running account and cannot grant write access to group or other users. The server preserves the ordinary mode and group when replacing a file. Collections that rely on extended ACLs or extended attributes for access control are outside the beta scope. Approval keys, receipts and the journal are private to the running account.

To replace or delete an existing file, the server moves the current file to a private, authenticated staging directory next to it, checks the displaced version, and publishes replacement bytes only if the target is still absent. A Windows replacement preserves the verified original owner and DACL. A conflicting recreation is preserved and the displaced bytes remain available under `.gtdtxt-mcp-*.tmp.swap/previous` for review. A displaced list can temporarily report `INTERRUPTED_WRITE` instead of appearing empty. Journal recovery can restore a verified displaced file before resuming. For an interrupted direct record, checklist, context, or note write, use `recover_interrupted_file` with its collection-relative `path`. It asks for approval to restore the verified original if the target is still missing. After restoration, reread the file and issue a new edit if needed.

Use the beta on a disposable collection with one writing application at a time. MCP instances coordinate with one another. PlainDo, text editors, and synchronization tools have their own write behavior, so the safeguards detect conflicts and preserve recoverable data without providing a shared transaction across those applications. This trust model includes the local account running the MCP, Windows system and administrators, and the MCP desktop host that presents requests and approval forms.

## Optional collection files

`list_collection_attachments` takes no arguments and declares `readOnlyHint: true`. It lists regular files under `files/` and its subdirectories, including files with no record link. The result contains `directory: "files"` and a `files` array sorted by path. Each entry has a literal collection-relative `path` and a `kind` of `text` for supported note extensions or `attachment` for other files. The tool skips filesystem links and MCP staging files and does not open file contents. A missing `files/` directory returns an empty list. Use the returned path in `edit_record.file_link` or to read a text note with `read_collection_file`.

`read_collection_file` declares `readOnlyHint: true` and accepts an optional `path`. With no path, it returns `catalog` with the name `contexts.txt`, `savedContexts` with the standalone saved tags, `catalogRevision` with the catalog's revision or `null` when it is missing, and `contexts` with the combined distinct names from the catalog and records. It also returns `checklists` and `templates` with collection-relative paths and `builtInTemplates` with the selector `weekly-review-template`. Missing optional files or directories contribute no entries. Unreadable sources produce a tool error.

A plain `path` is a literal collection-relative path. An encoded link is prefixed with `file:`, as in `file:files/Tax%20notes.txt`. The tool reads recognized checklists, text notes under `files/`, and other files linked from a GTD.txt record. Absolute paths, paths that escape the configured collection, and links that resolve outside it are rejected.

Existing checklist and template names may contain spaces. Use the literal name in collection paths and encode spaces as `%20` in record links. New checklists keep the same filename-generation rules.

| Request | Result |
| --- | --- |
| Checklist in `checklists/` | `kind: "checklist"`, `path`, `entries`, and `revision`. Each item carries `line` (zero-based), `text`, and `checked`. Blank lines between groups become `gap` entries. The revision is a SHA-256 digest of the original file bytes. |
| Template in `checklists/templates/` | `kind: "template"`, `path`, `entries`, and `revision`. |
| `weekly-review-template` | `kind: "template"`, `name: "Weekly Review"`, and `entries` from the built-in PlainDo guide. |
| UTF-8 note under `files/` or linked from a record | `kind: "text"`, `path`, `text`, and `revision`. Supported extensions are `.txt`, `.text`, `.md`, `.markdown`, `.csv`, `.tsv`, `.log`, `.json`, `.yaml`, `.yml`, `.org`, and `.rst`, regardless of case. Invalid UTF-8 reports a tool error. |
| Other linked regular file | `kind: "attachment"` and `path`. The server verifies the reference without reading the file contents. |

Checklist state is independent of task and project completion. Calls read current on-disk contents and leave both checklists and records unchanged.

## Write the context catalog or a note

When a Windows access check fails, `write_collection_file` returns `WINDOWS_WRITE_ACCESS_FAILED` with the collection-relative `path` and a sanitized reason. For example, an externally writable collection directory prevents creating `contexts.txt` even when all lists are readable. Use a collection whose directory and files are writable only by the server's Windows account, SYSTEM, or Administrators, while retaining read-only access for other principals if needed. The catalog need not exist before the first approved addition. Reread the file before retrying after correcting access. Unexpected errors retain `COLLECTION_FILE_WRITE_FAILED`; raw Windows exception details are not returned.

`write_collection_file` accepts a `change` object and asks for approval before writing. Use `kind: "contexts"` with `add` and `remove` lists of context names and `expected_revision` from `catalogRevision`. Catalog edits preserve comments, other lines, and the encoding marker. A context in use by a record cannot be removed from the catalog. Only standalone `@context` lines count as saved entries.

Use `kind: "note"` with a literal text `path` under `files/`, the complete new `text`, and `expected_revision` from a note read. Use `null` only for a new file. The server creates the top-level `files/` directory when needed; nested folders must already exist. Existing notes retain their UTF-8 BOM if present. A stale revision returns `FILE_CONFLICT`. Success returns `created`, `updated`, or `unchanged` with the `path` and resulting `revision`. A declined approval leaves the file unchanged.

## Create checklists and templates

`create_checklist` supports three kinds of creation. Supply `kind: "blank"` and `name` for an empty checklist. Supply `kind: "template"`, `name`, and an `items` array for a reusable template. Each array entry is one line, and an empty string separates groups. The shared PlainDo rule removes leading check marks from the template text. Supply `kind: "copy"` with `template` for an unchecked copy. `template` is a literal path under `checklists/templates/` or `weekly-review-template`. A copy's name defaults to the template name. Omitting `kind` selects `copy` when `template` is present and `blank` otherwise.

The server saves checklists directly under `checklists/` and templates under `checklists/templates/`. It creates these directories as needed. A taken or reserved name gets a numbered suffix such as `weekly-review-2.txt`. Success returns `kind`, `path`, `entries`, and `revision` in the same format as a saved file read. The template and existing copies remain unchanged. For restart-safe retries, supply a `request_id` UUID and reuse it with identical inputs. The server resumes the reserved path or returns the original receipt. Without a supplied ID, a later call starts a separate creation.

If unchecking an item would change its text or leave it checked, checklist and Weekly Review tools return `CHECKLIST_ITEM_NOT_REPRESENTABLE` with the one-based line number and an instruction to reword the item. Correct the item before retrying. An ambiguous template produces no copy.

## Check and uncheck items

`set_checklist_item` takes the literal `path` and zero-based item `line` from a saved checklist read, a boolean `checked`, and the checklist's `expected_revision`. It updates only the selected item's `x ` prefix using the shared PlainDo rules. It preserves any UTF-8 BOM, line endings, whitespace, and other items. An already matching item returns `unchanged`. A successful edit returns `updated`. Both responses include `path`, `revision`, and the resulting `item`.

A stale revision returns `CHECKLIST_CONFLICT` before changing the file. The client rereads the checklist and verifies the intended item before retrying. Blank lines and out-of-range items return `INVALID_ITEM`. Templates cannot be checked. The writer rejects non-regular files, file links, and read-only files. It stages the replacement in the same directory and checks the current bytes again before replacing the target. Competing MCP writes can return `CHECKLIST_BUSY`. Retrying after a process exit can reclaim the abandoned staging file as described in [Recover interrupted writes](#recover-interrupted-writes).

## Maintain a checklist or template

`update_checklist` requires a literal `path`, the current `expected_revision` from `read_collection_file`, and a `change` object. `kind: "append"` appends one unchecked item from `text`. `kind: "uncheck_all"` clears the checks in a saved checklist. Both use the shared PlainDo rules and preserve existing line endings and the UTF-8 BOM. They return `updated` or `unchanged` with `path`, `entries`, and the resulting `revision`.

`kind: "delete"` deletes a selected checklist or template after the client shows its path and the user approves. It returns `deleted` or `declined` with the selected `path`. The writer checks the revision again after approval. A changed or missing file returns `CHECKLIST_CONFLICT`. A checklist or template with invalid UTF-8 can still be selected for deletion using the revision from the `INVALID_UTF8` read error. Deleting a file preserves other checklists, templates, and links in GTD.txt records.

## Guided Weekly Review

`weekly_review` is a read-only tool for starting or resuming a review. Supply an optional literal `path` to use a specific saved checklist. With no path, it uses the checklist linked by a single recognized PlainDo Weekly Review action, then falls back to `checklists/weekly-review.txt` when no action links a checklist. If multiple checklists are linked, it returns `choose_checklist` and their paths. Multiple managed occurrences using the selected path return `ambiguous_review`. A missing checklist returns `missing_checklist`. For a standalone review the tool suggests creating a copy of the built-in template. For a managed review, restore the linked checklist at its original path.

When validating the revised Core package, exercise managed-review lookup and preparation with both an existing six-character ID and a new GTD.txt record ID. Each occurrence keeps its own reset receipt across process restarts.

An unprepared managed occurrence with automatic reset enabled returns `reset_required` and a suggested `prepare_weekly_review` call with the occurrence's `source` and checklist `expected_revision`. The user approves the reset before any write. The tool uses the same occurrence receipt and device-folder revision format as PlainDo, preserves a newer checklist if an earlier reset was interrupted, and records preparation even if no items needed unchecking. On repeat, `already_prepared` leaves new checks in place. Item writes cannot apply to a managed checklist while the occurrence still requires preparation. After preparation, reread `weekly_review` for the next unchecked item.

With a WebDAV collection, `weekly_review` reports checklist progress and suggests read tools. Managed occurrences with automatic reset return `reset_unverified` and the occurrence date because the preparation receipt is unavailable. The client should explain that the occurrence's current progress is unknown. To inspect the raw checklist, use `read_collection_file` with its path.

A saved review returns `status`, `path`, `revision`, `items`, `progress`, and `nextItem`, which is the first unchecked item in file order. A checklist with all items checked returns `complete`; a blank checklist returns `empty_checklist`. For recognized steps, `guidance` identifies the relevant read tools and available write operations. For example, Inbox triage uses `list_tasks` and `organize_record`; project review uses `list_projects`. Calendar steps ask the user to consult their own calendar. Custom items can still be checked in order.

PlainDo schedules that use the built-in app review can keep automatic occurrence reset off because the app handles when to clear checks. The MCP can read and check the same `checklists/weekly-review.txt` file. It uses the checklist’s saved checkmarks as progress.

The client presents one step at a time and uses existing tools for changes the user requests. The `markDone` suggestion calls `set_checklist_item` only after the user confirms the current step is done. To reopen a step, call `set_checklist_item` with `checked: false`, the selected item's line, and the current revision. Reread the same checklist after a change. Progress is the saved checklist state and can be resumed in a new server session.

## Search

`search` declares `readOnlyHint: true` and requires at least one of `query`, `project`, or `context`. All supplied criteria must match. `query` matches all its words against the full record line, including metadata. `project` and `context` match whole tags, with optional `+` and `@` prefixes respectively. Matching ignores case and accents and treats both forms of Greek lowercase sigma as equivalent.

The optional `lists` array uses the same names as `list_tasks`. The default scope is the eight lists outside the archive. To include archived records, explicitly select `done` in `lists`. For example, `{"query":"Alex","lists":["todo","waitingfor","done"]}` searches those three lists.

The result contains `files` for the searched scope and `records` in protocol list order, then file order. Each record has the same fields as in `list_tasks`, plus its source `file`. Open matching actions include `available` and, when applicable, `reason`, `warning`, and `missingPrerequisites` from the shared PlainDo rules. The result gives the effective `today` and `timezone` when it evaluates availability. If data outside the searched scope is unavailable, `availabilityError` reports the limitation and the search still returns its matching records. Missing lists contribute no records. An unreadable selected list or a folder that cannot be opened produces a tool error.

## Next Actions

`list_next_actions` declares `readOnlyHint: true`. It uses PlainDo's availability rules to derive open, available actions from `todo.txt`, evaluating relationships and prerequisites across all nine lists first. If a list cannot be read, the tool reports an error so unreadable prerequisites cannot be mistaken for missing ones. Results follow `todo.txt` file order and include the shared warning when an available action has one.

The tool description guides how clients present the results. For a request to see the list, show all matches and group long lists by context, with each action shown once and a separate group for actions without a context. For a broad request for suggestions, report the total and show a short selection when there are many matches. State how many are shown, distinguish availability from a due date, and surface warnings on the displayed actions.

| Optional input | Meaning |
| --- | --- |
| `context` | Exact case-sensitive context tag, with an optional `@` prefix. |
| `project` | Exact case-sensitive project tag, with an optional `+` prefix. |
| `max_minutes` | Positive integer limit, inclusive. The shared `est:` rule converts hours to minutes and excludes records without a usable estimate when the limit is set. |
| `energy` | One of `lowenergy`, `mediumenergy`, or `highenergy`, matching the corresponding context tag. |
| `today` | A valid `YYYY-MM-DD` override for the date used by the availability rules. The query still uses the collection's current records and statuses. |

The result contains `records` with the shared record fields, the effective `today`, and the configured or default `timezone`. If the requested context is absent from both records and the optional `contexts.txt` catalog, the result also includes `availableContexts` from those sources. The context suggestions exclude the three energy tags.

## List projects

`list_projects` takes no arguments and declares `readOnlyHint: true`. It returns `today`, `timezone`, and `projects`, containing open records from `projects.txt` in file order. Each project includes `description`, its primary `tag` (or `null` for an untagged record), `openActionCount`, `hasNextAction`, `waitingForCount`, and `needsAttention`. As in PlainDo, a project needs attention when it has neither an available action nor an open Waiting For item. The result includes `reason` if the shared rules report a project-level blocker.

`openActionCount` includes both available and blocked open actions linked to the project. `hasNextAction` is true if at least one linked action is available on the effective date. Items in Waiting For do not contribute to either field. The tool uses the same relationship and availability rules as `list_next_actions`. A missing `projects.txt` is an empty project list, while an unreadable list is a tool error.

## Codex on Windows

After building the server, configure the local `stdio` connection with one entry. Use the actual paths to `node.exe`, the built server, and the collection. Absolute paths let the client start the server from another working directory. Supply the executable and arguments as separate values so paths containing spaces stay intact.

```toml
[mcp_servers.gtdtxt]
command = 'C:\Example\Node.js\node.exe'
args = ['C:\Example\PlainDo-MCP\dist\server.js', '--folder', 'C:\Example\GTD collection']
```

On Windows, Codex CLI `0.174.0-alpha.17` loaded this entry from an isolated profile using `codex mcp get gtdtxt --json`. A local Codex app-server instance using the same profile started the server, discovered all five tools, and ran `list_tasks` against a copy of the protocol examples in a folder with spaces. The call returned the expected records and the copied list remained unchanged.

See the [Codex MCP configuration guide](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) and the [Codex app-server protocol](https://learn.chatgpt.com/docs/app-server).

Interactive write acceptance in Codex CLI 0.179.0 is pending. A synthetic CalDAV transfer completed before the test user confirmed it in that client. Use the candidate for read-only inspection until explicit preview approval has been verified in the client. A successful SDK approval test exercises the protocol flow. Client acceptance also requires observing the user approve the displayed operation.

### Standalone executable for testing

The Windows x64 test executable is `dist/plaindo-mcp.exe`. In ChatGPT desktop, open **Plugins → MCPs → Add**, select `STDIO`, and set the executable's full path in **Command to launch**. Add `--folder` and the collection path as separate arguments. The executable contains its runtime and dependencies. For command-line diagnostics, run `plaindo-mcp.exe check --folder <folder>`.

Build with `npm run pack:exe` on Windows using the pinned Node.js 26.15.1 x64 runtime. This compiles and bundles the existing server and embeds it using [Node.js Single Executable Applications](https://raw.githubusercontent.com/nodejs/node/v26.15.1/doc/api/single-executable-applications.md). The current build is an unsigned x64 artifact for local testing. The executable smoke test checks that the build contains the project license and the license files from the pinned Core packages. The distribution build is planned for GitHub Actions from pinned source revisions, with provenance, checksums, and corresponding-source notices.

`npm run test:exe` builds the executable and tests it from a separate directory with Node.js absent from `PATH`. It checks tool discovery, diagnostics, record reads, capture approval and decline, updates to an existing Inbox, and retry without duplication over `stdio`. If another process has the default executable open, use `npm run pack:exe -- --output dist/plaindo-mcp-review.exe` and set `GTDTXT_EXE_UNDER_TEST` to that file when running `node --test scripts/verify-exe.mjs`. An isolated Codex app-server session launched the earlier five-tool executable directly and successfully called `list_tasks` from a copied example collection.

On 2026-12-14, User 0 connected the executable through Plugins → MCPs in ChatGPT desktop. From a live Greek-language chat, diagnostics read all nine lists and the responses for Waiting For, unfiltered Next Actions, phone actions estimated at up to 15 minutes, search by name, and project availability matched the PlainDo TypeScript core for the same collection and effective date. An ambiguous list request prompted for clarification in the guided acceptance chat.

## Claude Desktop on Windows

Run `npm ci` in the MCP checkout, then `npm run pack:mcpb` to build the local test bundle at `dist/plaindo-mcp-<version>.mcpb`. The archive contains the compiled server, Calendar Settings assets, and the production dependencies from `package-lock.json`. These include the three pinned PlainDo Core packages and their licenses. The installed bundle uses Claude Desktop's Node.js runtime and carries its own dependencies.

The manifest requires a `GTD.txt collection folder` selected with a directory picker. The optional `Time zone` setting accepts an IANA identifier such as `Europe/Athens`. Leaving it blank uses the host time zone. The manifest passes the folder as `--folder` and the optional zone through `GTDTXT_TIMEZONE`. An explicit `--timezone` flag takes precedence over that environment variable.

Run `npm run test:mcpb` to validate the manifest, unpack the generated archive into a temporary directory, resolve the MCP settings with the MCPB library, and run discovery, diagnostics, record reads, capture approval and decline, updates to an existing Inbox, and retry without duplication using Node.js. The test covers a folder with spaces and both the default and an explicit time zone. Live Claude Desktop validation on Windows is pending.

To install the local test bundle, open it in Claude Desktop and select a sample collection when prompted. See the [Claude Desktop extension documentation](https://claude.com/docs/connectors/building/mcpb).

## Natural-language use

The MCP client selects a tool and its arguments from the user's request and presents the structured result in the user's language. If the requested list or category is unclear, the client asks which one the user means.

| Example request | Tool and arguments |
| --- | --- |
| Capture “Renew passport” in my Inbox | `add_to_inbox` with `text: "Renew passport"` and a new `request_id`, then present the approval form |
| What am I waiting for from other people? | `list_tasks` with `list: "waitingfor"` |
| What have I set aside for later? | `list_tasks` with `list: "somedaymaybe"` |
| What can I do now? | `list_next_actions` with no filters |
| What can I do at home in 15 minutes? | `list_next_actions` with `context: "home"` and `max_minutes: 15` |
| Which projects have no next action? | `list_projects`, then select projects where `hasNextAction` is false |
| What do I have for Alex? | `search` with `query: "Alex"` |
| What is still unchecked on my review checklist? | `read_collection_file` with the path of the saved checklist, then select item entries where `checked` is false |
| Check “Review Projects” on my saved review checklist | `read_collection_file` for the saved checklist, then `set_checklist_item` with its path, revision, selected line, and `checked: true` |
| Walk me through a Weekly Review | `weekly_review` with an optional saved checklist `path`, then use the suggested read for the next unchecked item |

## Development and acceptance

- `npm ci` installs the compiled packages from the pinned [PlainDo Core v0.1.14 release](https://github.com/herenowgr/PlainDo-core/releases/tag/v0.1.14). Keep the PlainDo checkout in the sibling `PlainDo-app` folder and the GTD.txt protocol checkout in `GTD.txt Protocol` when running the separate cross-project acceptance tests.
- Run `npm ci` to install dependencies from the lockfile.
- Run `npm run typecheck` to check the TypeScript sources.
- Run `npm run build` to compile the server.
- Run `npm test` to build the server and verify startup, `stdio` tool discovery and invocation, CLI parity, Greek text and CRLF, a path containing spaces, external edits between calls, missing and unreadable lists, folder errors, and date boundaries across time zones. Record checks verify interpreted fields, preservation of repeated or unknown metadata, and consistent fields between listing and search. Capture checks cover approval, decline, clients without a form, linked targets, preserved bytes, and replay with the same request ID.
- Run `npm run test:acceptance` for focused tests, the protocol read baseline, complete local workflows, and offline prompt replay. The acceptance suites use temporary copies of the [protocol example collection](https://github.com/herenowgr/GTD.txt/tree/main/examples). The read baseline verifies tool inputs and read-only hints, compares all nine lists and Next Actions with PlainDo, and checks malformed metadata, unavailable actions, legacy closures, and optional files. Read calls must leave file hashes and directory entries identical and see new edits in the same server session.
- The write workflows use separate server processes over `stdio`. They cover Inbox capture, clarification, organization, completion, archiving a legacy closed record, restore, and a Weekly Review resumed after restart. They compare resulting list bytes and availability with PlainDo, check the exact checklist changes, and verify that unrelated files and directories remain unchanged. The suite also declines a capture, rejects a stale checklist revision, races two approved completions, and recovers a recurring completion interrupted between files. It checks that an external edit survives a rejected recovery and that receipts prevent duplicate writes. Generated recovery journal entries are checked separately from collection content. Windows package and live client checks are separate.
- The [prompt acceptance guide](prompt-acceptance.md) defines the prompts and expected outcomes for Weekly Review, Inbox triage, a recurring completion, and ambiguous or declined writes. The offline client replays a predefined tool sequence for each turn over `stdio` and scores expected file changes and untouched paths by exact bytes. Negative controls verify that the grader detects a missing write, an unrelated edit, and an unexpected file. The same prompts must be run separately in each supported desktop client to verify how its model interprets the prompts and handles confirmation.
- To test recovery across versions, run `scripts/verify-stdio-workflows.mjs` with the starting build and set `PLAINDO_TEST_MCP_UPGRADE_ENTRY` to the replacement build's absolute `dist/server.js` path. For a packaged CalDAV transfer, run `scripts/verify-calendar-stdio.mjs` with `PLAINDO_TEST_MCP_EXE` and `PLAINDO_TEST_MCP_UPGRADE_EXE` pointing to the starting and replacement executables. Both tests retain the temporary collection and private state across the restart.
- Check that a task with `t:` set to tomorrow appears when `today` advances to that date. Check that the next call sees an edit made in PlainDo or a text editor. Use the same date and collection when comparing the MCP response to PlainDo.

## PlainDo baseline for the shared core

When adopting the Core release that follows the [GTD.txt record grammar](https://github.com/herenowgr/GTD.txt/blob/main/GRAMMAR.md), verify that malformed `after:` values stay in the returned metadata and block availability. A well-formed ID confirmed missing still produces a warning without blocking the action. Verify ASCII metadata keys with Unicode values and surface the shared parser warning for repeated `status:` fields in the affected record tools.

The original baseline was captured from PlainDo `32b70e4` against the protocol examples at `ad6b2a2`. Run `npm run build` and then `node --test scripts/verify-plaindo-baseline.mjs` from this project with the PlainDo and protocol checkouts in their sibling folders. The seven original baseline checks passed before and after extraction. The other checks compare the compiled package and the live MCP tools with the PlainDo entry points on Next Actions across four dates and on open-project counts and availability. The MCP test uses temporary copies of the current example lists.

PlainDo and the MCP server use `@plaindo/gtdtxt-core` for recognized collection filenames, record and context parsing, due-date interpretation, search and filters, and Next Actions rules. The distribution includes the package's MIT license.

| Area | PlainDo implementation to preserve |
| --- | --- |
| List names, parsing, and preservation | `src/core/models/document.ts`, `models/collection.ts`, `parser/parseDocument.ts`, `parser/tokens.ts`, and `serializer/serializeDocument.ts`. The collection model fills missing lists with empty text. The parser and serializer round-trip the fixture text, including archive metadata. |
| Availability and projects | `src/core/rules/nextActions.ts` and `rules/relationships.ts` compute dependencies, warnings, Next Actions in file order, and project action groups. PlainDo's project attention flag also considers waiting items. Use the availability result for the MCP next-step indicator. |
| Search and filters | `src/core/rules/searchText.ts`, `rules/views.ts`, and `rules/energy.ts` handle case and accent folding, project and context matching, estimates and energy filters. MCP selects its search sources before applying these rules and includes `done.txt` only on request. |
| GTD.txt date and recurrence rules | `src/core/models/collection.ts` validates dates, `rules/recurrence.ts` computes successor dates, and `actionViews` takes the effective date as input. PlainDo derives it from its local clock. MCP supplies it from its configured time zone. |
| File links and write behavior | `src/core/models/attachments.ts` handles link values and `models/checklists.ts` models optional checklist files. PlainDo's `src/application/recordLifecycle.ts` and `application/recurringActions.ts` apply updates and create recurrence successors. The current MCP tools use the shared read rules. |

The baseline covers missing and cancelled prerequisites, invalid or repeated `t:` values, end-of-month recurrence, and `file:` encoding. A missing prerequisite warns without blocking, while a cancelled prerequisite blocks. Invalid or repeated `t:` values keep actions out of Next Actions. Scheduled month-end recurrence advances from the clamped date (`2027-01-31` → `2027-02-28` → `2027-03-28`). File links decode valid escapes and preserve a stray `%`, and PlainDo escapes literal percent signs when generating links. The checked cases matched the protocol examples. Re-run the baseline and PlainDo's existing tests when shared rules change.

## CalDAV

The shared `@plaindo/dav-core` package uses tsdav for discovery, calendar requests and conditional writes. The `@plaindo/gtdtxt-dav` package applies field mapping and verifies the destination of task/event transfers. PlainDo-MCP supplies the Node transport, browser setup, private settings and journals, and client approvals. Release provenance records the reviewed MCP commit, Core source commit and license, and the download URL and integrity value for each of the three packages. The MCPB verification checks each bundled Core package's license identifier and license file against the pinned release.

DAV Core supplies `saxes` and `timezones-ical-library` as transitive runtime dependencies. MCP keeps their notices in its distributions, using the `saxes` 6.0.0 license shipped with the pinned DAV Core package. The standalone build includes `supports-color` because the `debug` dependency of tsdav can load it at runtime. The executable's bundle check rejects references to external npm packages.

For any third-party upgrade, review the release notes, relevant security advisories, compatibility, license and transitive dependencies. Record the reason for the upgrade and the checks that passed. Update the lockfile and verify the affected server flows and release artifacts. Adopt shared dependency updates through a verified PlainDo Core release.

MCP agenda and availability queries read the selected calendars on demand. Incremental synchronization in PlainDo uses the app's calendar cache.

The Node adapter uses a 15-second deadline per HTTP request and limits text responses to 32 MiB. Discovery can follow a validated same-origin redirect. Event operations require rediscovery if redirected. Agenda results can list unavailable calendars while retaining events read from the others. Edits and deletions require a strong ETag for the selected resource. A failed precondition or a lost write response is resolved by reading the resource and checking the requested result before confirming the operation.

### Connection and local settings

- `calendar_connection_help` describes this version's calendar support without starting setup. PlainDo-MCP connects to CalDAV over HTTPS using a username and password or app password. Use **Test connection** to check an individual account. Direct Google Calendar (OAuth 2.0) and Outlook / Microsoft 365 connections are unavailable.
- `open_calendar_settings` starts a loopback-only session and returns `link_ready` with the URL and supported sign-in methods. After any tool approval, show the link and give the exact URL in a plain-text code block so users can copy it into their local browser. The landing page ignores query parameters added by the client. The setup link expires after five minutes and can be claimed once. Asking for a new link closes the previous session. A browser save or cancel ends the session. `calendar_setup_status` reports the outcome.
- Calendar settings must begin writing before the link expires. If the write finishes after expiry, the browser reports the save result and `calendar_setup_status` returns `saved` on success or `cancelled` with the browser's error message on failure.
- The form accepts a direct calendar URL or an account URL, a username, and a password or app password. With a new collection, it opens directly to the first account form. **Test connection** reads CalDAV discovery data and shows the calendars and permissions. Each calendar offers **Respect calendar permissions** (the default, stored as `read-write`) or **Force read-only** (stored as `read-only`). The first mode follows the server's granted permissions and cannot elevate them; the second prevents event creation, editing, deletion, transfers and Undo through MCP while allowing agenda and availability reads. The mode is independent of visibility, persists with saved settings, and survives rediscovery. If a calendar becomes read-only, it cannot remain the default. **Add account** connects another account in the same setup session. **Save and close** applies the account and calendar changes together and tells the user they can close the page and return to chat. The default must be an active, writable calendar. Removing an account preserves remote events and requires resolving that account's pending transfers first.
- The remote transport sends credentials only to the same verified HTTPS origin, including when discovery supplies another URL. A different origin requires a separate connection. The loopback form binds to the local computer and validates the browser origin and session token on every change.
- Account addresses, usernames, calendar selections, and the default are stored privately by OS user and collection identity. Other local clients using the same account and collection see the saved settings. A pending transfer can continue after reconnecting the original account.

To change an account, ask "Open calendar settings" and open the new link. Choose **Edit account** or **Reconnect**, enter the updated details, select **Test connection**, and finish with **Save and close**. If the account stays the same and only the active calendars, access modes or default change, edit those selections and save directly. A failed connection test leaves the saved settings intact.

**Remember password on this device** is off for each new account. If enabled, **Save and close** stores the last verified password in Windows Credential Manager, macOS Keychain, or Linux Secret Service. The Linux backend uses the `secret-tool` command from libsecret and a password service in the user's login session. The saved settings contain a credential reference. Without remembrance, the password is used only by the process that connected the account. The operating system may ask to unlock its store or grant access.

After restarting PlainDo-MCP, remembered accounts reconnect when their system password store is accessible. If the password is missing or the store is unavailable, choose **Reconnect**. If saving to the password store fails, unlock it and try again or choose **Forget password** and save to use the account for the current session. A failed replacement leaves the previously saved connection intact. To clear a remembered password, choose **Forget password** and save. To clear the password and the account settings, choose **Remove** and save. If the old password could not be deleted, setup reports it and retries deletion on a future save.

### Tool contracts

| Tool | Purpose and behavior |
| --- | --- |
| `list_calendars` | Returns the calendar ID, account, name, permissions, visibility, connection status, and default. |
| `today` | Accepts a date, an IANA time zone, and optional calendar IDs. Uses local day boundaries in that zone. Shows due and overdue open tasks, Inbox count, Next Actions, intersecting events, and unavailable sources. An unspecified zone follows the server's existing collection setting. |
| `calendar_availability` | Checks an explicit local time interval across selected calendars. Every event has a `busy` value. Events marked free in the calendar have `busy: false`, stay in the list, and leave the interval available. A result without busy events and with an unreadable or missing source is uncertain. |
| `write_calendar_event` | Creates, edits, or deletes one event after approval, using a UUID. An edit or deletion needs the exact event reference, calendar ID, and current ETag. Recurring edits name the series or occurrence. Reminders use up to three minute offsets. The server verifies the stored result before confirming it. |
| `list_calendar_transfers` | Lists interrupted transfers and their operation IDs in this collection. |
| `transfer_calendar_item` | Previews tasks to events, events to tasks, and calendar-to-calendar moves. Accepts explicit approval of the preview and field losses. Saves and verifies the destination before removing the unchanged source. For an interrupted operation, use the same UUID without a new change to resume the stored plan. |
| `undo_last_change` | Use `preview_only` to see the latest change without a write. Undo reverses it after approval. Supported changes include journaled GTD.txt list writes, record edits, verified calendar writes, and completed transfers. The server stores one private snapshot per collection. While a WebDAV collection is active, calendar writes and transfers use that collection's snapshot. For WebDAV, `discard: true` forgets the latest change after approval, including an interrupted Undo, and keeps every current version. A newer supported change replaces the snapshot, and a verified Undo clears it. An intervening edit or pending transfer blocks unsafe restoration. For transfers, Undo verifies the restored source before removing the unchanged destination. |

An event moved to Next Actions receives a new GTD.txt task ID. Inbox, Someday / Maybe and Reference keep the previewed text without an ID. If an identical task already exists in one of those lists, choose another title or destination while the source event remains in the calendar.

### Today presentation

The Markdown agenda starts with the requested date and effective time zone. The three-column table shows time, event, and calendar, with all-day events first and timed events in start order. Times outside the requested day include their date. If two calendars in the table share a name, their account labels identify them. The text escapes Markdown in task and calendar names so that names containing pipes or line breaks fit in a single cell.

An incomplete-results warning directly below the schedule identifies unavailable calendars. Due, overdue, and Next Actions each have their own list when they contain items. The Inbox shows the count, including zero. If the task collection could not be read, the agenda reports that error. Clients can render or translate the agenda from the same structured result.

### Account, availability, and write errors

| Condition | Result and recovery |
| --- | --- |
| Invalid CalDAV address or credentials | The browser setup form asks for a valid HTTPS address or reports that the account credentials were rejected. A failed connection test leaves the saved settings intact. |
| A calendar cannot be read | `today` reports the calendar, account, and reason in `unavailable`. Readable calendars still contribute events. `calendar_availability` returns `false` for an overlap with a busy event and `null` if none is found and a calendar is unavailable or none was checked. |
| The slot is already occupied | The event preview lists overlaps found in the destination calendar. A declined preview leaves the calendar unchanged. Unreadable events leave the overlap check uncertain. |
| Server rejects an event write | `write_calendar_event` reports `rejected` for a CalDAV 401, 403, or 404 when the requested outcome cannot be confirmed. Reconnect for 401, review write access for 403, or refresh the calendar for 404. |
| The event version changes during approval | A failed ETag precondition reports `conflict` if read-back cannot confirm the requested outcome. The newer version is preserved. Read the current event and use a new request to review the change. |
| A write outcome remains uncertain | The tool checks the stored resource before reporting `unconfirmed`. Read the event before starting a new write. The tool includes the request ID for reference. |
| A transfer cannot verify its destination | The source is preserved. Continue a pending transfer with the same operation ID once the connection or permission is restored. |

After a connection interruption, `list_calendar_transfers` shows operations that still need attention. Reconnect any affected accounts after a server restart and resume with the original operation ID. The server verifies what was saved before it retries a write, including a task already saved by beta.9. A changed destination task list blocks removal of the source event. If the original task list changed after the destination event was saved, the transfer reports `partial` and preserves the edited list.

Use the [prompt acceptance checklist](prompt-acceptance.md) to verify setup paths, client approvals, file and CalDAV state, recovery, and Undo. Interactive client acceptance is tracked separately from the native password-store tests.

## License and distribution

PlainDo-MCP is licensed under the [MIT License](../LICENSE). Bundled dependencies carry their own licenses. Build the server with `npm ci` and `npm run build` from the MCP checkout. Release candidates include the corresponding Core source archive and license notices.

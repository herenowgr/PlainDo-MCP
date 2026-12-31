import assert from 'node:assert/strict';

export async function verifyPackagedTools(client) {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), [
    'add_to_inbox', 'apply_record_lifecycle', 'calendar_availability', 'calendar_connection_help', 'calendar_setup_status', 'check_collection', 'create_checklist', 'delete_record', 'edit_record', 'edit_record_relationships', 'list_calendar_transfers', 'list_calendars', 'list_collection_attachments', 'list_next_actions', 'list_pending_writes', 'list_projects', 'list_tasks', 'mcp_setup_status', 'open_calendar_settings', 'open_mcp_settings', 'organize_record', 'prepare_weekly_review', 'read_collection_file', 'recover_interrupted_file', 'rename_tag', 'resume_pending_write', 'search',
    'set_checklist_item', 'today',
    'transfer_calendar_item',
    'undo_last_change',
    'update_checklist',
    'weekly_review',
    'write_calendar_event',
    'write_collection_file',
  ]);
  assert.ok(tools.every(({ outputSchema }) => outputSchema?.type === 'object'));
}

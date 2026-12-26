import type { McpServer } from '@modelcontextprotocol/server';
import { CalDavError } from '@plaindo/dav-core/discovery';
import { isCalendarDate } from '@plaindo/gtdtxt-core';
import { z } from 'zod';

import { calendarEntries } from './calendar-accounts.js';
import type { CalendarState } from './calendar-accounts.js';
import { agendaTasks, calendarAgenda } from './calendar-agenda.js';
import { formatToday } from './calendar-agenda-format.js';
import { openCalendarSetup } from './calendar-setup.js';
import { readCalendarSettings, writeCalendarSettings } from './calendar-settings-store.js';
import { registerCalendarTransfers } from './calendar-transfer.js';
import { readAllCalendarTransfers } from './calendar-transfer-journal.js';
import { registerCalendarWrites } from './calendar-write.js';
import { collectionDate, createCollectionDateFormatter } from './collection-date.js';
import type { CollectionSelection } from './collection-selection.js';
import { toolError } from './tool-output.js';
import { registerUndo } from './undo.js';
import { collectionRoot } from './verified-files.js';
import { webDavSetupEndpoint } from './webdav-setup.js';

const dateInput = z.string().refine(isCalendarDate, 'Use YYYY-MM-DD.');
const timeInput = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u);
const calendarSelection = z.array(z.string().regex(/^[a-f0-9]{64}$/u)).min(1).max(100).optional();
const calendarSummary = z.object({
  id: z.string(), name: z.string(), account: z.string(), access: z.string(),
  mode: z.enum(['read-write', 'read-only']),
  active: z.boolean(), writable: z.boolean(), connected: z.boolean(),
});
const setupStatus = z.object({
  status: z.enum(['idle', 'open', 'link_ready', 'saved', 'cancelled', 'expired']),
  message: z.string().optional(), calendarCount: z.number().optional(),
});
const unsupportedProviders = {
  google_calendar: { provider: 'Google Calendar', reason: 'Requires OAuth 2.0, which PlainDo-MCP does not implement.' },
  microsoft_365: { provider: 'Outlook / Microsoft 365', reason: 'PlainDo-MCP does not have a Microsoft 365 connector.' },
};
const connectionSupport = {
  protocol: 'CalDAV over HTTPS',
  authentication: 'Username and password or app password, entered in the local browser form.',
  unsupported: Object.values(unsupportedProviders),
};
const connectionSupportSchema = z.object({
  protocol: z.string(), authentication: z.string(),
  unsupported: z.array(z.object({ provider: z.string(), reason: z.string() })),
});
const agendaReport = z.object({
  events: z.array(z.object({
    id: z.string(), uid: z.string(), recurrenceId: z.string().optional(), calendarId: z.string(),
    calendar: z.string(), account: z.string(), title: z.string(), allDay: z.boolean(),
    recurring: z.boolean(), location: z.string(), notes: z.string(), url: z.string(),
    reminders: z.array(z.number()), recurrence: z.string(), writable: z.boolean(),
    start: z.string(), end: z.string(), busy: z.boolean(), etag: z.string().optional(),
  })),
  unavailable: z.array(calendarSummary.extend({ reason: z.string() })),
  calendarsChecked: z.number(),
});

export function calendarResult(report: Record<string, unknown>) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(report) }], structuredContent: report };
}

export function registerCalendarTools(server: McpServer, folder: string, formatter: Intl.DateTimeFormat, selection: CollectionSelection) {
  let state: CalendarState = { accounts: [], defaultCalendar: null };
  let setup: Awaited<ReturnType<typeof openCalendarSetup>> | undefined;
  let opening = false;
  let lastSetup: Awaited<Awaited<ReturnType<typeof openCalendarSetup>>['completion']> | undefined;

  async function refreshSettings() {
    const root = await collectionRoot(folder);
    const loaded = await readCalendarSettings(root, state);
    state = loaded.state;
    return { root, revision: loaded.revision, cleanupPending: loaded.cleanupPending };
  }
  async function currentSettings() {
    await refreshSettings();
    return state;
  }

  server.registerTool('calendar_connection_help', {
    description: 'Explain the calendar providers and authentication methods supported by this version of PlainDo-MCP. Use for questions about calendar compatibility.',
    inputSchema: z.strictObject({}),
    outputSchema: connectionSupportSchema.extend({ verification: z.string() }),
    annotations: { readOnlyHint: true },
  }, async () => calendarResult({
    ...connectionSupport,
    verification: 'Verified with a local CalDAV test server. Use Test connection in the setup form to check your account. Avoid claiming support for specific providers based only on their use of CalDAV.',
  }));

  async function openSettings(signal: AbortSignal, general: boolean, suggestedEndpoint?: string) {
    if (opening) return toolError('SETUP_OPENING', 'The settings page is opening.');
    opening = true;
    try {
      const previous = setup;
      setup = undefined;
      lastSetup = undefined;
      previous?.close();
      const { root, revision, cleanupPending: pendingCredentialCleanup } = await refreshSettings();
      const session = await openCalendarSetup(state, async (next, active) => {
        const removed = state.accounts.filter(({ id }) => !next.accounts.some((account) => account.id === id));
        if (removed.length) {
          const pending = await readAllCalendarTransfers(root);
          if (pending.some((transfer) => transfer.status !== 'completed' && removed.some(({ id }) =>
            'accountId' in transfer.source && transfer.source.accountId === id ||
            'accountId' in transfer.destination && transfer.destination.accountId === id))) {
            throw new CalDavError('Finish the account’s pending transfers before removing its connection.');
          }
        }
        const cleanupPending = await writeCalendarSettings(root, next, revision, active);
        if (active()) state = next;
        if (cleanupPending) return 'An old password could not be deleted. Unlock the system password store, reopen Calendar settings and save again.';
      }, undefined, undefined, pendingCredentialCleanup, general ? await selection.openSetup(root, suggestedEndpoint) : undefined);
      if (signal.aborted) {
        session.close();
        return calendarResult({ status: 'cancelled' });
      }
      setup = session;
      void session.completion.then((result) => {
        if (setup === session) {
          setup = undefined;
          lastSetup = result;
        }
      });
      const name = general ? 'MCP settings' : 'calendar settings';
      return {
        content: [
          {
            type: 'text' as const,
            text: `[${general ? 'Open MCP settings' : 'Open PlainDo-MCP calendar settings'}](${session.url}) in your local browser. This link expires in five minutes.\n\n`
              + 'Copy the URL to open it manually:\n\n```text\n' + session.url + '\n```\n\n'
              + (general ? 'Choose Collection or Calendar. Enter credentials only in the local browser form.'
                : `Connection method: ${connectionSupport.protocol}. ${connectionSupport.authentication} Choose **Test connection** to check your account.\n`
                  + `Direct sign-in is unavailable for ${connectionSupport.unsupported.map(({ provider }) => provider).join(' and ')}.`),
          },
          { type: 'resource_link' as const, name: 'Open ' + name, uri: session.url },
        ],
        structuredContent: { status: 'link_ready', url: session.url, connection: connectionSupport },
      };
    } catch {
      return toolError('SETUP_UNAVAILABLE', 'Could not open the local settings session.');
    } finally { opening = false; }
  }

  server.registerTool('open_mcp_settings', {
    description: 'Open a five-minute local browser page with Collection and Calendar settings. Use it when the user asks to connect WebDAV or select local storage. If the user supplies a WebDAV URL without credentials, pass it to prefill the form. Show the clickable link and the exact URL for copying. Credentials are entered only in the local browser form.',
    inputSchema: z.strictObject({ webdav_url: webDavSetupEndpoint.optional() }),
    outputSchema: setupStatus.extend({ url: z.string().optional(), connection: connectionSupportSchema.optional() }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, async ({ webdav_url }, context) => openSettings(context.mcpReq.signal, true, webdav_url));

  server.registerTool('mcp_setup_status', {
    description: 'Check whether the temporary MCP settings session is open, saved, cancelled, or expired.',
    inputSchema: z.strictObject({}), outputSchema: setupStatus, annotations: { readOnlyHint: true },
  }, async () => calendarResult(setup ? { status: 'open' } : lastSetup ?? { status: 'idle' }));

  server.registerTool('open_calendar_settings', {
    description: 'Create a five-minute local CalDAV setup link when the user asks to connect or manage a calendar. Show the clickable link and repeat the exact URL in a plain-text code block for copying. Explain the supported sign-in method from the result. Avoid offering a provider menu. The user enters credentials in the browser form.',
    inputSchema: z.strictObject({
      provider: z.enum(['caldav', 'google_calendar', 'microsoft_365']).optional()
        .describe('Set only if the user identifies a connection type. Use caldav for a standard CalDAV account.'),
    }),
    outputSchema: setupStatus.extend({ url: z.string().optional(), connection: connectionSupportSchema.optional() }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, async ({ provider }, context) => {
    if (provider && provider !== 'caldav') {
      const { provider: name, reason } = unsupportedProviders[provider];
      return toolError('CALENDAR_PROVIDER_UNSUPPORTED', `${name} cannot be connected directly. ${reason}`);
    }
    return openSettings(context.mcpReq.signal, false);
  });

  server.registerTool('calendar_setup_status', {
    description: 'Check whether the temporary local setup session is open, saved, cancelled, or expired.',
    inputSchema: z.strictObject({}), outputSchema: setupStatus, annotations: { readOnlyHint: true },
  }, async () => calendarResult(setup ? { status: 'open' } : lastSetup ?? { status: 'idle' }));

  server.registerTool('list_calendars', {
    description: 'List connected CalDAV calendars, account names, active state, server permissions, selected access mode, effective write access, and the default calendar. A read-only mode prevents all MCP calendar mutations.',
    inputSchema: z.strictObject({}),
    outputSchema: z.object({ calendars: z.array(calendarSummary), defaultCalendar: z.string().nullable() }),
    annotations: { readOnlyHint: true },
  }, async () => {
    try {
      await refreshSettings();
      return calendarResult({ calendars: calendarEntries(state).map(({ summary }) => summary), defaultCalendar: state.defaultCalendar });
    } catch { return toolError('SETTINGS_UNREADABLE', 'The private calendar settings could not be read.'); }
  });

  server.registerTool('today', {
    description: 'Read a day agenda with calendar events, open due and overdue tasks, available Next Actions, and the Inbox count. Present events in a compact Time, Event, Calendar table, then show unavailable calendars and separate task lists. Use the user’s language. Keep unavailable sources visible because they affect availability.',
    inputSchema: z.strictObject({ date: dateInput.optional(), timezone: z.string().max(80).optional(), calendars: calendarSelection }),
    outputSchema: agendaReport.extend({
      date: z.string(), timezone: z.string(), taskError: z.string().optional(),
      due: z.array(z.object({ description: z.string() }).passthrough()).optional(),
      overdue: z.array(z.object({ description: z.string() }).passthrough()).optional(),
      nextActions: z.array(z.object({ description: z.string() }).passthrough()).optional(),
      inboxCount: z.number().optional(),
    }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async (input) => {
    try {
      const { today, timezone } = collectionDate(input.timezone ? createCollectionDateFormatter(input.timezone) : formatter);
      const date = input.date ?? today;
      await refreshSettings();
      const [calendars, tasks] = await Promise.all([calendarAgenda(state, date, timezone, input.calendars), agendaTasks(selection.source(), date)]);
      const report = { date, timezone, ...calendars, ...tasks };
      return { content: [{ type: 'text' as const, text: formatToday(report) }], structuredContent: report };
    } catch (error) {
      return toolError('AGENDA_UNAVAILABLE', error instanceof Error ? error.message : 'The agenda could not be read.');
    }
  });

  server.registerTool('calendar_availability', {
    description: 'Check an explicitly defined time interval on active CalDAV calendars. Ask for clarification if local times are ambiguous. Events marked free are listed with busy false and leave the interval available. A missing calendar source means availability is uncertain.',
    inputSchema: z.strictObject({
      date: dateInput, start: timeInput, end: timeInput, endDate: dateInput.optional(),
      timezone: z.string().max(80).optional(), calendars: calendarSelection,
    }),
    outputSchema: agendaReport.extend({ timezone: z.string(), available: z.boolean().nullable() }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async (input) => {
    try {
      const timezone = (input.timezone ? createCollectionDateFormatter(input.timezone) : formatter).resolvedOptions().timeZone;
      await refreshSettings();
      const result = await calendarAgenda(state, input.date, timezone, input.calendars, {
        start: input.start, end: input.end, endDate: input.endDate ?? input.date,
      });
      const available = result.events.some(({ busy }) => busy) ? false : result.unavailable.length || !result.calendarsChecked ? null : true;
      return calendarResult({ timezone, available, ...result });
    } catch (error) {
      return toolError('AVAILABILITY_UNAVAILABLE', error instanceof Error ? error.message : 'Calendar availability could not be checked.');
    }
  });
  registerCalendarWrites(server, folder, currentSettings, formatter, selection);
  registerUndo(server, folder, currentSettings, selection);
  registerCalendarTransfers(server, folder, currentSettings, formatter, selection);
}

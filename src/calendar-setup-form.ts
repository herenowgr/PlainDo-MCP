import { randomUUID } from 'node:crypto';

import { CalDavError } from '@plaindo/dav-core/discovery';
import { z } from 'zod';

import { calendarEntries, connectCalendarAccount, publicCalendar } from './calendar-accounts.js';
import type { CalendarState } from './calendar-accounts.js';

export const setupRequest = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('claim') }),
  z.strictObject({
    operation: z.literal('test'), id: z.string().length(64).optional(), endpoint: z.string().trim().min(1).max(2048),
    username: z.string().trim().min(1).max(512), password: z.string().max(4096),
    rememberPassword: z.boolean().optional(),
  }),
  z.strictObject({ operation: z.literal('visibility'), id: z.string().length(64), active: z.boolean() }),
  z.strictObject({ operation: z.literal('mode'), id: z.string().length(64), mode: z.enum(['read-write', 'read-only']) }),
  z.strictObject({ operation: z.literal('default'), id: z.string().length(64).nullable() }),
  z.strictObject({ operation: z.literal('remove'), id: z.string().length(64) }),
  z.strictObject({ operation: z.literal('forget'), id: z.string().length(64) }),
  z.strictObject({ operation: z.literal('save') }),
  z.strictObject({ operation: z.literal('cancel') }),
]);

function snapshot({ accounts, defaultCalendar }: CalendarState) {
  return {
    defaultCalendar,
    accounts: accounts.map((account) => ({
      id: account.id, endpoint: account.login.endpoint, username: account.login.username,
      label: account.login.username + ' @ ' + new URL(account.login.endpoint).host,
      connected: !!account.login.password,
      rememberPassword: !!account.credentialRef,
      calendars: account.calendars.map((calendar) => publicCalendar(account, calendar)),
    })),
  };
}

type Input = Exclude<z.infer<typeof setupRequest>, { operation: 'claim' }>;

export function createCalendarSetup(
  current: CalendarState, commit: (state: CalendarState, active: (startSaving?: true) => boolean) => void | string | Promise<void | string>,
  send: typeof fetch,
) {
  let state: CalendarState = {
    defaultCalendar: current.defaultCalendar,
    accounts: current.accounts.map((account) => ({
      ...account, calendars: account.calendars.map((calendar) => ({ ...calendar })),
    })),
  };

  async function handle(input: Input, active: (startSaving?: true) => boolean) {
    if (input.operation === 'test') {
      const previous = state.accounts.find(({ id }) => id === input.id);
      if (input.id && !previous) throw new CalDavError('The account no longer exists.');
      const account = await connectCalendarAccount({
        endpoint: input.endpoint, username: input.username, password: input.password,
      }, previous, send);
      if (!active()) throw new CalDavError('This settings session has expired.');
      const duplicate = state.accounts.some(({ id }) => id === account.id && id !== previous?.id);
      if (duplicate) throw new CalDavError('This account is already connected. Open it to edit its calendars.');
      if (input.rememberPassword ?? !!previous?.credentialRef) {
        account.credentialRef = !input.password && previous?.credentialRef ? previous.credentialRef : randomUUID();
      }
      state.accounts = previous ? state.accounts.map((entry) => entry.id === previous.id ? account : entry)
        : [...state.accounts, account];
    } else if (input.operation === 'visibility') {
      const match = calendarEntries(state).find(({ summary }) => summary.id === input.id);
      if (!match) throw new CalDavError('The calendar no longer exists.');
      match.calendar.visible = input.active;
    } else if (input.operation === 'mode') {
      const match = calendarEntries(state).find(({ summary }) => summary.id === input.id);
      if (!match) throw new CalDavError('The calendar no longer exists.');
      match.calendar.mode = input.mode;
    } else if (input.operation === 'default') {
      if (input.id && !calendarEntries(state).some(({ summary }) => summary.id === input.id && summary.active && summary.writable)) {
        throw new CalDavError('Choose an active calendar with write access.');
      }
      state.defaultCalendar = input.id;
    } else if (input.operation === 'remove') {
      state.accounts = state.accounts.filter(({ id }) => id !== input.id);
    } else if (input.operation === 'forget') {
      const account = state.accounts.find(({ id }) => id === input.id);
      if (!account) throw new CalDavError('The account no longer exists.');
      if (account.credentialRef) {
        account.credentialRef = undefined;
        account.revision = randomUUID();
      }
    } else if (input.operation === 'save' || input.operation === 'cancel') {
      const saved = input.operation === 'save';
      const calendarCount = calendarEntries(state).filter(({ summary }) => summary.active).length;
      const warning = saved ? await commit(state, active) : undefined;
      if (!active()) throw new CalDavError('This settings session has expired.');
      const message = saved
        ? 'Active calendars: ' + calendarCount + '.' + (warning ? ' ' + warning : '') + ' You can close this page and return to your chat.'
        : 'Changes cancelled.';
      return { response: { message }, outcome: saved
        ? { status: 'saved' as const, calendarCount, ...(warning && { message: warning }) }
        : { status: 'cancelled' as const } };
    }
    if (!calendarEntries(state).some(({ summary }) => summary.id === state.defaultCalendar && summary.active && summary.writable)) {
      state.defaultCalendar = null;
    }
    return { response: snapshot(state) };
  }

  return { snapshot: () => snapshot(state), handle, dispose() { state = { accounts: [], defaultCalendar: null }; } };
}

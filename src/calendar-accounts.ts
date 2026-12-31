import { createHash, randomUUID } from 'node:crypto';

import { calendarCollectionKey, canWriteCalendar } from '@plaindo/dav-core/calendars';
import type { CalendarCollection } from '@plaindo/dav-core/calendars';
import { CalDavError } from '@plaindo/dav-core/discovery';

import { calDavTransport } from './calendar-transport.js';
import type { CalDavLogin } from './calendar-transport.js';

export type CalendarAccount = {
  id: string;
  revision: string;
  credentialRef?: string;
  login: CalDavLogin;
  calendars: CalendarCollection[];
  transport: ReturnType<typeof calDavTransport>;
};

export function calendarId(accountId: string, url: string) {
  return createHash('sha256').update(accountId).update('\0').update(calendarCollectionKey(url)).digest('hex');
}

export function publicCalendar(account: CalendarAccount, calendar: CalendarCollection) {
  return {
    id: calendarId(account.id, calendar.url),
    name: calendar.name,
    account: account.login.username + ' @ ' + new URL(account.login.endpoint).host,
    access: calendar.access,
    mode: calendar.mode ?? 'read-write',
    active: calendar.visible,
    writable: canWriteCalendar(calendar),
    connected: !!account.login.password,
  };
}

export async function connectCalendarAccount(
  input: CalDavLogin, previous?: CalendarAccount, send: typeof fetch = fetch,
): Promise<CalendarAccount> {
  const login = { ...input, password: input.password || previous?.login.password || '' };
  if (!input.password && previous && (login.endpoint !== previous.login.endpoint || login.username !== previous.login.username)) {
    throw new CalDavError('Enter the password again when changing the address or username.');
  }
  const transport = calDavTransport(login, send);
  const discovered = await transport.discover();
  if (!discovered.length) throw new CalDavError('The account has no CalDAV calendars.');
  const preferences = new Map(previous?.calendars.map((calendar) => [calendarCollectionKey(calendar.url), calendar]));
  const identity = createHash('sha256').update(JSON.stringify([new URL(login.endpoint).href, login.username])).digest('hex');
  return {
    id: identity,
    revision: input.password || !previous ? randomUUID() : previous.revision,
    login,
    transport,
    calendars: discovered.map((calendar) => {
      const saved = preferences.get(calendarCollectionKey(calendar.url));
      return { ...calendar, visible: saved?.visible ?? true, mode: saved?.mode ?? 'read-write' };
    }),
  };
}

export type CalendarState = {
  accounts: CalendarAccount[];
  defaultCalendar: string | null;
};

export function calendarEntries(state: CalendarState) {
  return state.accounts.flatMap((account) => account.calendars.map((calendar) => ({
    account, calendar, summary: publicCalendar(account, calendar),
  })));
}

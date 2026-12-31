import { randomUUID } from 'node:crypto';

import { CalDavError } from '@plaindo/dav-core/discovery';
import { z } from 'zod';

import type { CalendarState } from './calendar-accounts.js';
import { systemCalendarCredentials } from './calendar-credential-store.js';
import type { CalendarCredentialStore, CredentialReference } from './calendar-credential-store.js';
import { calDavTransport } from './calendar-transport.js';
import { collectionState } from './private-collection-state.js';

const calendar = z.object({
  url: z.string().url(), name: z.string(), access: z.enum(['writable', 'read-only', 'limited', 'unknown']),
  visible: z.boolean(), color: z.string().optional(), localColor: z.string().optional(),
  mode: z.enum(['read-write', 'read-only']).optional(),
});
const credentialReference = z.strictObject({ id: z.string().regex(/^[a-f0-9]{64}$/u), credentialRef: z.uuid() });
const settings = z.strictObject({
  version: z.literal(1), revision: z.uuid().nullable(), defaultCalendar: z.string().nullable(),
  credentialsToDelete: z.array(credentialReference).optional(),
  accounts: z.array(z.strictObject({
    id: z.string().length(64), revision: z.uuid(), endpoint: z.string().url(), username: z.string(),
    calendars: z.array(calendar), credentialRef: z.uuid().optional(),
  })),
});
type Settings = z.infer<typeof settings>;

export async function readCalendarSettings(root: string, running: CalendarState, credentials = systemCalendarCredentials) {
  const store = await collectionState(root, 'calendar-settings', false);
  const value = await store?.read();
  if (value === undefined) return { state: running, revision: null, cleanupPending: false };
  const stored = settings.parse(value);
  let cleanupPending = false;
  for (const reference of stored.credentialsToDelete ?? []) {
    try {
      if (await credentials.read(reference) === undefined) continue;
    } catch { /* An unavailable store cannot confirm that the password is gone. */ }
    cleanupPending = true;
    break;
  }
  return {
    revision: stored.revision,
    cleanupPending,
    state: {
      defaultCalendar: stored.defaultCalendar,
      accounts: await Promise.all(stored.accounts.map(async (account) => {
        const live = running.accounts.find(({ id, revision, credentialRef }) =>
          id === account.id && revision === account.revision && credentialRef === account.credentialRef);
        const saved = account.credentialRef && !live?.login.password
          ? await credentials.read({ id: account.id, credentialRef: account.credentialRef }).catch(() => undefined)
          : undefined;
        const login = { endpoint: account.endpoint, username: account.username, password: live?.login.password || saved || '' };
        const reconnect = async () => { throw new CalDavError('Reconnect this account in local calendar settings.'); };
        return {
          id: account.id, revision: account.revision, calendars: account.calendars, credentialRef: account.credentialRef,
          login, transport: login.password ? live?.login.password ? live.transport : calDavTransport(login)
            : { discover: reconnect, events: reconnect },
        };
      })),
    },
  };
}

function references(state: Settings): CredentialReference[] {
  return state.accounts.flatMap(({ id, credentialRef }) => credentialRef ? [{ id, credentialRef }] : []);
}

function sameReference(first: CredentialReference, second: CredentialReference) {
  return first.id === second.id && first.credentialRef === second.credentialRef;
}

async function removeRetired(store: NonNullable<Awaited<ReturnType<typeof collectionState>>>, state: Settings, credentials: CalendarCredentialStore) {
  if (!state.credentialsToDelete?.length) return false;
  const pending: CredentialReference[] = [];
  for (const reference of state.credentialsToDelete) {
    try { await credentials.remove(reference); }
    catch { pending.push(reference); }
  }
  // Keep the durable cleanup list if updating it fails. Deletion is safe to retry.
  try { await store.save({ ...state, credentialsToDelete: pending }); }
  catch { /* The saved retry list stays in place. */ }
  return pending.length > 0;
}

export async function writeCalendarSettings(
  root: string, state: CalendarState, revision: string | null, active: (startSaving?: true) => boolean,
  credentials = systemCalendarCredentials,
) {
  const store = await collectionState(root, 'calendar-settings', true);
  if (!store) throw new CalDavError('Private calendar settings are unavailable.');
  const release = await store.lock();
  if (!release) throw new CalDavError('Another calendar settings session is saving changes.');
  try {
    const stored = await store.read();
    const previous: Settings = stored === undefined ? { version: 1, revision: null, defaultCalendar: null, accounts: [] }
      : settings.parse(stored);
    if (revision !== previous.revision) throw new CalDavError('Another client changed calendar settings. Reopen this page.');
    if (!active(true)) throw new CalDavError('This settings session has expired.');
    const saved = settings.parse({
      version: 1, revision: randomUUID(), defaultCalendar: state.defaultCalendar,
      accounts: state.accounts.map(({ id, revision, credentialRef, calendars, login: { endpoint, username } }) =>
        ({ id, revision, credentialRef, calendars, endpoint, username })),
    });
    const before = references(previous);
    const after = references(saved);
    const added = after.filter((reference) => !before.some((old) => sameReference(reference, old)));
    const retired = before.filter((reference) => !after.some((next) => sameReference(reference, next)));
    const pending = (previous.credentialsToDelete ?? []).filter((reference) => !after.some((next) => sameReference(reference, next)));
    if (added.length) {
      // Record staged keys before writing them so an interrupted save can clean them up.
      const staged = { ...previous, credentialsToDelete: [...pending, ...added] };
      await store.save(staged);
      try {
        for (const reference of added) {
          if (!active()) throw new CalDavError('This settings session has expired.');
          const account = state.accounts.find(({ id }) => id === reference.id);
          if (!account?.login.password) throw new CalDavError('Reconnect the account before remembering its password.');
          await credentials.write(reference, account.login.password).catch(() => {
            throw new CalDavError('Could not remember the password for ' + account.login.username +
              '. Unlock the system password store or choose Forget password for this account, then save again.');
          });
        }
        if (!active()) throw new CalDavError('This settings session has expired.');
        await store.save({ ...saved, credentialsToDelete: [...pending, ...retired] });
      } catch (error) {
        await removeRetired(store, staged, credentials);
        throw error;
      }
    } else await store.save({ ...saved, credentialsToDelete: [...pending, ...retired] });
    return removeRetired(store, { ...saved, credentialsToDelete: [...pending, ...retired] }, credentials);
  } finally { await release(); }
}

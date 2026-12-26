import { createHash, randomUUID } from 'node:crypto';

import { z } from 'zod';

import { systemWebDavCredentials } from './calendar-credential-store.js';
import type { CalendarCredentialStore, CredentialReference } from './calendar-credential-store.js';
import { collectionState } from './private-collection-state.js';

export type WebDavSettings = {
  endpoint: string;
  username: string;
  password: string;
  rememberPassword: boolean;
};

const reference = z.strictObject({ id: z.string().regex(/^[a-f0-9]{64}$/u), credentialRef: z.uuid() });
const endpointUrl = z.string().url().refine((value) => {
  const url = URL.parse(value);
  return url?.protocol === 'https:' && !url.username && !url.password && !/[?#]/u.test(url.href);
}, 'Use an HTTPS WebDAV collection URL without credentials, parameters or a fragment.');
const storedAccount = z.strictObject({
  endpoint: endpointUrl,
  username: z.string(),
  credential: reference.optional(),
});
const storedSettings = z.strictObject({
  version: z.literal(1),
  revision: z.uuid().nullable(),
  account: storedAccount.nullable(),
  credentialsToDelete: z.array(reference),
});

type Settings = z.infer<typeof storedSettings>;
type Store = NonNullable<Awaited<ReturnType<typeof collectionState>>>;
const liveSettings = new WeakMap<WebDavSettings, { root: string; revision: string | null }>();

export async function readCollectionSettings(
  root: string, running?: WebDavSettings, credentials = systemWebDavCredentials,
): Promise<{ settings?: WebDavSettings; revision: string | null; cleanupPending: boolean }> {
  const store = await collectionState(root, 'collection-settings', false);
  const value = await store?.read();
  if (value === undefined) return { revision: null, cleanupPending: false };
  const { account, revision, credentialsToDelete } = storedSettings.parse(value);
  const cleanupPending = credentialsToDelete.length > 0;
  if (!account) return { revision, cleanupPending };

  const { endpoint, username, credential } = account;
  const live = running && liveSettings.get(running);
  let password = '';
  if (credential) password = await credentials.read(credential).catch(() => undefined) ?? '';
  else if (running && live?.root === root && live.revision === revision &&
      running.endpoint === endpoint && running.username === username && !running.rememberPassword) {
    password = running.password;
  }
  const settings = { endpoint, username, password, rememberPassword: !!credential };
  if (password) liveSettings.set(settings, { root, revision });
  return { settings, revision, cleanupPending };
}

async function removeRetired(store: Store, state: Settings, credentials: CalendarCredentialStore) {
  if (!state.credentialsToDelete.length) return false;
  const pending: CredentialReference[] = [];
  for (const reference of state.credentialsToDelete) {
    try { await credentials.remove(reference); }
    catch { pending.push(reference); }
  }
  try { await store.save({ ...state, credentialsToDelete: pending }); }
  catch { return true; }
  return pending.length > 0;
}

export async function writeCollectionSettings(
  root: string, settings: WebDavSettings | undefined, revision: string | null, active: () => boolean,
  credentials = systemWebDavCredentials,
) {
  const store = await collectionState(root, 'collection-settings', true);
  if (!store) throw new Error('Private collection settings are unavailable.');
  const release = await store.lock();
  if (!release) throw new Error('Another collection settings session is saving changes.');
  try {
    const stored = await store.read();
    const previous: Settings = stored === undefined ? { version: 1, revision: null, account: null, credentialsToDelete: [] }
      : storedSettings.parse(stored);
    if (revision !== previous.revision) throw new Error('Another client changed collection settings. Reopen this page.');
    if (!active()) throw new Error('This settings session has expired.');
    const credentialRef = settings?.rememberPassword ? randomUUID() : undefined;
    const credential = credentialRef ? {
      id: createHash('sha256').update(JSON.stringify([root, credentialRef])).digest('hex'),
      credentialRef,
    } : undefined;
    const retired = previous.account?.credential;
    const saved = storedSettings.parse({
      version: 1,
      revision: randomUUID(),
      account: settings ? { endpoint: settings.endpoint, username: settings.username, credential } : null,
      credentialsToDelete: retired ? [...previous.credentialsToDelete, retired] : previous.credentialsToDelete,
    });

    if (credential) {
      if (!settings?.password) throw new Error('Reconnect the WebDAV collection before remembering its password.');
      // Journal the new key before writing it. The previous account stays active until the new settings are saved.
      const staged = { ...previous, credentialsToDelete: [...previous.credentialsToDelete, credential] };
      await store.save(staged);
      try {
        if (!active()) throw new Error('This settings session has expired.');
        await credentials.write(credential, settings.password).catch(() => {
          throw new Error('Could not remember the WebDAV password. Unlock the system password store or save without remembering it.');
        });
        if (!active()) throw new Error('This settings session has expired.');
        await store.save(saved);
      } catch (error) {
        await removeRetired(store, staged, credentials);
        throw error;
      }
    } else await store.save(saved);
    if (settings) liveSettings.set(settings, { root, revision: saved.revision });
    return await removeRetired(store, saved, credentials);
  } finally { await release(); }
}

export async function lockCurrentWebDavSettings(settings: WebDavSettings) {
  const live = liveSettings.get(settings);
  if (!live) return;
  const store = await collectionState(live.root, 'collection-settings', false);
  const release = await store?.lock();
  if (!store || !release) return;
  let current = false;
  try {
    const stored = await store.read();
    current = stored !== undefined && storedSettings.parse(stored).revision === live.revision;
    if (current) return release;
  } finally {
    if (!current) await release();
  }
}

export function webDavSettingsRevision(settings: WebDavSettings) {
  return liveSettings.get(settings)?.revision;
}

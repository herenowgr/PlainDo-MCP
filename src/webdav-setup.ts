import { randomUUID } from 'node:crypto';

import { DavHttpError } from '@plaindo/dav-core';
import { z } from 'zod';

import type { WebDavSettings } from './collection-settings-store.js';
import { createWebDavCollectionStorage, webDavCollectionUrl } from './webdav-collection-storage.js';

const requestSchema = z.discriminatedUnion('operation', [
  z.strictObject({
    operation: z.literal('test'), endpoint: z.string().trim().min(1).max(2048),
    username: z.string().trim().min(1).max(512).refine((value) => !value.includes(':')),
    password: z.string().min(1).max(4096), rememberPassword: z.boolean(),
  }),
  z.strictObject({ operation: z.literal('browse'), collectionId: z.uuid() }),
  z.strictObject({ operation: z.literal('save'), collectionId: z.uuid() }),
  z.strictObject({ operation: z.literal('use_local') }),
  z.strictObject({ operation: z.literal('cancel') }),
]);

export class CollectionSetupError extends Error {}

export const webDavSetupEndpoint = z.string().trim().min(1).max(2048).transform((address, context) => {
  try { return webDavCollectionUrl(address).href; }
  catch {
    context.addIssue({ code: 'custom', message: 'Use an HTTPS WebDAV collection URL without credentials, parameters or a fragment.' });
    return z.NEVER;
  }
});

export function webDavStorage(settings: WebDavSettings, send: typeof fetch = fetch) {
  // Reads of the standard GTD.txt lists can start together. Keep the number of
  // concurrent connections small for WebDAV servers with short accept queues.
  const slots = Array.from({ length: 4 }, () => Promise.resolve());
  let slot = 0;
  return createWebDavCollectionStorage(settings.endpoint, {
    headers: { Authorization: 'Basic ' + Buffer.from(settings.username + ':' + settings.password).toString('base64') },
    fetch: (input, init) => {
      const current = slot;
      slot = (slot + 1) % slots.length;
      const result = slots[current].then(() => send(input, {
        ...init,
        signal: init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
      }));
      slots[current] = result.then(() => undefined, () => undefined);
      return result;
    },
  });
}

type Choice = { id: string; name: string; endpoint: string };
type Result = { response: object; outcome?: 'saved' | 'cancelled' };

export function createCollectionSetup(
  current: WebDavSettings | undefined, cleanupPending: boolean,
  commit: (settings: WebDavSettings | undefined, active: () => boolean) => Promise<boolean>,
  send: typeof fetch = fetch, suggestedEndpoint?: string,
) {
  let saved = current;
  let tested: WebDavSettings | undefined;
  let choices: Choice[] = [];
  const visited = new Map<string, Choice>();

  function snapshot() {
    return {
      mode: saved ? 'webdav' : 'local', endpoint: saved?.endpoint, username: saved?.username,
      rememberPassword: saved?.rememberPassword ?? false, cleanupPending, suggestedEndpoint,
    };
  }

  function choice(endpoint: string, name: string): Choice {
    const item = { id: randomUUID(), endpoint, name };
    visited.set(item.id, item);
    return item;
  }

  async function browse(login: WebDavSettings, endpoint: string) {
    const storage = webDavStorage({ ...login, endpoint }, send);
    try {
      const entries = await storage.list();
      return [
        choice(endpoint, 'Use this folder'),
        ...entries.filter((entry) => entry.collection).map((entry) => choice(
          new URL(entry.path.split('/').map(encodeURIComponent).join('/') + '/', endpoint).href, entry.path,
        )),
      ];
    } catch (error) {
      if (error instanceof DavHttpError && (error.status === 401 || error.status === 403)) {
        throw new CollectionSetupError('WebDAV did not grant read access. Check the credentials and permissions.');
      }
      if (error instanceof DavHttpError && error.status === 404) {
        throw new CollectionSetupError('The WebDAV folder was not found. Check the URL.');
      }
      throw new CollectionSetupError('Could not read the WebDAV folder. Check the HTTPS address and connection.');
    }
  }

  function selected(id: string, forBrowse: boolean) {
    const entry = forBrowse ? visited.get(id) : choices.find((candidate) => candidate.id === id);
    if (!entry || !tested) throw new CollectionSetupError('Choose a folder from the last successful connection test.');
    return { entry, login: tested };
  }

  async function handle(input: unknown, active: () => boolean): Promise<Result> {
    const request = requestSchema.safeParse(input);
    if (!request.success) throw new CollectionSetupError('Check the values in the form.');
    const data = request.data;
    switch (data.operation) {
      case 'test': {
        choices = [];
        visited.clear();
        tested = undefined;
        const login = { endpoint: data.endpoint, username: data.username,
          password: data.password, rememberPassword: data.rememberPassword };
        try {
          login.endpoint = webDavCollectionUrl(login.endpoint).href;
        } catch {
          throw new CollectionSetupError('Use an HTTPS WebDAV URL without credentials, parameters or a fragment.');
        }
        const next = await browse(login, login.endpoint);
        if (!active()) throw new CollectionSetupError('This settings session has expired.');
        tested = login;
        choices = next;
        break;
      }
      case 'browse': {
        const { entry, login } = selected(data.collectionId, true);
        const next = await browse(login, entry.endpoint);
        if (!active()) throw new CollectionSetupError('This settings session has expired.');
        choices = next;
        break;
      }
      case 'save': {
        const { entry, login } = selected(data.collectionId, false);
        const settings = { ...login, endpoint: entry.endpoint };
        await browse(settings, settings.endpoint);
        if (!active()) throw new CollectionSetupError('This settings session has expired.');
        const warning = await commit(settings, active);
        return { outcome: 'saved', response: {
          message: 'WebDAV saved. MCP can read this collection, add items to Inbox and edit individual records after approval.' +
            (warning ? ' Unlock the system password store, reopen settings and save again to clean up an old password.' : ''),
        } };
      }
      case 'use_local': {
        const warning = await commit(undefined, active);
        return { outcome: 'saved', response: {
          message: 'Local collection selected.' +
            (warning ? ' Unlock the system password store, reopen settings and save again to clean up an old password.' : ''),
        } };
      }
      case 'cancel': return { outcome: 'cancelled', response: { message: 'Changes cancelled.' } };
    }
    return { response: { collections: choices.map(({ id, name }) => ({ id, name })) } };
  }

  return { snapshot, handle, dispose() { saved = undefined; tested = undefined; choices = []; visited.clear(); } };
}

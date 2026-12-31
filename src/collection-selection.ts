import { lockCurrentWebDavSettings, readCollectionSettings, webDavSettingsRevision, writeCollectionSettings } from './collection-settings-store.js';
import type { WebDavSettings } from './collection-settings-store.js';
import { collectionRoot } from './verified-files.js';
import { createCollectionSetup, webDavStorage } from './webdav-setup.js';
import type { WebDavCollectionReader, WebDavCollectionWriter } from './webdav-collection-storage.js';

export type SelectedCollection = string | WebDavCollectionReader;
export type WebDavWriteTarget = {
  endpoint: string;
  account: string;
  revision: ReturnType<typeof webDavSettingsRevision>;
  storage: WebDavCollectionWriter;
  active(): boolean;
  lockSettings(): ReturnType<typeof lockCurrentWebDavSettings>;
};

async function requireReconnect(): Promise<never> {
  throw Object.assign(new Error('Reconnect to the WebDAV collection in MCP settings.'), { code: 'WEBDAV_RECONNECT_REQUIRED' });
}

export async function collectionSelection(folder: string) {
  let running: WebDavSettings | undefined;
  let source: SelectedCollection = folder;
  let writeTarget: WebDavWriteTarget | undefined;
  let onChange: ((local: boolean) => void) | undefined;

  function apply(settings?: WebDavSettings) {
    const previous = running;
    running = settings;
    writeTarget = undefined;
    if (!settings) source = folder;
    else if (!settings.password) {
      source = { open: requireReconnect, stat: requireReconnect, list: requireReconnect, get: requireReconnect };
    } else {
      const storage = webDavStorage(settings);
      source = storage;
      writeTarget = { endpoint: settings.endpoint, account: settings.username, revision: webDavSettingsRevision(settings), storage,
        active: () => source === storage, lockSettings: () => lockCurrentWebDavSettings(settings) };
    }
    if (!!previous !== !!running) onChange?.(!running);
  }

  try {
    const root = await collectionRoot(folder);
    apply((await readCollectionSettings(root)).settings);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // Keep diagnostics available when a configured local folder no longer exists.
  }

  return {
    source: () => source,
    writeTarget: () => writeTarget,
    label: () => running?.endpoint ?? folder,
    onChange(callback: (local: boolean) => void) {
      onChange = callback;
      callback(!running);
    },
    async openSetup(root: string, suggestedEndpoint?: string) {
      const current = await readCollectionSettings(root, running);
      apply(current.settings);
      return createCollectionSetup(running, current.cleanupPending, async (settings, active) => {
        const warning = await writeCollectionSettings(root, settings, current.revision, active);
        apply(settings);
        return warning;
      }, undefined, suggestedEndpoint);
    },
  };
}

export type CollectionSelection = Awaited<ReturnType<typeof collectionSelection>>;

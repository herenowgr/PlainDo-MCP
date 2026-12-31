import { createDavClient, DavHttpError, isStrongEtag } from '@plaindo/dav-core';
import type { DavClientOptions, DavEntry } from '@plaindo/dav-core';
import { collectionFiles, contextsFile } from '@plaindo/gtdtxt-core';

import { isLiteralCollectionPath } from './collection-path.js';

type Options = Pick<DavClientOptions, 'fetch' | 'headers' | 'signal'>;
type Entry = { path: string; collection: boolean; etag?: string };
const rootFiles = new Set<string>([...collectionFiles, contextsFile]);

function isCollectionResource(path: string) {
  return rootFiles.has(path) || isLiteralCollectionPath(path);
}

function resourceEntry(path: string, entry: DavEntry): Entry {
  return { path, collection: entry.collection, ...(isStrongEtag(entry.etag) && { etag: entry.etag }) };
}

export function webDavCollectionUrl(address: string) {
  const root = new URL(address);
  if (root.protocol !== 'https:' || root.username || root.password || /[?#]/u.test(root.href) ||
      /%(?:2f|5c)/iu.test(root.pathname)) {
    throw new TypeError('Use an HTTPS WebDAV collection URL without credentials, parameters or a fragment.');
  }
  root.pathname = root.pathname.replace(/\/+$/u, '') + '/';
  return root;
}

export function createWebDavCollectionStorage(address: string, options: Options) {
  const root = webDavCollectionUrl(address);
  const headers = new Headers(options.headers);
  headers.delete('If-Match');
  headers.delete('If-None-Match');
  headers.delete('Range');
  const dav = createDavClient(root.href, { fetch: options.fetch, headers, signal: options.signal });

  function resourceUrl(path: string) {
    if (!isCollectionResource(path)) throw new TypeError('Use a literal collection-relative path.');
    return new URL(path.split('/').map(encodeURIComponent).join('/'), root).href;
  }

  async function stat(path = '') {
    try {
      return resourceEntry(path, await dav.stat(path === '' ? root.href : resourceUrl(path)));
    } catch (error) {
      if (error instanceof DavHttpError && error.status === 404) return undefined;
      throw error;
    }
  }

  async function list(path = '') {
    const url = path === '' ? root.href : resourceUrl(path) + '/';
    const directory = new URL(url).pathname;
    return (await dav.list(url)).flatMap((entry) => {
      const member = new URL(entry.url).pathname.replace(/\/$/u, '');
      const name = decodeURIComponent(member.slice(directory.length));
      if (!name || name.includes('/') || name.includes('\\')) {
        throw new Error('The server returned an invalid WebDAV entry name.');
      }
      const relativePath = path === '' ? name : path + '/' + name;
      return isCollectionResource(relativePath) ? [resourceEntry(relativePath, entry)] : [];
    });
  }

  async function get(path: string) {
    const response = await dav.get(resourceUrl(path));
    if (response.status !== 200) {
      await response.body?.cancel();
      if (response.status === 404) return undefined;
      throw new DavHttpError(response.status);
    }
    const etag = response.headers.get('ETag');
    const bytes = new Uint8Array(await response.arrayBuffer());
    return { bytes, ...(isStrongEtag(etag) && { etag }) };
  }

  async function open(): Promise<(file: string) => Promise<Uint8Array | undefined>> {
    const collection = await stat();
    if (!collection) throw new DavHttpError(404);
    if (!collection.collection) throw Object.assign(new Error('The WebDAV URL does not identify a collection.'), { code: 'NOT_A_DIRECTORY' });
    return async (file) => (await get(file))?.bytes;
  }

  async function confirmMutation(response: Response) {
    await response.body?.cancel();
    if (![200, 201, 204].includes(response.status)) throw new DavHttpError(response.status);
    const etag = response.headers.get('ETag');
    return isStrongEtag(etag) ? { etag } : {};
  }

  return {
    open, stat, list, get,
    async create(path: string, bytes: Uint8Array, contentType = 'application/octet-stream') {
      return confirmMutation(await dav.create(resourceUrl(path), new Uint8Array(bytes), contentType));
    },
    async update(path: string, bytes: Uint8Array, etag: string, contentType = 'application/octet-stream') {
      return confirmMutation(await dav.update(resourceUrl(path), new Uint8Array(bytes), contentType, etag));
    },
    async remove(path: string, etag: string) {
      return confirmMutation(await dav.remove(resourceUrl(path), etag));
    },
  };
}

export type WebDavCollectionReader = Pick<ReturnType<typeof createWebDavCollectionStorage>, 'open' | 'stat' | 'list' | 'get'>;
export type WebDavCollectionWriter = Pick<ReturnType<typeof createWebDavCollectionStorage>, 'get' | 'create' | 'update' | 'remove'>;

export async function listWebDavDirectory(storage: WebDavCollectionReader, path: string) {
  const entry = await storage.stat(path);
  if (!entry) return [];
  if (!entry.collection) {
    throw Object.assign(new Error('The WebDAV path does not identify a directory.'), { code: 'NOT_A_DIRECTORY' });
  }
  return storage.list(path);
}

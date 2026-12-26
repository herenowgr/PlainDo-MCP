import { lstat, opendir } from 'node:fs/promises';
import { join } from 'node:path';

import { DavHttpError } from '@plaindo/dav-core';
import { collectionFiles, contextsFile } from '@plaindo/gtdtxt-core';
import type { CollectionFile } from '@plaindo/gtdtxt-core';

import { hasDisplacedTarget } from './replace-local-file.js';
import { collectionRoot, readVerifiedFile } from './verified-files.js';

type ListRead<File extends string = CollectionFile> =
  | { file: File; status: 'found'; text: string }
  | { file: File; status: 'missing' }
  | { file: File; status: 'unreadable'; reason: string };

type CollectionRead =
  | { lists: ListRead[]; folderError: null }
  | { lists: []; folderError: string };

type ListFile = CollectionFile | typeof contextsFile;
type ReadBytes = (file: ListFile) => Promise<Uint8Array | undefined>;

export type CollectionSource = string | { open(): Promise<ReadBytes> };

const listDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function fileErrorCode(error: unknown): string {
  if (error instanceof DavHttpError) return `HTTP_${error.status}`;
  return (error as NodeJS.ErrnoException | undefined)?.code ?? 'UNKNOWN';
}

function decodeList<File extends ListFile>(file: File, bytes: Uint8Array | undefined): ListRead<File> {
  if (bytes === undefined) return { file, status: 'missing' };
  try {
    return { file, status: 'found', text: listDecoder.decode(bytes) };
  } catch (error) {
    if (error instanceof TypeError) return { file, status: 'unreadable', reason: 'INVALID_UTF8' };
    throw error;
  }
}

async function readLocalList<File extends ListFile>(folder: string, file: File): Promise<ListRead<File>> {
  const path = join(folder, file);

  try {
    const entry = await lstat(path);
    if (!entry.isFile()) {
      return { file, status: 'unreadable', reason: 'NOT_A_REGULAR_FILE' };
    }

    return decodeList(file, await readVerifiedFile(path));
  } catch (error) {
    const reason = fileErrorCode(error);
    if (reason === 'ENOENT') {
      if (await hasDisplacedTarget(path).catch(() => true)) return { file, status: 'unreadable', reason: 'INTERRUPTED_WRITE' };
      return { file, status: 'missing' };
    }
    return { file, status: 'unreadable', reason };
  }
}

async function readRemoteList<File extends ListFile>(read: ReadBytes, file: File): Promise<ListRead<File>> {
  try {
    return decodeList(file, await read(file));
  } catch (error) {
    return { file, status: 'unreadable', reason: fileErrorCode(error) };
  }
}

async function openLocalFolder(folder: string) {
  const root = await collectionRoot(folder);
  const directory = await opendir(root);
  await directory.close();
  return <File extends ListFile>(file: File) => readLocalList(root, file);
}

export async function readContextCatalog(source: CollectionSource) {
  return typeof source === 'string'
    ? readLocalList(await collectionRoot(source), contextsFile)
    : readRemoteList(await source.open(), contextsFile);
}

export async function readCollection(
  source: CollectionSource,
  files: readonly CollectionFile[] = collectionFiles,
): Promise<CollectionRead> {
  let readList: (file: CollectionFile) => Promise<ListRead>;
  try {
    if (typeof source === 'string') {
      readList = await openLocalFolder(source);
    } else {
      const read = await source.open();
      readList = (file) => readRemoteList(read, file);
    }
  } catch (error) {
    return { lists: [], folderError: fileErrorCode(error) };
  }

  const lists = await Promise.all(files.map(readList));
  return { lists, folderError: null };
}

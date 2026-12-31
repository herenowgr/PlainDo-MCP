import { realpath } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, sep } from 'node:path';

import { normalizeAttachmentPath } from '@plaindo/gtdtxt-core';

const textExtensions = new Set(['.txt', '.text', '.md', '.markdown', '.csv', '.tsv', '.log', '.json', '.yaml', '.yml', '.org', '.rst']);
const writeArtifact = /^\.gtdtxt-(?:mcp-(?:[a-f0-9]{64}|[a-f0-9-]{36})\.tmp(?:\.lock|\.swap)?|owner-[a-f0-9-]{36}\.tmp|reclaim-[a-f0-9-]{36}\.lock)$/iu;

export function isNotePath(path: string): boolean {
  return path.startsWith('files/') && isTextPath(path);
}

export function isTextPath(path: string): boolean {
  return textExtensions.has(extname(path).toLowerCase());
}

export function isLiteralCollectionPath(path: string): boolean {
  return normalizeAttachmentPath(path) === path && !/[:<>"|?*]/u.test(path) &&
    path.split('/').every((part) => !writeArtifact.test(part) && !/[. ]$/u.test(part) &&
      !/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/iu.test(part));
}

export async function resolveCollectionEntry(root: string, path: string): Promise<string> {
  const resolved = await realpath(join(root, path));
  const inside = relative(root, resolved);
  if (!inside || isAbsolute(inside) || relative(join(root, path), resolved) || inside.split(sep)[0] === '..' ||
      inside.split(sep).some((part) => writeArtifact.test(part)) ||
      !normalizeAttachmentPath(inside.split(sep).join('/'), true)) {
    throw Object.assign(new Error('The path resolves outside the permitted collection files.'), { code: 'OUTSIDE_COLLECTION' });
  }
  return resolved;
}

import { link } from 'node:fs/promises';

export async function publishNewFile(source: string, target: string) {
  await link(source, target);
}

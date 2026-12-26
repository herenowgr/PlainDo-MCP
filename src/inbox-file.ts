import { parseDocument } from '@plaindo/gtdtxt-core';

export const inboxFile = 'inbox.txt';

export function appendInboxRecord(text: string, record: string): string {
  const { lines } = parseDocument(text);
  const ending = lines.find((line) => line.ending)?.ending || '\n';
  const last = lines.at(-1);
  return text + (last && !last.ending ? ending : '') + record + (last?.ending ? ending : '');
}

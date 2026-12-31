import { UnrepresentableChecklistItemError } from '@plaindo/gtdtxt-core/models/checklists';

export class ChecklistEditError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export function checklistEditResult(error: unknown) {
  if (error instanceof ChecklistEditError) return { code: error.code, message: error.message };
  if (!(error instanceof UnrepresentableChecklistItemError)) return;

  const { item } = error;
  const correction = item.text.startsWith('\uFEFF')
    ? 'Remove the invisible leading character (U+FEFF) and reword the item so it does not start with “x ”.'
    : item.text.startsWith('x ')
      ? 'Reword the item so its text does not start with “x ”.'
      : 'Give the item some text so it does not become a blank line.';
  return {
    code: 'CHECKLIST_ITEM_NOT_REPRESENTABLE',
    message: `Item on line ${item.line + 1} cannot be saved unchecked. ${correction} If the item is in a saved file, reread that file after editing it.`,
  };
}

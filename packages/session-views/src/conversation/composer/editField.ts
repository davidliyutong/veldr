import { MAX_PROMPT } from '@workspace/conversation/model';
import { normalizeDraft, type ComposerDraft } from '@workspace/conversation/drafts';

/** Makes text the field's value as an edit of the user's. Assigning `value`,
 * as React does, empties the browser's undo stack; its editing command, though
 * deprecated, is the only way onto that stack, which the Undo of the keyboard,
 * the application menu and the context menu all use. Only what differs is
 * replaced. Every caller's edit gives the field the keyboard, which the
 * command needs. Where the field takes no edit (hidden by the Markdown
 * preview, read-only), the caller's render sets the value. */
export function editField(el: HTMLTextAreaElement | null, text: string): void {
  if (!el || el.value === text || el.readOnly || el.disabled) return;
  const document = el.ownerDocument;
  if (typeof document.execCommand !== 'function') return;
  if (document.activeElement !== el) el.focus({ preventScroll: true });
  if (document.activeElement !== el) return;
  const old = el.value;
  const most = Math.min(old.length, text.length);
  let start = 0;
  while (start < most && old[start] === text[start]) start++;
  // Never between the halves of a surrogate pair.
  if (start > 0 && /[\uD800-\uDBFF]/.test(old[start - 1])) start--;
  let tail = 0;
  while (tail < most - start && old[old.length - 1 - tail] === text[text.length - 1 - tail]) tail++;
  if (tail > 0 && /[\uDC00-\uDFFF]/.test(old[old.length - tail])) tail--;
  el.setSelectionRange(start, old.length - tail);
  const insert = text.slice(start, text.length - tail);
  if (insert) document.execCommand('insertText', false, insert);
  else document.execCommand('delete');
}

// Native undo owns text, grouping, selection and the menu actions. Remember
// only the reference changes that belong to a text edit. A later file pick
// or image paste must survive undoing an earlier completion.
function added<T>(items: T[], previous: T[], key: (item: T) => string): T[] {
  if (items === previous || !items.length) return [];
  const known = new Set(previous.map(key));
  return items.filter((item) => !known.has(key(item)));
}

function difference(a: ComposerDraft, b: ComposerDraft): ComposerDraft {
  return {
    text: a.text,
    mentions: added(a.mentions, b.mentions, (m) => m.path),
    attachedFiles: added(a.attachedFiles, b.attachedFiles, (f) => f.path),
    attachments: added(a.attachments, b.attachments, (a) => a.id),
  };
}

function restore<T>(current: T[], remove: T[], add: T[], key: (item: T) => string): T[] {
  if (!remove.length && !add.length) return current;
  const kept = current.filter((item) => !remove.includes(item));
  return kept.concat(added(add, kept, key));
}

function editBetween(previous: ComposerDraft, next: ComposerDraft) {
  const before = difference(previous, next);
  const after = difference(next, previous);
  const size =
    before.text.length + after.text.length + [...before.attachments, ...after.attachments].reduce((n, a) => n + a.data.length, 0);
  return { before, after, size };
}

export class DraftEdits {
  private readonly edits: ReturnType<typeof editBetween>[] = [];
  private cursor = 0;

  clear() {
    this.edits.length = this.cursor = 0;
  }

  apply(current: ComposerDraft, patch: Partial<ComposerDraft>, inputType?: string): ComposerDraft {
    if (patch.text === undefined || patch.text === current.text) return normalizeDraft({ ...current, ...patch });
    if (inputType === 'historyUndo' || inputType === 'historyRedo') {
      return this.replay(current, patch.text, inputType === 'historyUndo');
    }

    this.edits.length = this.cursor;
    const next = normalizeDraft({ ...current, ...patch });
    if (next.mentions === current.mentions && next.attachedFiles === current.attachedFiles && next.attachments === current.attachments)
      return next;
    this.edits.push(editBetween(current, next));
    // Keep at least the latest edit, even for an oversized unsent draft.
    let total = this.edits.reduce((n, edit) => n + edit.size, 0);
    while (this.edits.length > 100 || (this.edits.length > 1 && total > MAX_PROMPT)) total -= this.edits.shift()!.size;
    this.cursor = this.edits.length;
    return next;
  }

  private replay(current: ComposerDraft, text: string, undo: boolean): ComposerDraft {
    const index = undo ? this.cursor - 1 : this.cursor;
    const edit = this.edits[index];
    const from = undo ? edit?.after : edit?.before;
    const to = undo ? edit?.before : edit?.after;
    // Ordinary native typing can take any number of steps between two completions.
    if (from?.text !== current.text || to?.text !== text) return normalizeDraft({ ...current, text });
    const next = normalizeDraft({
      text,
      mentions: restore(current.mentions, from.mentions, to.mentions, (m) => m.path),
      attachedFiles: restore(current.attachedFiles, from.attachedFiles, to.attachedFiles, (f) => f.path),
      attachments: restore(current.attachments, from.attachments, to.attachments, (a) => a.id),
    });
    // Replay only what actually changed. An explicitly removed chip stays removed.
    this.edits[index] = undo ? editBetween(next, current) : editBetween(current, next);
    this.cursor += undo ? -1 : 1;
    return next;
  }
}

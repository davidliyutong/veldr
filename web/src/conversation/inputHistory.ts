// The input history of the fields that send the user's text to a coding
// agent: a chat's composer (Composer.tsx) and the terminal preview's Send to
// Terminal bar (components/terminalPreview/TerminalPreviewCurtain.tsx), as an
// agent's own prompt has one. ArrowUp recalls the previous input and
// ArrowDown the next, back to the draft the user was writing, which comes
// back as it was.
//
// Keys go to the history only when they would not move the caret within
// the text: not with a modifier, a selection, an IME composition (the
// caller also leaves them to an open `/` or `@` list first); ArrowUp from
// an empty field, from the caret at the very start of the text, or, once
// recalling, from its first line; ArrowDown, while recalling, from the last
// line. The first ArrowUp in a draft thus moves the caret to its start, as
// the browser does, and only the next one recalls. An entry recalled by
// ArrowUp puts the caret at its start (the next ArrowUp goes further back),
// by ArrowDown at its end. Editing a recalled entry makes it the draft.
//
// The entries are the conversation's own prompts of the user, as the field's
// view has them loaded (the chat's log, the agent's transcript: kept on the
// machine, by the agent and the chat host, within their own bounds), then
// what this page sent through the field that is not among them yet: an
// input is the conversation's once the conversation has its text more
// often than when it was sent (a text sent again is the newest until then,
// wherever it came before). Only the latter is held here, in memory, by
// field (a chat, a terminal):
// bounded, and never written to the browser's storage, since prompts may
// hold what the user would keep off the disk; the conversation brings the
// rest back after a reload.
//
// A walk is anchored at the entry it shows, not at a distance from the
// newest: a prompt the conversation gains meanwhile (the agent's log
// growing while the user goes through it) moves nothing under the caret.
import { useMemo, useRef } from 'react';
import { inClientScope, onForgetClientScope } from '../lib/clientScope';

/** The most entries a field recalls. */
export const MAX_ENTRIES = 100;
/** The longest input kept and recalled, in UTF-16 units. */
export const MAX_ENTRY_CHARS = 16_384;
/** The most fields whose sent inputs are held, and their characters in all:
 * the least recently used go first. */
export const MAX_FIELDS = 200;
export const MAX_TOTAL_CHARS = 1_000_000;

/** An input sent through a field: its text, and how many times the
 * conversation had that text when it was sent. */
interface Sent {
  text: string;
  logged: number;
}

const sent = new Map<string, Sent[]>();
let total = 0;

const norm = (text: string): string => text.replace(/\s+$/, '');
const keepable = (text: string): boolean => text.trim() !== '' && text.length <= MAX_ENTRY_CHARS;

/** How many times each text is among list (normalized). */
function counts(list: readonly string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const t of list) out.set(t, (out.get(t) ?? 0) + 1);
  return out;
}

/** Remembers text as sent through the field key, earlier being the
 * conversation's own prompts of the user as the field has them then. */
export function recordInput(key: string | undefined, text: string, earlier: readonly string[] = []): void {
  if (!key) return;
  const t = norm(text);
  if (!keepable(t)) return;
  const logged = earlier.filter((x) => norm(x) === t).length;
  const list = sent.get(key) ?? [];
  sent.delete(key);
  const last = list[list.length - 1];
  if (last?.text === t) last.logged = logged;
  else {
    list.push({ text: t, logged });
    total += t.length;
  }
  while (list.length > MAX_ENTRIES) total -= list.shift()!.text.length;
  sent.set(key, list);
  // The fields used least recently go first, then this one's oldest.
  for (const [k, l] of sent) {
    if (sent.size <= MAX_FIELDS && total <= MAX_TOTAL_CHARS) break;
    if (k === key) continue;
    sent.delete(k);
    for (const x of l) total -= x.text.length;
  }
  while (total > MAX_TOTAL_CHARS && list.length > 1) total -= list.shift()!.text.length;
}

// The inputs of a scope's fields (keyed by their sources' ids, in the
// client's scope) go with it.
onForgetClientScope((scope) => {
  for (const [k, l] of [...sent]) {
    if (!inClientScope(k, scope)) continue;
    sent.delete(k);
    for (const x of l) total -= x.text.length;
  }
});

/** Forgets every field's inputs (tests). */
export function clearInputHistory(): void {
  sent.clear();
  total = 0;
}

/** The entries of field key, oldest first: earlier (the conversation's own
 * prompts of the user, oldest first), then what the page sent through the
 * field that earlier does not have yet (no more often than when it was
 * sent); each text once, where it came last, at most MAX_ENTRIES. */
export function inputHistory(key: string | undefined, earlier: readonly string[] = []): string[] {
  const own = earlier.map(norm).filter(keepable);
  const has = counts(own);
  const pending = (key ? (sent.get(key) ?? []) : []).filter((s) => (has.get(s.text) ?? 0) <= s.logged).map((s) => s.text);
  const all = [...own, ...pending];
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = all.length - 1; i >= 0 && out.length < MAX_ENTRIES; i--) {
    if (seen.has(all[i])) continue;
    seen.add(all[i]);
    out.push(all[i]);
  }
  return out.reverse();
}

/** Where a field is in its history: index -1 at the draft, else the entry
 * that many before the newest when it was recalled; shown, the text it
 * showed then, which places the walk among the entries as they are now
 * (each text is once among them; index only when it is gone). */
export interface HistoryWalk {
  index: number;
  draft: string;
  shown?: string;
}

export const AT_DRAFT: HistoryWalk = { index: -1, draft: '' };

/** The field as a key finds it: its text and selection. */
export interface FieldState {
  value: string;
  start: number;
  end: number;
}

/** What a key does to the field: the text and caret to show, and where in
 * the history that is. */
export interface HistoryStep {
  walk: HistoryWalk;
  text: string;
  caret: number;
}

/** The history's direction of a keydown; undefined for a key, or a state,
 * it leaves to the field (a modifier, an IME composition). */
export function historyDirection(e: {
  key: string;
  shiftKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
}): 'up' | 'down' | undefined {
  if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || e.isComposing || e.keyCode === 229) return undefined;
  return e.key === 'ArrowUp' ? 'up' : e.key === 'ArrowDown' ? 'down' : undefined;
}

/** What ArrowUp or ArrowDown (dir) does in field, walk being where it is in
 * entries (oldest first); undefined when the key is the field's (moves the
 * caret), or there is nothing further. */
export function historyStep(entries: readonly string[], walk: HistoryWalk, dir: 'up' | 'down', field: FieldState): HistoryStep | undefined {
  const { value, start, end } = field;
  if (start !== end) return undefined;
  // Edited since it was recalled: what the field has is the draft now.
  const recalling = walk.index >= 0 && value === walk.shown;
  const draft = recalling ? walk.draft : value;
  // The position shown, oldest first; entries.length is the draft.
  let pos = entries.length;
  if (recalling) {
    const now = entries.indexOf(walk.shown!);
    pos = now >= 0 ? now : Math.max(0, Math.min(entries.length - 1, entries.length - 1 - walk.index));
  }
  const show = (p: number, caret: 'start' | 'end'): HistoryStep => {
    const text = entries[p];
    return { walk: { index: entries.length - 1 - p, draft, shown: text }, text, caret: caret === 'start' ? 0 : text.length };
  };
  if (dir === 'up') {
    if (recalling ? value.slice(0, start).includes('\n') : value !== '' && start !== 0) return undefined;
    if (pos - 1 < 0) return undefined;
    return show(pos - 1, 'start');
  }
  if (!recalling || value.slice(end).includes('\n')) return undefined;
  if (pos + 1 >= entries.length) return { walk: { index: -1, draft: '' }, text: draft, caret: draft.length };
  return show(pos + 1, 'end');
}

/** A field's history (field key: a chat, a terminal): step answers a
 * keydown of the field with the text and caret to show (undefined: the
 * key is the field's), earlier being the conversation's own prompts of the
 * user, oldest first; record remembers what the field sent (with earlier
 * as the field has it then) and goes back to the draft. */
export function useInputHistory(key: string | undefined) {
  const walk = useRef<HistoryWalk>(AT_DRAFT);
  const of = useRef(key);
  if (of.current !== key) {
    of.current = key;
    walk.current = AT_DRAFT;
  }
  return useMemo(
    () => ({
      step(
        e: Parameters<typeof historyDirection>[0],
        field: FieldState,
        earlier?: readonly string[],
      ): { text: string; caret: number } | undefined {
        const dir = historyDirection(e);
        if (!dir) return undefined;
        const next = historyStep(inputHistory(key, earlier), walk.current, dir, field);
        if (!next) return undefined;
        walk.current = next.walk;
        return { text: next.text, caret: next.caret };
      },
      record(text: string, earlier?: readonly string[]) {
        recordInput(key, text, earlier);
        walk.current = AT_DRAFT;
      },
    }),
    [key],
  );
}

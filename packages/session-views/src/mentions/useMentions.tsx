// The `@` list of a multi-line field, from the one mention source
// (model.ts): useMentionItems finds what the `@` word at the caret may
// name (the input's files, asked a moment after the last key, and the
// page's terminals and machines), for the chat composer, which keeps its
// `/` commands in the same list (conversation/composer/useComposerMenu.ts);
// useMentionField is the whole of it for a plain field (a commit message):
// the list, its keys and what a choice inserts.
//
// Keys, as in the composer: typing filters, ↑ ↓ move (wrapping), Enter and
// Tab take the row, Escape closes the list until the word ends (Tab on the
// word opens it again), and the field keeps the keyboard throughout, naming
// the row with aria-activedescendant.
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import type { FileSuggestion } from '@workspace/conversation/source';
import { t } from '@workspace/session-i18n';
import { optionId } from '@workspace/ui/OptionList';
import { CaretList, mentionIcon, type CaretItem } from './CaretList';
import { MAX_FILES } from './model';
import { mentionInsert, placeMention, type MentionStyle } from './insert';
import { mentionAt, mentionsVersion, suggestMentions, type Mention, type MentionContext, type MentionKind } from './model';

/** How long after a keystroke the files that match are asked for. */
export const SUGGEST_MS = 80;

/** Finds an input's files for a query. */
export type FindFiles = (query: string, signal: AbortSignal) => Promise<FileSuggestion[]>;

/** What the `@` word may name: the files found for it (undefined while
 * they are asked for, or when the input has none to offer) and the
 * page's terminals and machines that match. */
export function useMentionItems({
  query,
  word,
  enabled,
  ctx,
  files,
  filesKey,
  kinds,
}: {
  /** What is typed after the `@` (undefined: no `@` word at the caret). */
  query: string | undefined;
  /** Where the word begins: a new word asks again. */
  word?: number;
  /** False while the list is closed (no files are asked for). */
  enabled: boolean;
  ctx: MentionContext;
  files?: FindFiles;
  /** Changes when what finds the files does. */
  filesKey?: unknown;
  /** The kinds besides files offered (default: terminals and machines). */
  kinds?: readonly MentionKind[];
}): { files?: FileSuggestion[]; others: Mention[]; ready: boolean } {
  const [found, setFound] = useState<{ query: string; items: FileSuggestion[] } | undefined>(undefined);
  const find = useRef(files);
  find.current = files;
  const asks = query !== undefined && enabled && !!files;
  useEffect(() => {
    if (!asks) return;
    let current = true;
    const ac = new AbortController();
    const id = setTimeout(() => {
      find.current!(query!, ac.signal).then(
        (items) => current && setFound({ query: query!, items: Array.isArray(items) ? items.slice(0, MAX_FILES) : [] }),
        () => current && !ac.signal.aborted && setFound({ query: query!, items: [] }),
      );
    }, SUGGEST_MS);
    return () => {
      current = false;
      ac.abort();
      clearTimeout(id);
    };
  }, [asks, query, word, filesKey]);
  const version = mentionsVersion();
  const kindsKey = kinds?.join(',');
  // Read even while the list is closed: Tab on its word opens it again.
  const others = useMemo(
    () => (query === undefined ? [] : suggestMentions(query, ctx, kinds)),
    // ctx and kinds by value; version: a kind registered or removed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [query, ctx.m, ctx.dir, kindsKey, version],
  );
  if (!files) return { others, ready: true };
  const mine = found && found.query === query ? found.items : undefined;
  return { files: mine, others, ready: mine !== undefined };
}

/** A file found, as a mention. */
export function fileMention(m: string, f: FileSuggestion): Mention {
  const isDir = f.isDir === true || f.label.endsWith('/');
  const label = isDir && !f.label.endsWith('/') ? `${f.label}/` : f.label;
  const cut = label.replace(/\/+$/, '').lastIndexOf('/');
  return {
    ref: { kind: isDir ? 'dir' : 'file', m, path: f.path },
    label,
    ...(cut > 0 ? { detail: label.slice(0, cut) } : {}),
  };
}

/** A mention's row of the list. */
export function mentionItem(x: Mention, key: string): CaretItem {
  return { key, label: x.label, description: x.detail, icon: mentionIcon(x) };
}

export interface MentionField {
  /** The list, while it shows (render it beside the field). */
  popup: ReactNode;
  /** Its keys; true when it took the key. */
  onKeyDown(e: KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>): boolean;
  /** The field's caret moved (its select and change events). */
  onCaret(caret: number): void;
  /** The field's attributes that name the list and the row of the keys. */
  fieldProps: {
    'aria-autocomplete': 'list';
    'aria-controls'?: string;
    'aria-activedescendant'?: string;
    onBlur(): void;
    onFocus(): void;
  };
}

/** The `@` list of a plain field: text and setText are the field's value;
 * a choice is inserted as `style` says (insert.ts), and onError says why
 * one could not be (a terminal whose screen could not be read). */
export function useMentionField({
  text,
  setText,
  inputRef,
  ctx,
  files,
  style,
  label,
  placement,
  onError,
}: {
  text: string;
  setText(next: string): void;
  inputRef: RefObject<HTMLTextAreaElement | HTMLInputElement | null>;
  ctx: MentionContext;
  files?: FindFiles;
  style: MentionStyle;
  /** The list's accessible name (default: Mentions). */
  label?: string;
  placement?: 'top start' | 'bottom start';
  onError(message: string): void;
}): MentionField {
  const listId = useId();
  const [caret, setCaret] = useState<number | undefined>(undefined);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState<number | undefined>(undefined);
  const [active, setActive] = useState(0);
  const latest = useRef(text);
  latest.current = text;
  const at = focused && caret !== undefined ? mentionAt(text, Math.min(caret, text.length)) : undefined;
  const closed = at !== undefined && dismissed === at.start;
  const found = useMentionItems({
    query: at?.query,
    word: at?.start,
    enabled: !!at && !closed,
    ctx,
    files,
    filesKey: `${ctx.m}\n${ctx.dir}`,
  });
  const mentions = useMemo(
    () => (found.ready ? [...(found.files ?? []).map((f) => fileMention(ctx.m ?? '', f)), ...found.others] : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [found.ready, found.files, found.others, ctx.m],
  );
  const open = !!at && !closed && mentions.length > 0;
  const shown = Math.min(active, Math.max(0, mentions.length - 1));
  useEffect(() => setActive(0), [at?.start, at?.query]);
  // The word ended (or another began): a list closed there may open again.
  useEffect(() => {
    if (dismissed !== undefined && at?.start !== dismissed) setDismissed(undefined);
  }, [at?.start, dismissed]);

  const choose = (i: number) => {
    const x = mentions[i];
    if (!at || !x) return;
    const range = { start: at.start, end: at.end };
    const word = text.slice(range.start, range.end);
    // A folder goes on: its files are listed next.
    if (x.ref.kind === 'dir') {
      const next = text.slice(0, range.start) + `@${x.label}` + text.slice(range.end);
      move(next, range.start + 1 + x.label.length);
      return;
    }
    setDismissed(range.start);
    void mentionInsert(x, style, ctx).then(
      (ins) => {
        // The text may have changed meanwhile: in place of the word if it
        // is still there, else at the caret.
        const now = latest.current;
        const still = now.slice(range.start, range.end) === word;
        const el = inputRef.current;
        const here = el ? (el.selectionStart ?? now.length) : now.length;
        const placed = placeMention(now, still ? range : { start: here, end: here }, ins);
        move(placed.text, placed.caret);
      },
      () => onError(t('mentions.unreadable', { name: x.label })),
    );
  };

  /** The field's new text, its caret at pos, the keyboard in it. */
  const move = (next: string, pos: number) => {
    setText(next);
    setCaret(pos);
    queueMicrotask(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(pos, pos);
    });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>): boolean => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return false;
    const plain = !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey;
    if (open) {
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && plain) {
        e.preventDefault();
        const n = mentions.length;
        setActive((shown + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
        return true;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && plain) {
        e.preventDefault();
        choose(shown);
        return true;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setDismissed(at!.start);
        return true;
      }
    } else if (e.key === 'Tab' && plain && at && closed) {
      // Tab on a word whose list was closed opens it again rather than
      // leaving the field.
      e.preventDefault();
      setDismissed(undefined);
      return true;
    }
    return false;
  };

  const items = useMemo(() => mentions.map((x, i) => mentionItem(x, `${x.ref.kind}:${i}:${x.label}`)), [mentions]);
  const popup =
    open && at ? (
      <CaretList
        anchor={inputRef as RefObject<HTMLElement | null>}
        listId={listId}
        items={items}
        query={at.query}
        shown={shown}
        label={label ?? t('mentions.list')}
        placement={placement}
        data-mentions=""
        onHover={setActive}
        onChoose={choose}
        onClose={() => setDismissed(at.start)}
      />
    ) : null;

  return {
    popup,
    onKeyDown,
    onCaret: setCaret,
    fieldProps: {
      'aria-autocomplete': 'list',
      'aria-controls': open ? `${listId}-list` : undefined,
      'aria-activedescendant': open ? optionId(listId, shown) : undefined,
      onBlur: () => setFocused(false),
      onFocus: () => setFocused(true),
    },
  };
}

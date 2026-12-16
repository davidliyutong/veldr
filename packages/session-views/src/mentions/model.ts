/** The most files one query lists. */
export const MAX_FILES = 50;

// The one source of `@` mentions
// (docs/features/52-ui-components.md#lists-dropdowns-and-fields): what a
// multi-line input offers after an `@` that begins a word, and what it
// inserts once one is chosen. A mention stands for an object (an object
// reference, objects.ts): a file or folder of the input's machine and
// directory, a machine, or a terminal of a tab, listed by its tab's name.
//
// Files come from the input (a chat's source knows its directory and how
// to reach its machine; a commit message its repository: files.ts finds
// them for both). Machines and terminals come from the page's stores,
// which this module does not import: the page registers them once
// (mentions/desktop.ts, from main.tsx), so the conversation view, which
// the Mobile PWA draws too, carries no desktop store, and a page that
// registers nothing (the phone) offers only what its input offers.
//
// What a mention inserts is the input's (insert.ts): a chat gets what its
// agent can use, a commit message plain text.
import type { DirRef, FileRef, MachineRef, TerminalRef } from '@workspace/ui/objects';
import { match } from '@workspace/ui/match';

export type MentionKind = 'file' | 'machine' | 'terminal';

export type MentionRef = FileRef | DirRef | MachineRef | TerminalRef;

/** One row of the list: the object, and how the list names it. */
export interface Mention {
  ref: MentionRef;
  /** A file's path relative to the input's directory (a folder's ending
   * in `/`), a machine's name, a terminal's tab name. */
  label: string;
  /** Muted after it: a file's folder, a terminal's workspace and machine,
   * a machine's ssh target. */
  detail?: string;
  /** How a machine is reached (its ssh target), for what a chat's agent
   * is told of it. */
  address?: string;
}

/** Where the input is: its machine and directory. */
export interface MentionContext {
  m?: string;
  dir?: string;
}

/** What the page tells of machines and terminals. */
export interface MentionProvider {
  /** The mentions of its kind whose names match the query, the best and
   * the input's machine's first (at most MAX_PER_KIND). */
  suggest(query: string, ctx: MentionContext): Mention[];
  /** What a mention of it holds as text, for an input that inserts the
   * content (a terminal's screen); rejects with why it cannot be read. */
  content?(ref: MentionRef): Promise<string>;
}

/** The most machines, and the most terminals, one list shows. */
export const MAX_PER_KIND = 8;

const providers = new Map<Exclude<MentionKind, 'file'>, MentionProvider>();
let version = 0;

/** The page names what tells of a kind; returns a function that removes it. */
export function registerMentions(kind: Exclude<MentionKind, 'file'>, p: MentionProvider): () => void {
  providers.set(kind, p);
  version++;
  return () => {
    if (providers.get(kind) !== p) return;
    providers.delete(kind);
    version++;
  };
}

/** Changes when what is registered does (a memo's key). */
export const mentionsVersion = () => version;

/** The kinds besides files the page offers. */
export function mentionKinds(): Exclude<MentionKind, 'file'>[] {
  return [...providers.keys()];
}

/** The machines' and terminals' mentions that match, terminals first (the
 * ones more often meant), each kind ranked by its provider. */
export function suggestMentions(query: string, ctx: MentionContext, kinds: readonly MentionKind[] = ['terminal', 'machine']): Mention[] {
  const out: Mention[] = [];
  for (const kind of ['terminal', 'machine'] as const) {
    if (!kinds.includes(kind)) continue;
    const p = providers.get(kind);
    if (p) out.push(...p.suggest(query, ctx).slice(0, MAX_PER_KIND));
  }
  return out;
}

/** The text a mention holds (a terminal's screen), by its kind's provider. */
export function mentionContent(ref: MentionRef): Promise<string> {
  const p = ref.kind === 'terminal' || ref.kind === 'machine' ? providers.get(ref.kind) : undefined;
  if (!p?.content) return Promise.reject(new Error('unreadable'));
  return p.content(ref);
}

/** Ranks named things by how their names match a query (lib/match.ts: a
 * word starting with it first), those of `first` before the others of the
 * same rank, then by name; an empty query keeps them all in order. */
export function rankByName<T>(items: readonly T[], query: string, name: (x: T) => string, first?: (x: T) => boolean): T[] {
  const scored: { x: T; score: number; mine: number; i: number }[] = [];
  items.forEach((x, i) => {
    const hit = match(query, name(x));
    if (hit) scored.push({ x, score: hit.score, mine: first?.(x) ? 1 : 0, i });
  });
  scored.sort((a, b) => b.score - a.score || b.mine - a.mine || a.i - b.i);
  return scored.map((s) => s.x);
}

/** The `@` word at the caret: where it begins (at its `@`) and ends, and
 * what is typed of it after the `@`. An `@` begins a word when the text
 * or white space is before it (an address's `@` is not one). */
export interface MentionAt {
  start: number;
  end: number;
  query: string;
}

export function mentionAt(text: string, caret: number): MentionAt | undefined {
  const at = /(^|\s)@([^\s@]*)$/.exec(text.slice(0, caret));
  if (!at) return undefined;
  const rest = /^[^\s@]*/.exec(text.slice(caret))?.[0].length ?? 0;
  return { start: at.index + at[1].length, end: caret + rest, query: at[2] };
}

// Slash-command and `@` mention parsing, ranking, compact command parsing, and attach error formatting.
import { t } from '@workspace/session-i18n';
import { mentionAt, type Mention } from '../../mentions/model';
import { AttachError, formatBytes } from '@workspace/conversation/attach';
import { MAX_IMAGE, type SlashCommand } from '@workspace/conversation/model';
import type { FileSuggestion } from '@workspace/conversation/source';

/** The list the field offers at the caret: the agent's commands after a
 * `/` that begins the text, or mentions (files, terminals, machines:
 * mentions/model.ts) after an `@` that begins a word. */
export interface MenuAt {
  type: 'slash' | 'mention';
  /** Where the word the list replaces begins and ends. */
  start: number;
  end: number;
  /** What is typed of it after its mark. */
  query: string;
}

export function menuAt(text: string, caret: number): MenuAt | undefined {
  const before = text.slice(0, caret);
  const rest = (re: RegExp) => re.exec(text.slice(caret))?.[0].length ?? 0;
  const slash = /^\/([^\s/]*)$/.exec(before);
  if (slash) return { type: 'slash', start: 0, end: caret + rest(/^\S*/), query: slash[1] };
  const at = mentionAt(text, caret);
  return at && { type: 'mention', ...at };
}

export interface MenuItem {
  key: string;
  label: string;
  detail?: string;
  hint?: string;
  insert: string;
  mention?: FileSuggestion;
  isDir?: boolean;
  attachAsChip?: boolean;
  /** A terminal or a machine (mentions/model.ts): what it inserts is the
   * chat's (mentions/insert.ts), read when it is chosen. */
  other?: Mention;
}

/** The most items the list shows. */
export const MAX_MENU = 50;

/** The names of the side question's command: `/btw`, and `/side` beside it. */
export const SIDE_COMMANDS = ['btw', 'side'] as const;

/** Parses `/btw` or `/btw <question>` (`/side` likewise): the question,
 * empty without one. */
export function parseSide(text: string): { question: string } | undefined {
  const m = /^\/(?:btw|side)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!m) return undefined;
  return { question: m[1]?.trim() ?? '' };
}

/** Parses `/compact` or `/compact <instructions>`. */
export function parseCompact(text: string): { instructions?: string } | undefined {
  const m = /^\/compact(?:\s+([\s\S]+))?$/.exec(text.trim());
  if (!m) return undefined;
  const instructions = m[1]?.trim();
  return { instructions: instructions || undefined };
}

export function attachErrorText(e: unknown, agent: string): string {
  if (e instanceof AttachError) {
    switch (e.code) {
      case 'notImage':
        return t('conversation.attach.notImage', { name: e.file });
      case 'tooLarge':
        return t('conversation.attach.tooLarge', { name: e.file, max: formatBytes(MAX_IMAGE) });
      default:
        return t('conversation.attach.unreadable', { name: e.file });
    }
  }
  return t('conversation.attach.unreadable', { name: agent });
}

/** Ranks slash commands by match quality:
 * 0 = exact name match, 1 = prefix match, 2 = segment prefix after `:`/`-`/`_`,
 * 3 = substring match. Preserves agent order when query is empty. */
export function matchSlashCommands(commands: readonly SlashCommand[], query: string): SlashCommand[] {
  const seen = new Set<string>();
  const normalized: SlashCommand[] = [];
  for (const c of commands) {
    const clean = c.name.replace(/^\/+/, '');
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(clean === c.name ? c : { ...c, name: clean });
  }
  const q = query.toLowerCase();
  if (!q) return normalized;

  const scored: Array<{ cmd: SlashCommand; tier: number; idx: number; order: number }> = [];
  for (let order = 0; order < normalized.length; order++) {
    const cmd = normalized[order];
    const lower = cmd.name.toLowerCase();
    const idx = lower.indexOf(q);
    if (idx < 0) continue;
    let tier = 3;
    if (lower === q) tier = 0;
    else if (idx === 0) tier = 1;
    else if (lower[idx - 1] === ':' || lower[idx - 1] === '-' || lower[idx - 1] === '_') tier = 2;
    scored.push({ cmd, tier, idx, order });
  }
  scored.sort((a, b) => a.tier - b.tier || a.idx - b.idx || a.cmd.name.length - b.cmd.name.length || a.order - b.order);
  return scored.map((s) => s.cmd);
}

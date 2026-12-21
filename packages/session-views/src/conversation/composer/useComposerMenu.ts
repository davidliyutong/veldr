import { useWindow } from '@workspace/ui/window';
// Composer slash-command and `@` mention autocomplete state and selection
// hook: the agent's commands after a `/`, and after an `@` the one mention
// source's (mentions/): the chat directory's files (its source's), then the
// page's terminals and machines, offered to a chat's composer only.
import { useEffect, useMemo, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { t } from '@workspace/session-i18n';
import { mentionInsert, placeMention } from '../../mentions/insert';
import { useMentionItems } from '../../mentions/useMentions';
import type { ChatInfo, SlashCommand } from '@workspace/conversation/model';
import type { ChatSource, FileSuggestion } from '@workspace/conversation/source';
import { captureImageRead, deliveryOf, parentDirOf, type ComposerDraft } from '@workspace/conversation/drafts';
import type { ChangeDraftText } from './useComposerDraft';
import { matchSlashCommands, MAX_MENU, menuAt, SIDE_COMMANDS, type MenuItem } from './mentions';

export function useComposerMenu({
  source,
  chat,
  canCompact,
  side,
  viewOnly,
  preview,
  text,
  caret,
  dismissed,
  setDismissed,
  draftRef,
  live,
  inputRef,
  nextSelection,
  mergeFileChips,
  change,
  base,
  fail,
}: {
  source: ChatSource;
  chat?: ChatInfo;
  canCompact: boolean;
  /** The side chat's commands (`/btw`, `/side`): offered (null), listed
   * with why they cannot be used now (the reason), or not the view's at
   * all (undefined). */
  side?: string | null;
  viewOnly: boolean;
  preview: boolean;
  text: string;
  caret: number;
  dismissed: string | undefined;
  setDismissed: Dispatch<SetStateAction<string | undefined>>;
  draftRef: RefObject<ComposerDraft>;
  live: RefObject<boolean>;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  nextSelection: RefObject<{ start: number; end: number } | undefined>;
  mergeFileChips: (list: FileSuggestion[]) => FileSuggestion[];
  change: ChangeDraftText;
  /** The chat's machine and directory: where its mentions are. */
  base?: { m: string; dir: string };
  /** Says why a mention could not be inserted. */
  fail?: (message: string) => void;
}) {
  const document = useWindow()?.document;

  const [active, setActive] = useState(0);

  const allCommands = useMemo((): SlashCommand[] => {
    let list = [...(chat?.commands ?? [])];
    if (side !== undefined) {
      // The view's own commands come first, in place of the agent's of
      // those names: unavailable, the row says why.
      const own = new Set<string>(SIDE_COMMANDS);
      const description = side ?? t('conversation.command.side');
      list = [
        ...SIDE_COMMANDS.map((name) => ({ name, description, argumentHint: t('conversation.command.sideHint') })),
        ...list.filter((c) => !own.has(c.name.replace(/^\/+/, '').toLowerCase())),
      ];
    }
    if (canCompact && !list.some((c) => c.name.replace(/^\/+/, '').toLowerCase() === 'compact')) {
      list.push({ name: 'compact', description: t('conversation.command.compact') });
    }
    return list;
  }, [chat?.commands, canCompact, side]);

  const knownCommands = useMemo(
    () => new Set(allCommands.map((c) => c.name.replace(/^\/+/, '').toLowerCase()).filter(Boolean)),
    [allCommands],
  );

  const validSlashToken = useMemo(() => {
    const m = /^(\/[^\s/]+)(?=\s|$)/.exec(text);
    if (!m) return undefined;
    return knownCommands.has(m[1].slice(1).toLowerCase()) ? m[1] : undefined;
  }, [text, knownCommands]);

  const at = viewOnly || preview ? undefined : menuAt(text, caret);
  const menuKey = at ? `${at.type}:${at.start}` : undefined;
  // Mentions are a chat's: its files when its source finds them, and the
  // page's terminals and machines (a composer without a chat whose source
  // finds no files, the terminal preview's, has none).
  const suggest = source.suggestFiles?.bind(source);
  const mentions = useMentionItems({
    query: at?.type === 'mention' && (chat || suggest) ? at.query : undefined,
    word: at?.start,
    enabled: menuKey !== dismissed,
    ctx: { m: base?.m, dir: base?.dir },
    files: suggest,
    filesKey: source,
  });

  const menuItems = useMemo((): MenuItem[] => {
    if (!at) return [];
    if (at.type === 'mention') {
      if (!mentions.ready) return [];
      const files = (mentions.files ?? [])
        .filter((f) => f && typeof f.path === 'string' && typeof f.label === 'string' && f.label !== '')
        .map((f): MenuItem => {
          const isDir = f.isDir === true || f.label.endsWith('/');
          const hasSpace = /\s/.test(f.label);
          const dirLabel = isDir ? (f.label.endsWith('/') ? f.label : `${f.label}/`) : f.label;
          return {
            key: f.path,
            label: dirLabel,
            detail: parentDirOf(dirLabel, f.path),
            insert: isDir ? `@${dirLabel}` : hasSpace ? '' : `@${f.label} `,
            mention: f,
            isDir,
            attachAsChip: !isDir && hasSpace,
          };
        });
      const others = mentions.others.map((x, i): MenuItem => ({
        key: `${x.ref.kind}:${i}:${x.label}`,
        label: x.label,
        detail: x.detail,
        insert: '',
        other: x,
      }));
      return [...files, ...others];
    }
    return matchSlashCommands(allCommands, at.query)
      .slice(0, MAX_MENU)
      .map((c) => ({ key: c.name, label: `/${c.name}`, detail: c.description, hint: c.argumentHint, insert: `/${c.name} ` }));
  }, [at?.type, at?.query, mentions.ready, mentions.files, mentions.others, allCommands]); // eslint-disable-line react-hooks/exhaustive-deps

  const menuOpen = !!at && menuKey !== dismissed && menuItems.length > 0;
  const shown = Math.min(active, Math.max(0, menuItems.length - 1));
  useEffect(() => setActive(0), [menuKey, at?.query]);

  const choose = (item: MenuItem) => {
    if (!at) return;
    if (item.other) {
      chooseOther(item.other, at);
      return;
    }
    const tail = item.isDir ? text.slice(at.end) : text.slice(at.end).replace(/^ /, '');
    const caretPos = at.start + item.insert.length;
    nextSelection.current = { start: caretPos, end: caretPos };
    const patch =
      item.mention && !item.isDir
        ? item.attachAsChip
          ? { attachedFiles: mergeFileChips([item.mention]) }
          : {
              mentions: draftRef.current.mentions.some((m) => m.path === item.mention!.path)
                ? draftRef.current.mentions
                : [...draftRef.current.mentions, item.mention],
            }
        : undefined;
    change(text.slice(0, at.start) + item.insert + tail, caretPos, patch);
    if (item.isDir) setDismissed(undefined);
    inputRef.current?.focus();
  };

  /** A terminal or a machine: what it inserts is read first (a terminal's
   * screen), then put in place of its word if the word is still there,
   * else at the caret. */
  const chooseOther = (x: NonNullable<MenuItem['other']>, where: { start: number; end: number }) => {
    const range = { start: where.start, end: where.end };
    const word = text.slice(range.start, range.end);
    const active = captureImageRead(source);
    const origin = deliveryOf(draftRef.current);
    const stillEditable = () => {
      const status = deliveryOf(draftRef.current).snapshot()?.status;
      return live.current && active() && origin.snapshot() === undefined && status !== 'pending' && status !== 'accepted';
    };
    setDismissed(menuKey);
    void mentionInsert(x, 'chat', { m: base?.m, dir: base?.dir }).then(
      (ins) => {
        if (!stillEditable()) return;
        const now = draftRef.current.text;
        const el = inputRef.current;
        const here = el && document.activeElement === el ? el.selectionStart : now.length;
        const placed = placeMention(now, now.slice(range.start, range.end) === word ? range : { start: here, end: here }, ins);
        nextSelection.current = { start: placed.caret, end: placed.caret };
        change(placed.text, placed.caret);
        inputRef.current?.focus();
      },
      () => {
        if (stillEditable()) fail?.(t('mentions.unreadable', { name: x.label }));
      },
    );
  };

  return {
    validSlashToken,
    at,
    menuKey,
    menuItems,
    menuOpen,
    shown,
    setActive,
    choose,
  };
}

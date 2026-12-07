// Composer slash-command and `@` file-mention autocomplete state and selection hook.
import { useEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { t } from '../../i18n';
import type { SlashCommand } from '../../plugins/chat/protocol';
import type { ChatInfo } from '../model';
import type { ChatSource, FileSuggestion } from '../source';
import { parentDirOf, type ComposerDraft } from './drafts';
import { matchSlashCommands, MAX_MENU, menuAt, SIDE_COMMANDS, SUGGEST_MS, type MenuItem } from './mentions';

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
  inputRef,
  nextSelection,
  updateDraft,
  setMentions,
  addFileChips,
  change,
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
  inputRef: RefObject<HTMLTextAreaElement | null>;
  nextSelection: RefObject<{ start: number; end: number } | undefined>;
  updateDraft: (patch: Partial<ComposerDraft>) => ComposerDraft;
  setMentions: Dispatch<SetStateAction<FileSuggestion[]>>;
  addFileChips: (list: FileSuggestion[]) => void;
  change: (v: string, pos?: number) => void;
}) {
  const [active, setActive] = useState(0);
  const [files, setFiles] = useState<{ query: string; items: FileSuggestion[] } | undefined>(undefined);
  const menuListRef = useRef<HTMLDivElement>(null);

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
  const suggest = source.suggestFiles?.bind(source);
  const query = at?.type === 'mention' && suggest ? at.query : undefined;

  useEffect(() => {
    if (query === undefined || menuKey === dismissed) return;
    let current = true;
    const ac = new AbortController();
    const id = setTimeout(() => {
      suggest!(query, ac.signal).then(
        (items) => current && setFiles({ query, items: Array.isArray(items) ? items.slice(0, MAX_MENU) : [] }),
        () => current && !ac.signal.aborted && setFiles({ query, items: [] }),
      );
    }, SUGGEST_MS);
    return () => {
      current = false;
      ac.abort();
      clearTimeout(id);
    };
    // suggest is the source's: a new one comes with a new source.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, menuKey, dismissed, source]);

  const menuItems = useMemo((): MenuItem[] => {
    if (!at) return [];
    if (at.type === 'mention') {
      if (!files || files.query !== at.query) return [];
      return files.items
        .filter((f) => f && typeof f.path === 'string' && typeof f.label === 'string' && f.label !== '')
        .map((f) => {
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
    }
    return matchSlashCommands(allCommands, at.query)
      .slice(0, MAX_MENU)
      .map((c) => ({ key: c.name, label: `/${c.name}`, detail: c.description, hint: c.argumentHint, insert: `/${c.name} ` }));
  }, [at?.type, at?.query, files, allCommands]); // eslint-disable-line react-hooks/exhaustive-deps

  const menuOpen = !!at && menuKey !== dismissed && menuItems.length > 0;
  const shown = Math.min(active, Math.max(0, menuItems.length - 1));
  useEffect(() => setActive(0), [menuKey, at?.query]);

  useEffect(() => {
    if (!menuOpen) return;
    const row = menuListRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    row?.scrollIntoView?.({ block: 'nearest' });
  }, [menuOpen, shown]);

  const choose = (item: MenuItem) => {
    if (!at) return;
    const tail = item.isDir ? text.slice(at.end) : text.slice(at.end).replace(/^ /, '');
    const caretPos = at.start + item.insert.length;
    nextSelection.current = { start: caretPos, end: caretPos };
    if (item.mention) {
      if (item.attachAsChip) {
        addFileChips([item.mention]);
      } else if (!item.isDir) {
        const nextMentions = [...draftRef.current.mentions, item.mention];
        updateDraft({ mentions: nextMentions });
        setMentions(nextMentions);
      }
    }
    change(text.slice(0, at.start) + item.insert + tail, caretPos);
    if (item.isDir) setDismissed(undefined);
    inputRef.current?.focus();
  };

  return {
    validSlashToken,
    at,
    menuKey,
    menuItems,
    menuOpen,
    shown,
    setActive,
    menuListRef,
    choose,
  };
}

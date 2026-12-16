// The list of `/` commands and `@` mentions at the composer's caret: the
// one caret list of the fields that complete a word (mentions/CaretList.tsx)
// above the composer's box. The field keeps the keyboard throughout
// (useComposerMenu and Composer.tsx's keys: ↑ ↓ move, Enter and Tab take,
// Escape closes through the overlay stack), naming the row the keys are on
// (aria-activedescendant, optionId); a press on a row takes it and leaves
// the keyboard in the field.
import { useMemo, type RefObject } from 'react';
import { SquareSlash } from 'lucide-react';
import { FileIcon } from '../../fileIcons';
import { t } from '@workspace/session-i18n';
import { CaretList, mentionIcon, type CaretItem } from '../../mentions/CaretList';
import { baseNameOf } from '@workspace/conversation/drafts';
import type { MenuAt, MenuItem } from './mentions';

export function CommandPopup({
  anchor,
  listId,
  at,
  items,
  shown,
  onHover,
  onChoose,
  onClose,
}: {
  /** The composer's box, which the list lies above (as wide as it). */
  anchor: RefObject<HTMLElement | null>;
  /** Names the list (`${listId}-list`) and its rows (optionId). */
  listId: string;
  at: MenuAt;
  items: readonly MenuItem[];
  /** The keys' row. */
  shown: number;
  onHover: (index: number) => void;
  onChoose: (item: MenuItem) => void;
  /** Escape, or a press outside it and the box. */
  onClose: () => void;
}) {
  const rows = useMemo(
    (): CaretItem[] =>
      items.map((m) => ({
        key: m.key,
        label: m.label,
        // What a command does, its argument at the row's end; a file's
        // folder; a terminal's workspace and machine; a machine's address.
        description: m.detail,
        hint: m.hint,
        icon:
          at.type === 'slash' ? (
            <SquareSlash />
          ) : m.other ? (
            mentionIcon(m.other)
          ) : (
            <FileIcon name={baseNameOf(m.label)} kind={m.isDir ? 'dir' : 'file'} />
          ),
      })),
    [items, at.type],
  );
  return (
    <CaretList
      anchor={anchor}
      listId={listId}
      items={rows}
      query={at.query}
      shown={shown}
      label={at.type === 'slash' ? t('conversation.command.list') : t('mentions.list')}
      className="conv-menu"
      data-type={at.type}
      onHover={onHover}
      onChoose={(i) => items[i] && onChoose(items[i])}
      onClose={onClose}
    />
  );
}

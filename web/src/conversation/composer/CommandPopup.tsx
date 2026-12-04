// Floating `/` slash-command and `@` file-mention autocomplete listbox above the composer.
import type { ReactNode, RefObject } from 'react';
import { SquareSlash } from 'lucide-react';
import { FileIcon } from '../../fileIcons';
import { t } from '../../i18n';
import { baseNameOf } from './drafts';
import type { MenuAt, MenuItem } from './mentions';

/** Highlights the first case-insensitive occurrence of `query` inside `label`. */
function highlightMatch(label: string, query: string): ReactNode {
  if (!query) return label;
  const idx = label.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0) return label;
  return (
    <>
      {label.slice(0, idx)}
      <mark className="conv-menu-match">{label.slice(idx, idx + query.length)}</mark>
      {label.slice(idx + query.length)}
    </>
  );
}

export function CommandPopup({
  listRef,
  listId,
  at,
  items,
  shown,
  onHover,
  onChoose,
}: {
  listRef: RefObject<HTMLDivElement | null>;
  listId: string;
  at: MenuAt;
  items: readonly MenuItem[];
  shown: number;
  onHover: (index: number) => void;
  onChoose: (item: MenuItem) => void;
}) {
  return (
    <div
      ref={listRef}
      id={listId}
      className="conv-menu"
      role="listbox"
      data-type={at.type}
      aria-label={at.type === 'slash' ? t('conversation.command.list') : t('conversation.mention.list')}
    >
      {items.map((m, i) => (
        <div
          key={m.key}
          id={`${listId}-${i}`}
          role="option"
          aria-selected={i === shown}
          className="conv-menu-item"
          data-dir={m.isDir || undefined}
          onMouseDown={(e) => e.preventDefault()}
          onMouseEnter={() => onHover(i)}
          onClick={() => onChoose(m)}
        >
          {at.type === 'slash' ? <SquareSlash aria-hidden /> : <FileIcon name={baseNameOf(m.label)} kind={m.isDir ? 'dir' : 'file'} />}
          <span className="conv-menu-label">{highlightMatch(m.label, at.query)}</span>
          {m.hint && <span className="conv-menu-hint">{m.hint}</span>}
          {m.detail && <span className="conv-menu-detail">{m.detail}</span>}
        </div>
      ))}
    </div>
  );
}

// The list of what completes the word at a multi-line field's caret: a
// chat composer's `/` commands and `@` mentions, a commit message's `@`
// mentions. The kit's list of options (OptionList) in the kit's Popover
// beside the field, as a field's suggestions are (ui/Combobox.tsx). The
// field keeps the keyboard throughout (its own keys: ↑ ↓ move, Enter and
// Tab take, Escape closes through the overlay stack), naming the row the
// keys are on (aria-activedescendant, optionId); a press on a row takes it
// and leaves the keyboard in the field.
import { useMemo, useRef, type ReactNode, type RefObject } from 'react';
import { Server, SquareTerminal } from 'lucide-react';
import { FileIcon } from '../fileIcons';
import { match } from '@workspace/ui/match';
import { OptionList, optionMetrics } from '@workspace/ui/OptionList';
import type { DropdownRow } from '@workspace/ui/options';
import { Popover } from '@workspace/ui/Popover';
import { rowPx } from '@workspace/ui/rowSize';
import type { Mention } from './model';

/** The most rows shown before the list scrolls. */
const ROWS = 10;

/** A row of the list. */
export interface CaretItem {
  key: string;
  label: string;
  /** Muted after the label (a command's description, a file's folder). */
  description?: string;
  /** At the row's end (a command's argument). */
  hint?: string;
  icon?: ReactNode;
}

type Data = { [key: `data-${string}`]: string | undefined };

export function CaretList({
  anchor,
  listId,
  items,
  query,
  shown,
  label,
  placement = 'top start',
  className,
  onHover,
  onChoose,
  onClose,
  ...data
}: {
  /** What the list lies beside (as wide as it): the composer's box, the field. */
  anchor: RefObject<HTMLElement | null>;
  /** Names the list (`${listId}-list`) and its rows (optionId). */
  listId: string;
  items: readonly CaretItem[];
  /** What is typed of the word, whose characters are marked. */
  query: string;
  /** The keys' row. */
  shown: number;
  /** The list's accessible name. */
  label: string;
  placement?: 'top start' | 'bottom start';
  className?: string;
  onHover(index: number): void;
  onChoose(index: number): void;
  /** Escape, or a press outside it and the anchor. */
  onClose(): void;
} & Data) {
  const rows = useMemo(
    (): DropdownRow[] =>
      items.map((m) => ({
        kind: 'item',
        item: { value: m.key, label: m.label, description: m.description, hint: m.hint, icon: m.icon },
        ranges: query ? match(query, m.label)?.ranges : undefined,
      })),
    [items, query],
  );
  const base = rowPx();
  const metrics = useMemo(() => optionMetrics(rows, base), [rows, base]);
  // The keys' row is kept in view as it moves.
  const reveal = useRef(true);
  const last = useRef(shown);
  if (last.current !== shown) {
    last.current = shown;
    reveal.current = true;
  }
  const width = anchor.current?.getBoundingClientRect().width || undefined;
  return (
    <Popover
      open
      anchor={anchor}
      placement={placement}
      role="none"
      focus="none"
      keepOnScroll
      className={['picker', className].filter(Boolean).join(' ')}
      onClose={onClose}
      {...data}
    >
      <div className="picker-body" style={{ width }}>
        <OptionList
          id={listId}
          rows={rows}
          metrics={metrics}
          height={Math.min(metrics.total, base * ROWS)}
          active={shown}
          reveal={reveal}
          selectsActive
          onActive={onHover}
          onPress={(i) => onChoose(i)}
          label={label}
          emptyText=""
        />
      </div>
    </Popover>
  );
}

/** A mention's icon: a file's or folder's by its name, a machine's, a
 * terminal's. */
export function mentionIcon(m: Mention): ReactNode {
  switch (m.ref.kind) {
    case 'machine':
      return <Server />;
    case 'terminal':
      return <SquareTerminal />;
    default: {
      const name = m.label.replace(/\/+$/, '').split('/').pop() ?? m.label;
      return <FileIcon name={name} kind={m.ref.kind === 'dir' ? 'dir' : 'file'} />;
    }
  }
}

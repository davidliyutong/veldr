// A row of a list: an icon, a title with its meta line, and actions at the
// end. A row that opens what it stands for (onOpen) is one button for its
// icon, title and meta, its actions beside it (a button holds no buttons).
// Actions are shown always, or with hoverActions only under the pointer and
// on keyboard focus, and always on touch screens (a phone has no hover).
//
// Rows that can be selected together are opt-in (ui/useSelection.ts): a
// list is multiselectable, a row is picked and tells its clicks to onPick;
// without these props a row and a list are what they always were. The
// kit's collections (ui/Collection.tsx) draw their rows' content with
// RowContent, as a ListRow draws its own.
import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode, Ref } from 'react';
import { IconButtonSize } from './IconButton';
import { Tooltip } from './Tooltip';

type Data = Record<`data-${string}`, string | undefined>;
/** A row's or a list's own element: its handlers (a context menu, keys, a
 * drag) and data attributes. */
type Rest = Omit<HTMLAttributes<HTMLDivElement>, 'className' | 'role' | 'title' | 'children'> & Data;

/** What a row says: an icon, a title with a badge, and a meta line. */
export function RowContent({
  icon,
  title,
  meta,
  badge,
  onTitleDoubleClick,
}: {
  icon?: ReactNode;
  title: ReactNode;
  meta?: ReactNode;
  badge?: ReactNode;
  /** A double click on the title's text (renaming it in place). */
  onTitleDoubleClick?: (ev: React.MouseEvent) => void;
}) {
  return (
    <>
      {icon && <span className="ui-row-icon">{icon}</span>}
      <span className="ui-row-body">
        <span className="ui-row-title">
          <span className="ellipsis" onDoubleClick={onTitleDoubleClick}>
            {title}
          </span>
          {badge}
        </span>
        {meta && <span className="ui-row-meta ellipsis">{meta}</span>}
      </span>
    </>
  );
}

export function ListRow({
  icon,
  title,
  meta,
  badge,
  actions,
  hoverActions,
  onOpen,
  openProps,
  editor,
  selected,
  picked,
  onPick,
  onTitleDoubleClick,
  className,
  ...data
}: {
  icon?: ReactNode;
  title: ReactNode;
  meta?: ReactNode;
  badge?: ReactNode;
  actions?: ReactNode;
  /** Actions only under the pointer, on keyboard focus and on touch
   * screens: for lists of many rows, each with the same few actions. */
  hoverActions?: boolean;
  /** Pressing the row opens what it stands for. */
  onOpen?: (ev: React.MouseEvent) => void;
  /** The open button's other props (its tooltip as `title`, keys, data
   * attributes). */
  openProps?: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onClick' | 'className' | 'type'> & Data;
  /** Drawn in place of the icon, title and meta (a field renaming the row). */
  editor?: ReactNode;
  /** The row shown or picked now. */
  selected?: boolean;
  /** A row of a list whose rows are selected together: whether it is one
   * of them (undefined: the list has no such selection). */
  picked?: boolean;
  /** A click on the row, before it opens anything: true when the click
   * only selected (with ⌘/Ctrl or Shift), and the row is not opened. */
  onPick?: (ev: React.MouseEvent) => boolean;
  /** A double click on the title's text (renaming it in place). */
  onTitleDoubleClick?: (ev: React.MouseEvent) => void;
  className?: string;
} & Rest) {
  const body = <RowContent icon={icon} title={title} meta={meta} badge={badge} onTitleDoubleClick={onTitleDoubleClick} />;
  const cls = ['ui-row', onOpen && 'openable', hoverActions && 'hover-actions', selected && 'selected', picked && 'picked', className]
    .filter(Boolean)
    .join(' ');
  const selectable = picked !== undefined;
  const open = onOpen && ((ev: React.MouseEvent) => (onPick?.(ev) ? undefined : onOpen(ev)));
  const { title: openTitle, ...openRest } = openProps ?? {};
  return (
    <div
      className={cls}
      role={selectable ? 'option' : 'listitem'}
      aria-selected={selectable ? picked : undefined}
      aria-current={selected || undefined}
      onClick={
        onPick
          ? (ev) => {
              if (ev.target !== ev.currentTarget && (ev.target as Element).closest?.('button, a, input, select, textarea, [role="button"]'))
                return;
              void onPick(ev);
            }
          : undefined
      }
      {...data}
    >
      {editor ??
        (open ? (
          <Tooltip content={openTitle}>
            <button type="button" className="ui-row-main" onClick={open} {...openRest}>
              {body}
            </button>
          </Tooltip>
        ) : (
          body
        ))}
      {actions && (
        <IconButtonSize.Provider value="sm">
          <span className="ui-row-actions">{actions}</span>
        </IconButtonSize.Provider>
      )}
    </div>
  );
}

/** The props of a list of ListRows (the kit's List given children). */
export type ListContainerProps = {
  children: ReactNode;
  label?: string;
  flush?: boolean;
  /** Its rows are selected together (each row then says whether it is
   * picked): a listbox instead of a list. */
  multiselectable?: boolean;
  ref?: Ref<HTMLDivElement>;
  className?: string;
  /** Not a collection (the kit's List given items). */
  items?: undefined;
} & Rest;

/** A list of ListRows; flush: rows without frames, as a panel's lists. */
export function List({ children, label, flush, multiselectable, ref, className, ...data }: ListContainerProps) {
  return (
    <div
      ref={ref}
      className={['ui-list', flush && 'flush', className].filter(Boolean).join(' ')}
      role={multiselectable ? 'listbox' : 'list'}
      aria-multiselectable={multiselectable || undefined}
      aria-label={label}
      {...data}
    >
      {children}
    </div>
  );
}

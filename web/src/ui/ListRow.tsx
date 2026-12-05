// A row of a list: an icon, a title with its meta line, and actions at the
// end. A row that opens what it stands for (onOpen) is one button for its
// icon, title and meta, its actions beside it (a button holds no buttons).
// Actions are shown always, or with hoverActions only under the pointer and
// on keyboard focus, and always on touch screens (a phone has no hover).
import type { ButtonHTMLAttributes, ReactNode } from 'react';

type Data = Record<`data-${string}`, string | undefined>;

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
  onOpen?: () => void;
  /** The open button's other props (its tooltip, keys, data attributes). */
  openProps?: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onClick' | 'className' | 'type'> & Data;
  /** Drawn in place of the icon, title and meta (a field renaming the row). */
  editor?: ReactNode;
  /** The row shown or picked now. */
  selected?: boolean;
  className?: string;
} & Data) {
  const body = (
    <>
      {icon && <span className="ui-row-icon">{icon}</span>}
      <span className="ui-row-body">
        <span className="ui-row-title">
          <span className="ellipsis">{title}</span>
          {badge}
        </span>
        {meta && <span className="ui-row-meta ellipsis">{meta}</span>}
      </span>
    </>
  );
  const cls = ['ui-row', onOpen && 'openable', hoverActions && 'hover-actions', selected && 'selected', className]
    .filter(Boolean)
    .join(' ');
  return (
    <div className={cls} role="listitem" aria-current={selected || undefined} {...data}>
      {editor ??
        (onOpen ? (
          <button type="button" className="ui-row-main" onClick={onOpen} {...openProps}>
            {body}
          </button>
        ) : (
          body
        ))}
      {actions && <span className="ui-row-actions">{actions}</span>}
    </div>
  );
}

/** A list of ListRows; flush: rows without frames, as a panel's lists. */
export function List({
  children,
  label,
  flush,
  className,
  ...data
}: { children: ReactNode; label?: string; flush?: boolean; className?: string } & Data) {
  return (
    <div className={['ui-list', flush && 'flush', className].filter(Boolean).join(' ')} role="list" aria-label={label} {...data}>
      {children}
    </div>
  );
}

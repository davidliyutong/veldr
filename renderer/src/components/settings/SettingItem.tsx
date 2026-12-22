// One row of a settings page, as every setting is drawn (SettingRow) and as
// a page draws what is not a setting (a plugin's list, a key, a status):
// its name and what it does on the left, its control on the right, and
// what needs the row's width (swatches, a font's preview, a list, a table)
// on a line of its own below (docs/features/13-settings-and-appearance.md).
// A control too wide beside the text, and every control on a narrow page,
// goes under the text instead (settings.css).
import type { HTMLAttributes, ReactNode, Ref } from 'react';

type Data = { [key: `data-${string}`]: string | number | boolean | undefined };

/** The row's own element's attributes (a menu's handlers, useContextMenuTrigger). */
type RowAttributes = Omit<HTMLAttributes<HTMLDivElement>, 'title' | 'children' | 'className'>;

export interface SettingItemProps extends Data, RowAttributes {
  /** Its name. */
  title: ReactNode;
  /** After the name: badges, the changed dot, a status. */
  badges?: ReactNode;
  /** What it does. */
  description?: ReactNode;
  /** The control at the row's end (a switch, a dropdown, a button). */
  control?: ReactNode;
  /** What needs the row's width, on its own line under the text. */
  wide?: ReactNode;
  /** Notes after it (what it needs, when a change applies, errors). */
  children?: ReactNode;
  /** The title's id (a control's aria-labelledby). */
  titleId?: string;
  descriptionId?: string;
  className?: string;
  ref?: Ref<HTMLDivElement>;
}

export function SettingItem({
  title,
  badges,
  description,
  control,
  wide,
  children,
  titleId,
  descriptionId,
  className,
  ref,
  ...rest
}: SettingItemProps) {
  return (
    <div {...rest} ref={ref} className={['setting', className].filter(Boolean).join(' ')}>
      <div className="setting-main ui-flow">
        <div className="setting-text">
          <div className="setting-head">
            <span className="setting-title" id={titleId}>
              {title}
            </span>
            {badges}
          </div>
          {description !== undefined && description !== null && description !== '' && (
            <div className="setting-desc" id={descriptionId}>
              {description}
            </div>
          )}
        </div>
        {control !== undefined && control !== null && control !== false && <div className="setting-end">{control}</div>}
      </div>
      {wide !== undefined && wide !== null && wide !== false && <div className="setting-wide">{wide}</div>}
      {children}
    </div>
  );
}

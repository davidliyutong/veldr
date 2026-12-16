// A button that is an icon: the kit's one way to draw one
// (docs/features/52-ui-components.md). Its label is its accessible name and
// its tooltip, with the key of its command and, when it cannot act, why.
//
// Exactly two sizes, set by where it is, never by the caller: 'md' (a
// control high, the icon's full size) in heads and toolbars, the default,
// and 'sm' (a small control, a small icon) inline in rows, which the kit's
// rows give their content through IconButtonSize. A plugin cannot pass a
// size, so a toolbar's buttons are alike wherever they come from. (The
// activity rail's buttons are larger and are not icon buttons.)
//
// It is a plain <button type="button">, not React Aria's useButton: that
// one rides on usePress, whose handlers stop the propagation of every press
// and click on the button, and a row's or a page's own handlers rely on
// seeing them (a click on a row's action still ends a marquee, closes a
// menu, moves the selection's anchor). The browser's button already turns
// Enter and Space into a click, and the kit's focus ring is `:focus-visible`
// for every control, so useFocusRing would add nothing either.
import { createContext, isValidElement, useContext, type Context, type MouseEvent, type ReactElement, type Ref } from 'react';
import type { LucideIcon } from 'lucide-react';
import { disabledTriggerProps, type DisabledReason } from './disabled';
import { Tooltip } from './Tooltip';

/** The size of the icon buttons in a place: the kit's containers set it
 * ('sm' in rows); kit-internal, not exported from the kit's index. */
export const IconButtonSize: Context<'md' | 'sm'> = createContext<'md' | 'sm'>('md');

type Data = { [key: `data-${string}`]: string | number | boolean | undefined };

export interface IconButtonProps extends Data {
  /** Drawn at the size of where the button is: a lucide icon, or an
   * element (an icon of a file type, a spinner). */
  icon: LucideIcon | ReactElement;
  /** Its accessible name and its tooltip's text. */
  label: string;
  /** Its tooltip's text when it says more than its name (what the button
   * does at length); label stays its accessible name. */
  tooltip?: string;
  /** A click, or Enter or Space on it. */
  onPress?(e: MouseEvent<HTMLButtonElement>): void;
  /** The command whose key the tooltip shows (configureTooltips). */
  command?: string;
  /** A key as shown ("⌘K"), in place of a command's. */
  shortcut?: string;
  /** It cannot act now: aria-disabled, and the reason in its tooltip. */
  disabledReason?: DisabledReason;
  /** A toggle: aria-pressed, drawn on while true. */
  pressed?: boolean;
  /** A destructive action: red under the pointer. */
  danger?: boolean;
  /** What it opens, whether it is open, and the id of what it opens
   * (usePopoverTrigger's buttonProps give all three). */
  hasPopup?: 'menu' | 'dialog' | 'listbox';
  expanded?: boolean;
  controls?: string;
  /** Its work runs (aria-busy): an icon of its own may turn meanwhile. */
  busy?: boolean;
  tabIndex?: number;
  id?: string;
  ref?: Ref<HTMLButtonElement>;
}

export function IconButton({
  icon,
  label,
  tooltip,
  onPress,
  command,
  shortcut,
  disabledReason,
  pressed,
  danger,
  hasPopup,
  expanded,
  controls,
  busy,
  tabIndex,
  id,
  ref,
  ...data
}: IconButtonProps): ReactElement {
  const size = useContext(IconButtonSize);
  const Icon = icon as LucideIcon;
  return (
    <Tooltip content={tooltip || label} command={command} shortcut={shortcut} disabledReason={disabledReason}>
      <button
        {...data}
        ref={ref}
        id={id}
        type="button"
        className="ui-icon-button"
        data-size={size}
        data-danger={danger || undefined}
        aria-label={label}
        aria-pressed={pressed}
        aria-haspopup={hasPopup}
        aria-expanded={expanded}
        aria-controls={controls}
        aria-busy={busy || undefined}
        tabIndex={tabIndex}
        onClick={onPress}
        {...disabledTriggerProps(disabledReason)}
      >
        {isValidElement(icon) ? icon : <Icon aria-hidden />}
      </button>
    </Tooltip>
  );
}

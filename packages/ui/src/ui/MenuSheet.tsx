import { commandWindow } from '../window';
// A menu on a touch screen (docs/features/52-ui-components.md): the
// actions of a row or a page in a sheet from the foot of the screen, over a
// backdrop, where a pointer opens the kit's menu (Menu.tsx) at the row or
// under a button. A finger has no hover and no active item, so the second
// line a pointer's menu shows on its active item is always shown here: why
// an item cannot act, else more about it or what came of it.
//
// An item runs at a tap, and the sheet closes once it is done, unless the
// item keeps it open (it says on its line why it failed, or asks over it),
// or the sheet is gone by then.
// A press beside the sheet, Escape and Close (Close Pane, Close Tab) close
// it through onClose: the caller closes it (the Mobile PWA goes back in its
// history, whose entry the sheet is). Its items are the rows of a flush
// list (listClassName gives them a page's look), each a menu item; the
// arrows, Home and End move between them.
//
// It is a dialog of the overlay stack, drawn where it is put rather than in
// a portal: the Mobile PWA's shell follows the visual viewport, so the
// sheet sits right above an open keyboard. The keyboard is left where it
// is, as it was when the sheet opened: on a phone, moving it into the sheet
// would close the keyboard of the field that has it, and giving it back
// would open that keyboard again.
import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { disabledReasonText, disabledTriggerProps, type DisabledReason } from './disabled';
import { RowContent } from './ListRow';
import { useOverlay } from './overlay';

/** One action of a menu sheet. */
export interface SheetItem {
  /** Names it on the page (its row's data-action). */
  readonly id: string;
  readonly icon?: ReactNode;
  readonly label: string;
  /** Its second line: more about what it does, or what came of it. */
  readonly detail?: string;
  /** It cannot act now: why, on its second line in place of detail. */
  readonly disabledReason?: DisabledReason;
  /** It destroys something: red. */
  readonly danger?: boolean;
  /** Runs it; the sheet closes once it is done, unless it gives false. */
  readonly run: () => void | boolean | Promise<void | boolean>;
}

export interface MenuSheetProps {
  /** Said at its top, and its accessible name. */
  readonly title: string;
  readonly items: readonly SheetItem[];
  /** Asked to close: an item done, a press beside it, Escape, Close. */
  readonly onClose: () => void;
  /** Under its items (a setting of the page, a dialog an item opened). */
  readonly children?: ReactNode;
  /** The sheet's own class (where the page keeps it clear of the screen's
   * edges). */
  readonly className?: string;
  /** Its list's class: the look of the page's rows. */
  readonly listClassName?: string;
}

/** The menu items of the menu around an element, in order. */
const menuItems = (menu: Element): HTMLElement[] => Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]'));

/** The arrows, Home and End between the items, round at either end. */
function moveFocus(e: KeyboardEvent<HTMLDivElement>) {
  const items = menuItems(e.currentTarget);
  if (!items.length) return;
  const at = items.indexOf(commandWindow()?.document.activeElement as HTMLElement);
  let to: number;
  switch (e.key) {
    case 'ArrowDown':
      to = at + 1;
      break;
    case 'ArrowUp':
      to = at < 0 ? items.length - 1 : at - 1;
      break;
    case 'Home':
      to = 0;
      break;
    case 'End':
      to = items.length - 1;
      break;
    default:
      return;
  }
  e.preventDefault();
  items[(to + items.length) % items.length]!.focus();
}

export function MenuSheet({ title, items, onClose, children, className, listClassName }: MenuSheetProps) {
  const overlay = useOverlay<HTMLDivElement>({
    layer: 'dialog',
    onClose: () => onClose(),
    closeOnOutside: false,
    returnFocus: false,
  });
  const titleId = useId();
  // An item done after the sheet left (back pressed while it copied) asks
  // nothing more: the caller would close what lies under it.
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  const done = () => shown.current && onClose();
  return (
    <div ref={overlay.ref} className="ui-sheet-backdrop" {...overlay.props} onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className={['ui-sheet', className].filter(Boolean).join(' ')}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-overlay-box=""
      >
        <div id={titleId} className="ui-sheet-title ellipsis">
          {title}
        </div>
        <div
          className={['ui-list flush ui-sheet-menu', listClassName].filter(Boolean).join(' ')}
          role="menu"
          aria-labelledby={titleId}
          onKeyDown={moveFocus}
        >
          {items.map((item) => (
            <SheetRow key={item.id} item={item} onDone={done} />
          ))}
        </div>
        {children}
      </div>
    </div>
  );
}

function SheetRow({ item, onDone }: { readonly item: SheetItem; readonly onDone: () => void }) {
  const reason = item.disabledReason === undefined ? undefined : disabledReasonText(item.disabledReason);
  return (
    <div className="ui-row openable" role="none" data-action={item.id} data-disabled={reason !== undefined || undefined}>
      <button
        type="button"
        role="menuitem"
        className="ui-row-main ui-sheet-item"
        data-danger={item.danger || undefined}
        onClick={() =>
          void Promise.resolve(item.run()).then((stay) => {
            if (stay !== false) onDone();
          })
        }
        {...disabledTriggerProps(item.disabledReason)}
      >
        <RowContent icon={item.icon} title={item.label} meta={reason ?? item.detail} />
      </button>
    </div>
  );
}

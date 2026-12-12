// What can be done to a row (a device, a session, a user) or a page, once:
// the wide layout shows the commands in the kit's menu (a right click, a
// row's "⋯", a button's menu) and the narrow one in the kit's sheet (a long
// press, the "⋯", a tap on the row), so both offer the same commands with
// the same words, reasons and guards (docs/features/52-ui-components.md#the-cloud-portal).
import { createContext, useCallback, useContext, useState, type ReactElement, type ReactNode } from 'react';
import { Check } from 'lucide-react';
import { ContextMenu } from '../../../../web/src/ui/Menu.tsx';
import { MenuSheet, type SheetItem } from '../../../../web/src/ui/MenuSheet.tsx';
import { openMenu, openMenuAt, type MenuEntry } from '../../../../web/src/contextMenu.ts';
import type { DisabledReason } from '../../../../web/src/ui/disabled.ts';
import type { MenuRequest } from '../../../../web/src/ui/useContextMenuTrigger.ts';
import { useLayout } from './layout.tsx';

export interface Command {
  /** Names it on the page (a sheet row's data-action). */
  id: string;
  label: string;
  icon?: ReactElement;
  /** It destroys or ends something: red. */
  danger?: boolean;
  /** It cannot act now, and why (a menu's second line, a sheet's line). */
  disabledReason?: DisabledReason;
  /** More about it, on a sheet's second line. */
  detail?: string;
  /** One of a choice, the one chosen (a check in place of its icon). */
  checked?: boolean;
  run(): unknown;
}

export type CommandEntry = Command | 'sep';

const iconOf = (c: Command) => (c.checked ? <Check aria-hidden /> : c.icon);

/** The commands as the kit's menu items. */
export function menuEntries(commands: readonly CommandEntry[]): MenuEntry[] {
  return commands.map((c) =>
    c === 'sep'
      ? 'sep'
      : {
          label: c.label,
          icon: iconOf(c),
          danger: c.danger,
          disabled: c.disabledReason !== undefined,
          disabledReason: c.disabledReason,
          run: () => void c.run(),
        },
  );
}

/** The commands as the kit's sheet items. */
export function sheetItems(commands: readonly CommandEntry[]): SheetItem[] {
  return commands
    .filter((c): c is Command => c !== 'sep')
    .map((c) => ({
      id: c.id,
      label: c.label,
      icon: iconOf(c),
      danger: c.danger,
      detail: c.detail,
      disabledReason: c.disabledReason,
      run: () => {
        void c.run();
      },
    }));
}

/** Where commands were asked for: a button (they open under it) or a
 * gesture (a right click, a long press, the menu key: at its point). */
export type ActionsAt = Element | MenuRequest;

/** Shows commands: in the wide layout as the kit's menu at `at`, in the
 * narrow one as a sheet titled `title`. */
export type OpenActions = (title: string, commands: readonly CommandEntry[], at: ActionsAt) => void;

const ActionsContext = createContext<OpenActions>(() => {});

/** The window's menu and sheet: mount once, above the pages. */
export function ActionsProvider({ children }: { children: ReactNode }) {
  const layout = useLayout();
  const [sheet, setSheet] = useState<{ title: string; items: SheetItem[] } | null>(null);
  const open = useCallback<OpenActions>(
    (title, commands, at) => {
      if (layout === 'narrow') {
        // A gesture's browser menu stays away whatever opens.
        if (!(at instanceof Element)) at.preventDefault();
        setSheet({ title, items: sheetItems(commands) });
        return;
      }
      if (at instanceof Element) openMenuAt(at, menuEntries(commands));
      else openMenu(at, menuEntries(commands));
    },
    [layout],
  );
  return (
    <ActionsContext.Provider value={open}>
      {children}
      <ContextMenu />
      {sheet && (
        // The kit's sheet lies in what holds it: here, the window.
        <div className="portal-sheet-host">
          <MenuSheet title={sheet.title} items={sheet.items} onClose={() => setSheet(null)} className="portal-sheet" />
        </div>
      )}
    </ActionsContext.Provider>
  );
}

export function useActions(): OpenActions {
  return useContext(ActionsContext);
}

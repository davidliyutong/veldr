// Menu items built from the command registry (keymap.ts: the app's commands
// of commands.ts and the plugins'), so a menu, the palette, a key and the
// application menu offer one command one way: its name, icon, key, whether
// it can run and why not, its guard, and what it runs. A menu gives the
// objects it is about (objects.ts) as the command's targets; without them
// the command acts on what is focused or shown, as its key does.

import { createElement, type ReactNode } from 'react';
import type { MenuItem } from '../contextMenu';
import { useKeys } from './keybindings';
import { commandDef, commandDisabledReason, commandEnabled, commandLabel, commandShown, keyHint, runCommand, takesTargets } from './keymap';
import { sameRefs } from '../objects';
import type { CommandTargets, RunOptions } from '../plugins/api';

/** What an item says differently from its command: its state (Restore Pane
 * for a maximized pane's Maximize Pane) or less where its menu says the
 * rest (the Git panel's Create Branch… for Git: Create Branch…); how many
 * it acts on is the command's (CommandDef.labelMany). Its guard and whether
 * it is dangerous are the command's. */
export interface CommandItemOptions {
  label?: string;
  icon?: ReactNode;
  /** Where what the command asks for opens (RunOptions.anchor), read when
   * the item runs: the menu's button has the keyboard back by then. */
  anchor?(): RunOptions['anchor'];
}

/** Whether an item shows its command's key: without targets (the command
 * acts on what its key acts on), and with targets that are those its key
 * acts on now (CommandDef.keyTargets), so the menu of a tab not shown
 * shows no key for Close Tab. */
function showsKey(id: string, targets: CommandTargets | undefined): boolean {
  if (!targets) return true;
  const keyTargets = commandDef(id)?.keyTargets;
  if (!keyTargets) return true;
  const now = keyTargets();
  return !!now && sameRefs(now, targets);
}

/** A menu item of a command, on targets when given (else on what is
 * focused or shown): its name, icon and key; disabled, with the reason it
 * gives, when it cannot run; held when it ends something (MenuItem.hold),
 * running with `held` then, since the hold (or the confirmation Enter
 * asks) answered its guard. */
export function commandItem(id: string, targets?: CommandTargets, o: CommandItemOptions = {}): MenuItem {
  const def = commandDef(id);
  const enabled = commandEnabled(id, targets);
  const reason = enabled ? undefined : commandDisabledReason(id, targets);
  const hold = enabled ? def?.hold?.(targets) : undefined;
  const key = showsKey(id, targets) ? keyHint(id) : '';
  const icon = o.icon ?? (def?.icon ? createElement(def.icon) : undefined);
  // Its choices beside it, in a menu; the palette runs it, which asks.
  const submenu = enabled ? def?.submenu?.(targets) : undefined;
  return {
    label: o.label ?? commandLabel(id, targets),
    ...(key ? { hint: key } : {}),
    ...(icon ? { icon } : {}),
    ...(def?.danger ? { danger: true } : {}),
    disabled: !enabled,
    ...(reason ? { disabledReason: reason } : {}),
    ...(hold !== undefined ? { hold } : {}),
    ...(submenu ? { submenu } : {}),
    run: () => {
      const anchor = o.anchor?.();
      const opts = { ...(hold !== undefined ? { held: true } : {}), ...(anchor ? { anchor } : {}) };
      runCommand(id, targets, Object.keys(opts).length ? opts : undefined);
    },
  };
}

/** The commands that act on these objects (every one of a kind they take,
 * several only where they act on several), in the order the registry
 * declares them: those a menu of the objects offers. Whether each can run
 * now is commandItem's to show. */
export function commandsFor(targets: CommandTargets): string[] {
  return useKeys
    .getState()
    .commands.map((c) => c.id)
    .filter((id) => commandShown(id) && takesTargets(commandDef(id), targets));
}

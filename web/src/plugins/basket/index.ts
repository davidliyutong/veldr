// Hand to Agent and the context basket (docs/features/07-agent-native-
// workflow.md): any object an agent can take (a file, a folder, a terminal,
// selected text, a Git change, a commit, a process) is handed to a chat or
// a terminal's agent from its menu, as a draft the user sends; or collected
// in the basket, from any panel, and handed or acted on together. A part
// of the app that is always on: its commands act on the objects of other
// plugins' menus (commandsFor), its items join the menus of paths and
// terminals (PluginDef.menus) and of selected text (selectionActions.ts),
// and the agents and what objects give them come from the plugins
// (PluginDef.agentTargets, agentContext).
import { ShoppingBasket } from 'lucide-react';
import type { MenuContext, PluginDef } from '../api';
import { commandItem } from '../../commands/commandItem';
import type { MenuEntry } from '../../contextMenu';
import { t } from '../../i18n';
import type { ObjectRef } from '../../objects';
import { registerSelectionAction } from '../../selectionActions';
import { useStore } from '../../state/store';
import { BasketPanel } from './BasketPanel';
import { addIcon, addWithToast, BASKET_PANEL, basketCommands, handIcon, selectionRef } from './commands';
import { baseName } from './context';
import { handMenu, pickAndHand } from './hand';
import { followOtherWindows } from './state';
import { BasketStatusItem } from './StatusItem';

/** Hand to Agent and Add to Basket in the menu of a path or a terminal,
 * named after it where the menu is not its own (a link in a terminal's
 * text); only Add to Basket for a page that views. */
function objectItems(ref: ObjectRef, ctx: MenuContext): MenuEntry[] {
  const named = ctx.labelStyle === 'named' && (ref.kind === 'file' || ref.kind === 'dir') ? baseName(ref.path) : undefined;
  const add = commandItem('basket.add', [ref], named ? { label: t('basket.addNamed', { name: named }) } : {});
  if (useStore.getState().viewOnly) return [add];
  return [commandItem('agent.handTo', [ref], named ? { label: t('basket.handNamed', { name: named }) } : {}), add];
}

let stop: (() => void) | undefined;

export const basketPlugin: PluginDef = {
  id: 'basket',
  title: 'basket.title',
  description: 'basket.description',
  icon: ShoppingBasket,
  enableSetting: null,
  panels: [{ id: BASKET_PANEL, title: 'basket.title', icon: ShoppingBasket, component: BasketPanel, command: 'view.panel.basket' }],
  statusItems: [{ id: 'basket', title: 'basket.title', component: BasketStatusItem, priority: 30 }],
  commands: basketCommands,
  menus: { file: objectItems, dir: objectItems, terminal: objectItems },
  activate() {
    stop?.();
    const offs = [
      followOtherWindows(),
      // The menus of selected text (a terminal's, a transcript's, an
      // editor's, a preview's), named for the selection: a terminal's menu
      // also has the terminal's own Hand to Agent, which hands its screen.
      registerSelectionAction({
        id: 'basket.hand',
        label: 'basket.handSelection',
        icon: handIcon(),
        submenu: (text, at) =>
          useStore.getState().viewOnly
            ? [{ label: t('command.agent.handTo'), disabled: true, disabledReason: 'viewOnly' }]
            : handMenu([selectionRef(text, at)]),
        run: (text, at) => void pickAndHand([selectionRef(text, at)]),
      }),
      registerSelectionAction({
        id: 'basket.add',
        label: 'basket.addSelection',
        icon: addIcon(),
        run: (text, at) => addWithToast([selectionRef(text, at)]),
      }),
    ];
    stop = () => offs.forEach((off) => off());
  },
  deactivate() {
    stop?.();
    stop = undefined;
  },
};

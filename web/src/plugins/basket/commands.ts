// The commands of Hand to Agent and the basket (backend/kernel/config/
// keybindings: agent.handTo, basket.*). Hand to Agent and Add to Basket act
// on the objects a menu or a selection gives them, of the kinds an agent
// takes (context.ts HAND_KINDS), so every menu that offers the commands of
// its objects (commandsFor) offers them; without objects, a key's, on the
// text selected in the page. In a menu, Hand to Agent opens the agents
// beside itself (CommandDef.submenu); from the palette or a key it asks for
// one in a list.
import { createElement } from 'react';
import { ListPlus, MessageSquareShare, Trash2 } from 'lucide-react';
import type { CommandDef, CommandTargets, HandTarget } from '../api';
import { actions } from '../../actions';
import { t, type MessageKey } from '../../i18n';
import type { ObjectRef } from '../../objects';
import { showPanel } from '../../workbench/panelPanes';
import { selectionWithin } from '../../selectionActions';
import { useStore } from '../../state/store';
import type { DisabledReason } from '../../ui/disabled';
import { showToast, undoToast } from '../../ui/toast';
import { handable, HAND_KINDS } from './context';
import { handMenu, pickAndHand } from './hand';
import { addToBasket, basketRefs, clearBasket, inBasket, MAX_TEXT, restoreToBasket } from './state';

/** The basket's panel. */
export const BASKET_PANEL = 'basket';

const viewOnly = () => useStore.getState().viewOnly;
const because = (key: MessageKey): DisabledReason => ({ text: t(key) });

/** The text selected in the page (a transcript's, a preview's), outside
 * fields, as the objects a key's Hand to Agent and Add to Basket act on. */
export function pageSelection(): ObjectRef[] | undefined {
  if (typeof document === 'undefined') return undefined;
  const hit = selectionWithin(document.body);
  if (!hit) return undefined;
  return [{ kind: 'textSelection', m: actions.focusedContext()?.m ?? useStore.getState().machineId ?? '', text: hit.text }];
}

/** Whether the basket's panel shows (in the sidebar or the dock). */
function basketShown(): boolean {
  const s = useStore.getState();
  return s.panel === BASKET_PANEL || s.dock === BASKET_PANEL;
}

/** Adds refs to the basket and says so where the basket is out of sight
 * (with Show), or when nothing or not all went in. */
export function addWithToast(refs: readonly ObjectRef[]) {
  const long = refs.filter((r) => r.kind === 'textSelection' && r.text.length > MAX_TEXT);
  const fit = refs.filter((r) => !long.includes(r));
  if (!fit.length) return void showToast(t('basket.tooLong'), 'warning');
  const r = addToBasket(fit);
  const show = { label: t('basket.show'), run: () => showPanel(BASKET_PANEL) };
  if (!r.added) return void showToast(t('basket.already'), 'info');
  if (r.dropped) return void showToast(t('basket.full', { n: r.dropped }), 'warning', show);
  if (long.length) return void showToast(t('basket.tooLong'), 'warning');
  if (!basketShown()) showToast(r.added === 1 ? t('basket.added') : t('basket.addedMany', { n: r.added }), 'info', show);
}

/** After the basket was handed to an agent: it empties, with Undo. */
function emptyAfterHand(target: HandTarget) {
  const items = clearBasket();
  undoToast(t('basket.handedBasket', { agent: target.label }), () => restoreToBasket(items));
}

/** Empties the basket, with Undo. */
export function clearWithUndo() {
  const items = clearBasket();
  if (items.length) undoToast(t('basket.cleared', { n: items.length }), () => restoreToBasket(items));
}

/** Hand to Agent's and Add to Basket's objects: the targets, else the
 * page's selection. */
const objectsOf = (targets?: CommandTargets): readonly ObjectRef[] | undefined => targets ?? pageSelection();

export const basketCommands: Record<string, CommandDef> = {
  'agent.handTo': {
    targets: HAND_KINDS,
    multiple: true,
    labelMany: 'basket.handToMany',
    icon: MessageSquareShare,
    enabled: (targets) => !viewOnly() && (targets ? targets.every(handable) : !!pageSelection()),
    disabledReason: (targets) => (viewOnly() ? 'viewOnly' : because(targets ? 'basket.reason.cannotHand' : 'basket.reason.noSelection')),
    submenu: (targets) => handMenu(objectsOf(targets) ?? []),
    run(targets, opts) {
      const refs = objectsOf(targets);
      if (refs?.length) void pickAndHand(refs, opts?.anchor);
    },
  },
  'basket.add': {
    targets: HAND_KINDS,
    multiple: true,
    labelMany: 'basket.addMany',
    icon: ListPlus,
    enabled(targets) {
      const refs = objectsOf(targets);
      return !!refs?.length && refs.every(handable) && refs.some((r) => !inBasket(r));
    },
    disabledReason(targets) {
      const refs = objectsOf(targets);
      if (!refs?.length) return because('basket.reason.noSelection');
      return because(refs.every(handable) ? 'basket.reason.inBasket' : 'basket.reason.cannotHand');
    },
    run(targets) {
      const refs = objectsOf(targets);
      if (refs?.length) addWithToast(refs);
    },
  },
  'basket.handTo': {
    icon: MessageSquareShare,
    enabled: () => !viewOnly() && basketRefs().length > 0,
    disabledReason: () => (viewOnly() ? 'viewOnly' : because('basket.reason.empty')),
    submenu: () => handMenu(basketRefs(), emptyAfterHand),
    run: (_targets, opts) => void pickAndHand(basketRefs(), opts?.anchor, emptyAfterHand),
  },
  'basket.clear': {
    icon: Trash2,
    enabled: () => basketRefs().length > 0,
    disabledReason: () => because('basket.reason.empty'),
    run: clearWithUndo,
  },
};

/** The selected text of a menu as an object: its machine and pane where
 * the menu knows them, else the focused pane's machine. */
export function selectionRef(text: string, at: { m?: string; pane?: string }): ObjectRef {
  const m = at.m ?? actions.focusedContext()?.m ?? useStore.getState().machineId ?? '';
  return { kind: 'textSelection', m, text, ...(at.pane ? { pane: at.pane } : {}) };
}

/** The icons of the selection's items. */
export const handIcon = () => createElement(MessageSquareShare);
export const addIcon = () => createElement(ListPlus);

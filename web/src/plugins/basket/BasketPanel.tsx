// The context basket's panel (docs/features/07-agent-native-workflow.md):
// what was collected, in the order added, each row its kind's icon, name
// and where it is. A row shows its object (a file opens, a terminal is
// focused, a change's diff opens), its "×" or Delete takes it out (Undo
// puts it back), its menu hands it to an agent and offers the commands
// that act on it; several are selected (the header's Select, ⌘/Ctrl- and
// Shift-clicks) and handed or acted on together. The header's Hand to
// Agent hands everything, which empties the basket (Undo fills it again);
// its "⋯" also clears it. Objects of the kinds an agent takes, dragged
// here or cut and pasted with the panel focused, are added (the kit's
// drop target).
import { useState } from 'react';
import { MessageSquareShare, ShoppingBasket, Trash2, X } from 'lucide-react';
import { commandItem, commandsFor } from '../../commands/commandItem';
import { openMenuAt, type MenuEntry } from '../../contextMenu';
import { actions } from '../../actions';
import { t } from '../../i18n';
import { refKey, type ObjectRef } from '../../objects';
import { FileOpenerService, GitRepoService, serviceRegistry } from '../platform';
import { useStore } from '../../state/store';
import {
  EmptyState,
  IconButton,
  List,
  RowContent,
  Tooltip,
  useDropTarget,
  usePanelHeader,
  useSelectionMode,
  type CollectionTargets,
  type SelectionStore,
} from '../../ui';
import { undoToast } from '../../ui/toast';
import { addWithToast } from './commands';
import { handable, HAND_KINDS } from './context';
import { handMenu } from './hand';
import { itemLabel } from './labels';
import { inBasket, removeFromBasket, restoreToBasket, useBasket, type BasketItem } from './state';
import './basket.css';

const keyOf = (i: BasketItem) => refKey(i.ref);

/** The commands of the objects other than the basket's own (they are in
 * it already; Hand to Agent is the menu's first item). */
function otherCommands(refs: readonly ObjectRef[]): MenuEntry[] {
  const ids = refs.length ? commandsFor(refs).filter((id) => id !== 'agent.handTo' && id !== 'basket.add') : [];
  return ids.length ? ['sep', ...ids.map((id) => commandItem(id, refs))] : [];
}

/** Takes items out, with Undo. */
function remove(refs: readonly ObjectRef[]) {
  const gone = removeFromBasket(refs);
  if (gone.length) undoToast(t('basket.removed', { n: gone.length }), () => restoreToBasket(gone));
}

/** Shows what a row holds, where it can be shown. */
function show(ref: ObjectRef) {
  switch (ref.kind) {
    case 'file':
      void serviceRegistry.peek(FileOpenerService)?.openEditor(ref.m, ref.path, { preview: true });
      return;
    case 'dir':
      serviceRegistry.peek(FileOpenerService)?.revealInExplorer(ref.m, ref.path);
      return;
    case 'terminal':
      actions.focusPane(ref.m, ref.terminal);
      return;
    case 'textSelection':
      if (ref.pane) actions.focusPane(ref.m, ref.pane);
      return;
    case 'gitChange':
      void serviceRegistry
        .peek(GitRepoService)
        ?.openDiff(ref.m, { repo: ref.repo, path: ref.path, mode: ref.staged ? 'staged' : 'worktree' });
      return;
  }
}

export function BasketPanel() {
  const items = useBasket((s) => s.items);
  const viewOnly = useStore((s) => s.viewOnly);
  const [selection, setSelection] = useState<SelectionStore['value']>({ selection: [] });
  const mode = useSelectionMode();
  // Objects an agent takes: those not in it yet go in (dragged from
  // another window, they are known only at the drop).
  const drop = useDropTarget<HTMLDivElement>({
    kinds: HAND_KINDS,
    describe(offer) {
      const fresh = offer.refs?.filter((r) => handable(r) && !inBasket(r));
      if (fresh && !fresh.length) return { refuse: t('basket.already') };
      return fresh ? t('basket.dropAdd', { n: fresh.length }) : t('basket.dropHint');
    },
    onDrop({ refs }) {
      const fit = refs?.filter(handable) ?? [];
      if (fit.length) addWithToast(fit);
    },
  });

  const handAll = () => commandItem('basket.handTo');
  const blankMenu = (): MenuEntry[] => [handAll(), commandItem('basket.clear')];

  const rowMenu = ({ refs: rs }: CollectionTargets<BasketItem>): MenuEntry[] => [
    commandItem('agent.handTo', rs),
    { label: rs.length > 1 ? t('basket.removeMany', { n: rs.length }) : t('basket.remove'), icon: <X />, run: () => remove(rs) },
    ...otherCommands(rs),
  ];

  usePanelHeader({
    actions: [
      {
        id: 'basket.handTo',
        label: t('command.basket.handTo'),
        icon: MessageSquareShare,
        priority: 10,
        command: 'basket.handTo',
        menu: () => handAll().submenu ?? [],
        disabledReason: items.length ? (viewOnly ? 'viewOnly' : undefined) : { text: t('basket.reason.empty') },
      },
    ],
    selection: mode,
    menu: blankMenu,
  });

  return (
    <div className="basket-panel" data-basket="" {...drop.props}>
      {drop.overlay}
      <List<BasketItem>
        label={t('basket.list')}
        items={items}
        getKey={keyOf}
        textValue={(i) => itemLabel(i.ref).title}
        refOf={(i) => i.ref}
        onAction={(_key, i) => show(i.ref)}
        multiple
        selection={{ value: selection, set: setSelection }}
        selectionMode={mode}
        batchActions={({ refs: rs }) => (
          <>
            <button
              type="button"
              className="sm"
              disabled={viewOnly}
              onClick={(e) => openMenuAt(e.currentTarget, handMenu(rs))}
              data-basket-batch="hand"
            >
              <MessageSquareShare />
              <span>{t('basket.handToMany', { n: rs.length })}</span>
            </button>
            <button type="button" className="sm" onClick={() => remove(rs)} data-basket-batch="remove">
              <Trash2 />
              <span>{t('basket.removeMany', { n: rs.length })}</span>
            </button>
          </>
        )}
        onDelete={({ refs: rs }) => remove(rs)}
        rowMenu={rowMenu}
        blankMenu={blankMenu}
        empty={<EmptyState icon={<ShoppingBasket />}>{t('basket.empty')}</EmptyState>}
        renderRow={(i) => <BasketRow item={i} />}
        rowActions={(i, state) =>
          state.selecting ? null : (
            <IconButton
              icon={X}
              label={t('basket.removeNamed', { name: itemLabel(i.ref).title })}
              tabIndex={-1}
              onPress={() => remove([i.ref])}
            />
          )
        }
      />
    </div>
  );
}

function BasketRow({ item }: { item: BasketItem }) {
  const { icon: Icon, title, meta } = itemLabel(item.ref);
  return (
    <span className="basket-row" data-basket-kind={item.ref.kind}>
      <RowContent
        icon={<Icon />}
        title={
          <Tooltip content={item.ref.kind === 'textSelection' ? item.ref.text.slice(0, 600) : [title, meta].filter(Boolean).join(' · ')}>
            <span>{title}</span>
          </Tooltip>
        }
        meta={meta}
      />
    </span>
  );
}

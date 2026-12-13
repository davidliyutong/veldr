// The sidebar's Agents section: the agents waiting for an answer or whose
// turn ended unread, in the kit's List (keys, selection and its mode,
// menus of rows and of the empty space); its title's and its empty space's
// menu mark them all read and show only those waiting for an answer (this
// browser keeps that). While none waits, the section is its title alone,
// which says so (or how many work), so it takes one line from the tree.
import { memo, useMemo, useState, type ReactNode } from 'react';
import { BellOff, Check, CheckCheck, Ellipsis, ExternalLink, X } from 'lucide-react';
import { useStore } from '../state/store';
import { terms, useTerms } from '../state/terms';
import * as L from '../workbench/layout';
import {
  actions,
  attentionList,
  attentionName,
  attentionTitle,
  dismissAllAttentionItems,
  dismissAttention,
  focusAttention,
  paneDirectory,
  terminalPlace,
  type AttentionItem,
} from '../actions';
import { useDismissedVersion } from '../attention/dismissedAttention';
import { shortPath } from '../lib/machine';
import { useViewsOf, useViewStatusOf } from '../plugins/registry';
import type { MenuEntry } from '../contextMenu';
import { t } from '../i18n';
import { agentKey, useSwipe } from '../commands/swipe';
import { usePersistentState } from '../lib/persistentState';
import { clickSelection, targetsOf, type Selection } from '../ui/selection';
import { EmptyState, IconButton, List, openMenu, openMenuAt, SelectToggle, Tooltip, useContextMenuTrigger, useSelectionMode } from '../ui';
import { StatusDot, statusLabel } from './StatusDot';

/** The row a swipe through the left sidebar picked (swipe.ts), marked until
 * it is shown. */
export const useSidebarPick = () => useSwipe((s) => (s.target === 'workspace' && s.open ? s.ids[s.index] : undefined));

/** An agent's key in the list: its machine and its terminal. */
const idOf = (i: AttentionItem) => `${i.m} ${i.terminal}`;

/** Its menu: Open/Focus, Dismiss/Mark Read, and Mute Tab (for placed panes
 * when editable). */
export function inboxItemMenu(item: AttentionItem): MenuEntry[] {
  const entries: MenuEntry[] = [
    {
      label: item.unopened ? t('sidebar.inbox.open') : t('sidebar.inbox.focus'),
      icon: <ExternalLink />,
      run: () => focusAttention(item),
    },
    {
      label: item.status === 'done' ? t('sidebar.inbox.markRead') : t('sidebar.inbox.dismiss'),
      icon: item.status === 'done' ? <Check /> : <X />,
      run: () => dismissAttention(item),
    },
  ];
  if (!item.unopened && !useStore.getState().viewOnly) {
    const layout = terms.layout(item.m);
    const loc = layout ? L.locate(layout, item.terminal) : null;
    if (layout && loc) {
      const ws = layout.workspaces[loc.workspace];
      entries.push('sep', {
        label: t('sidebar.inbox.mutePane'),
        icon: <BellOff />,
        run: () => actions.muteTab(item.m, ws.id, loc.tab, true),
      });
    }
  }
  return entries;
}

/** The tabs several agents' panes are shown in (one tab holding several is
 * muted once), and how many panes that is. */
function tabsOf(items: readonly AttentionItem[]) {
  const tabs = new Map<string, { m: string; ws: string; tab: number }>();
  let panes = 0;
  for (const item of items) {
    if (item.unopened) continue;
    const layout = terms.layout(item.m);
    const loc = layout ? L.locate(layout, item.terminal) : null;
    if (!layout || !loc) continue;
    panes++;
    tabs.set(`${item.m} ${loc.workspace} ${loc.tab}`, { m: item.m, ws: layout.workspaces[loc.workspace].id, tab: loc.tab });
  }
  return { tabs: [...tabs.values()], panes };
}

/** The menu of several agents selected together: each item says how many
 * it acts on (only the agents it applies to count). */
export function inboxItemsMenu(items: AttentionItem[]): MenuEntry[] {
  const n = items.length;
  const allDone = items.every((i) => i.status === 'done');
  const entries: MenuEntry[] = [
    { label: t('sidebar.inbox.openN', { n }), icon: <ExternalLink />, run: () => items.forEach(focusAttention) },
    {
      label: t(allDone ? 'sidebar.inbox.markReadN' : 'sidebar.inbox.dismissN', { n }),
      icon: allDone ? <Check /> : <X />,
      run: () => dismissAllAttentionItems(items),
    },
  ];
  if (!useStore.getState().viewOnly) {
    const { tabs, panes } = tabsOf(items);
    if (panes)
      entries.push('sep', {
        label: t('sidebar.inbox.mutePanesN', { n: panes }),
        icon: <BellOff />,
        run: () => tabs.forEach((x) => actions.muteTab(x.m, x.ws, x.tab, true)),
      });
  }
  return entries;
}

/** The section's own menu (its title's, its empty space's, its "⋯"):
 * every agent listed marked read, and only those waiting for an answer
 * shown or all again. */
export function inboxMenu(items: readonly AttentionItem[], waitingOnly: boolean, setWaitingOnly: (on: boolean) => void): MenuEntry[] {
  return [
    {
      label: t('sidebar.inbox.markAllRead'),
      icon: <CheckCheck />,
      ...(items.length ? {} : { disabled: true, disabledReason: { text: t('sidebar.noPending') } }),
      run: () => dismissAllAttentionItems(items),
    },
    {
      label: t('sidebar.inbox.waitingOnly'),
      icon: waitingOnly ? <Check /> : undefined,
      run: () => setWaitingOnly(!waitingOnly),
    },
  ];
}

/** What the section's title says: how many work, how many need the user;
 * that none does while none works either. */
function Counts({ working, pending }: { working: number; pending: number }) {
  return (
    <span className="muted">
      {working > 0 && t('sidebar.working', { n: working })}
      {pending > 0 && t('sidebar.pending', { n: pending })}
      {working === 0 && pending === 0 && t('sidebar.nothingPending')}
    </span>
  );
}

/** A row: the agent's state, its name, and where it is (workspace and tab,
 * which a long machine name must not cut off; its terminal's title; its
 * machine); the directory is in its tooltip. A plugin's pane (a chat) goes
 * by its title, said once (attentionName). */
function InboxRow({ item, picked, selecting }: { item: AttentionItem; picked: boolean; selecting: boolean }) {
  const machines = useStore((s) => s.machines);
  const { m, terminal, status } = item;
  const where = item.unopened
    ? [machines[m]?.label].filter(Boolean).join(' · ')
    : [terminalPlace(m, terminal), !item.view && attentionTitle(item), machines[m]?.label].filter(Boolean).join(' · ');
  const dir = item.unopened ? item.unopened.directory : paneDirectory(m, item.view ? { view: item.view } : { terminal });
  const lines = [where, shortPath(dir, machines[m]?.info?.home)].filter(Boolean);
  return (
    <Tooltip content={lines.length ? <span className="sidebar-tip">{lines.join('\n')}</span> : undefined} placement="right">
      <span
        className={`inbox-item st-${status}${picked ? ' swipe-pick' : ''}`}
        // A plain press leaves the keyboard where it is: the agent's pane
        // takes it as it is shown (marking a finished turn read), as a press
        // on a tab does; one that selects moves it to the list.
        onMouseDown={(e) => {
          if (e.button === 0 && !selecting && clickSelection(e) === 'only') e.preventDefault();
        }}
        // A swipe over the sidebar goes through these rows too (swipe.ts).
        data-m={m}
        data-pane={terminal}
      >
        <StatusDot status={status} />
        <span className="inbox-text">
          <span className="inbox-title ellipsis">
            {attentionName(item)} · {statusLabel(status)}
          </span>
          <span className="muted small ellipsis">{where}</span>
        </span>
      </span>
    </Tooltip>
  );
}

export const Inbox = memo(function Inbox() {
  const order = useStore((s) => s.order);
  const machines = useStore((s) => s.machines);
  const viewOnly = useStore((s) => s.viewOnly);
  useDismissedVersion();
  // Narrow signature selector so unrelated terminal updates skip re-rendering Inbox.
  useTerms((s) =>
    attentionList(s.machines, order, machines)
      .map((i) => {
        if (i.status === 'working') return `w:${i.m}:${i.terminal}`;
        if (i.status !== 'blocked' && i.status !== 'done') return '';
        const place = i.unopened ? '' : terminalPlace(i.m, i.terminal);
        const dir = i.unopened
          ? (i.unopened.directory ?? '')
          : (paneDirectory(i.m, i.view ? { view: i.view } : { terminal: i.terminal }) ?? '');
        return `${i.status}:${i.m}:${i.terminal}:${attentionName(i)}:${place}:${i.view ? '' : attentionTitle(i)}:${dir}`;
      })
      .join('\n'),
  );
  const attentionSig = () =>
    attentionList()
      .map((i) => `${i.m} ${i.terminal} ${i.status} ${attentionName(i)}`)
      .join('\n');
  useViewStatusOf(attentionSig);
  // A plugin's pane's title follows its plugin's state too (a chat renamed).
  useViewsOf(attentionSig);
  const [waitingOnly, setWaitingOnly] = usePersistentState<boolean>('sidebar.inbox.waitingOnly', false);
  const all = attentionList();
  const pending = all.filter((i) => i.status === 'blocked' || i.status === 'done');
  const shown = waitingOnly ? pending.filter((i) => i.status === 'blocked') : pending;
  const working = all.filter((i) => i.status === 'working').length;
  const swipePick = useSidebarPick();
  const keys = shown.map(idOf);
  // The selection, kept here so a row's × acts on the selection it is in.
  const [selected, setSelected] = useState<Selection>({ selection: [] });
  const selection = useMemo(() => ({ value: selected, set: setSelected }), [selected]);
  const mode = useSelectionMode();
  const menu = () => inboxMenu(shown, waitingOnly, setWaitingOnly);
  const head = useContextMenuTrigger<HTMLDivElement>((at) => openMenu(at, menu()));

  // Agents wait but are filtered out (Show Only Waiting for Me): the list
  // says why it is empty.
  const empty: ReactNode = <EmptyState>{t('sidebar.inbox.noneWaiting')}</EmptyState>;
  const idle = pending.length === 0;
  return (
    <section
      className="inbox"
      role="group"
      aria-label={t('sidebar.agents')}
      data-waiting-only={waitingOnly || undefined}
      data-idle={idle || undefined}
    >
      <div className="section-title inbox-head" {...head}>
        <span className="inbox-head-label">
          {t('sidebar.agents')}
          <Counts working={working} pending={pending.length} />
        </span>
        {shown.length > 1 && <SelectToggle mode={mode} />}
        <IconButton icon={Ellipsis} label={t('ui.more')} hasPopup="menu" onPress={(e) => openMenuAt(e.currentTarget, menu())} />
      </div>
      {!idle && (
        <List<AttentionItem>
          label={t('sidebar.agents')}
          items={shown}
          getKey={idOf}
          textValue={attentionName}
          refOf={(i) => ({ kind: 'agent', m: i.m, terminal: i.terminal })}
          multiple
          selection={selection}
          selectionMode={mode}
          onAction={(_, item) => focusAttention(item)}
          onDelete={(targets) => dismissAllAttentionItems(targets.items)}
          rowMenu={(targets) => (targets.items.length > 1 ? inboxItemsMenu(targets.items) : inboxItemMenu(targets.items[0]))}
          blankMenu={menu}
          batchActions={(targets) => <InboxBatch items={targets.items} viewOnly={viewOnly} />}
          empty={empty}
          renderRow={(item, state) => (
            <InboxRow item={item} picked={swipePick === agentKey(item.m, item.terminal)} selecting={state.selecting} />
          )}
          rowActions={(item) => {
            const label = item.status === 'done' ? t('sidebar.inbox.markRead') : t('sidebar.inbox.dismiss');
            return (
              <IconButton
                icon={X}
                label={label}
                tabIndex={-1}
                data-dismiss=""
                // The × of one of several selected dismisses them all.
                onPress={() => {
                  const picked = targetsOf(selected, idOf(item), keys);
                  if (picked.length > 1) dismissAllAttentionItems(shown.filter((i) => picked.includes(idOf(i))));
                  else dismissAttention(item);
                }}
              />
            );
          }}
        />
      )}
    </section>
  );
});

/** The selection bar's actions: open them, mark them read (or dismiss
 * them), mute their tabs. */
function InboxBatch({ items, viewOnly }: { items: AttentionItem[]; viewOnly: boolean }) {
  const n = items.length;
  const allDone = items.every((i) => i.status === 'done');
  const { tabs, panes } = viewOnly ? { tabs: [], panes: 0 } : tabsOf(items);
  return (
    <>
      <button type="button" className="sm" onClick={() => items.forEach(focusAttention)}>
        <ExternalLink aria-hidden />
        <span>{t('sidebar.inbox.openN', { n })}</span>
      </button>
      <button type="button" className="sm" onClick={() => dismissAllAttentionItems(items)}>
        {allDone ? <Check aria-hidden /> : <X aria-hidden />}
        <span>{t(allDone ? 'sidebar.inbox.markReadN' : 'sidebar.inbox.dismissN', { n })}</span>
      </button>
      {panes > 0 && (
        <button type="button" className="sm" onClick={() => tabs.forEach((x) => actions.muteTab(x.m, x.ws, x.tab, true))}>
          <BellOff aria-hidden />
          <span>{t('sidebar.inbox.mutePanesN', { n: panes })}</span>
        </button>
      )}
    </>
  );
}

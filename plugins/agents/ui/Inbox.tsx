// The sidebar's Agents section: the agents waiting for an answer or whose
// turn ended unread, in the kit's List (keys, selection and its mode,
// menus of rows and of the empty space); its title's and its empty space's
// menu mark them all read and show only those waiting for an answer (this
// browser keeps that). While none waits, the section is its title alone,
// which says so (or how many work), so it takes one line from the tree.
import { memo, useEffect, useMemo, useState, type ReactNode } from 'react';
import { BellOff, Check, CheckCheck, Ellipsis, ExternalLink, X } from 'lucide-react';
import { useStore } from '@host/windowState';
import { terms, useTerms } from '@host/terminals';
import * as L from '@host/layout';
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
} from '@host/workspace';
import { captureTab } from '@host/actionContext';
import { captureWrite } from '@host/writeContext';
import { attentionFingerprint, useDismissedVersion } from '@host/dismissedAttention';
import { shortPath, type MachineState } from '@host/machine';
import { getViewChangeVersion, getViewStatusVersion, useViewsOf, useViewStatusOf } from '@host/registry';
import { openMenu, openMenuAt, type MenuEntry } from '@workspace/ui/contextMenu';
import { t } from '@host/i18n';
import { agentKey, useSidebarPick } from '@host/swipe';
import { usePersistentState } from '@workspace/ui/persistentState';
import { clickSelection, targetsOf, type Selection } from '@workspace/ui/selection';
import { List, SelectToggle, useSelectionMode } from '@workspace/ui/Collection';
import { IconButton } from '@workspace/ui/IconButton';
import { EmptyState } from '@workspace/ui/States';
import { Tooltip } from '@workspace/ui/Tooltip';
import { useContextMenuTrigger } from '@workspace/ui/useContextMenuTrigger';
import { StatusDot, statusLabel } from '@workspace/session-views/components/StatusDot';
import './inbox.css';

/** An agent's key in the list: its machine and its terminal. */
const idOf = (i: AttentionItem) => `${i.m} ${i.terminal}`;

/** Its menu: Open/Focus, Dismiss/Mark Read, and Mute Tab (for placed panes
 * when editable). */
function inboxItemMenu(item: AttentionItem): MenuEntry[] {
  const entries: MenuEntry[] = [
    {
      label: item.unopened ? t('agents.inbox.open') : t('agents.inbox.focus'),
      icon: <ExternalLink />,
      run: () => focusAttention(item),
    },
    {
      label: item.status === 'done' ? t('agents.inbox.markRead') : t('agents.inbox.dismiss'),
      icon: item.status === 'done' ? <Check /> : <X />,
      run: () => dismissAttention(item),
    },
  ];
  const mute = captureMute([item]);
  if (mute) entries.push('sep', { icon: <BellOff />, ...mute });
  return entries;
}

// A menu can outlive a tab reorder. Count and mute each original tab once,
// even if several of its panes need attention.
function captureMute(items: readonly AttentionItem[]) {
  const writable = captureWrite();
  if (!writable()) return;
  const tabs = new Map<L.Tab, () => void>();
  for (const { m, terminal, kind } of items) {
    if (kind === 'unopened') continue;
    const layout = terms.layout(m);
    const loc = layout && L.locate(layout, terminal);
    if (!layout || !loc) continue;
    const ws = layout.workspaces[loc.workspace];
    const tab = ws.tabs[loc.tab];
    if (tabs.has(tab)) continue;
    const locate = captureTab(m, ws.id, tab);
    tabs.set(tab, () => {
      const index = locate();
      if (index !== undefined && writable()) actions.muteTab(m, ws.id, index, true);
    });
  }
  if (!tabs.size) return;
  return {
    label: tabs.size === 1 ? t('agents.inbox.mutePane') : t('agents.inbox.mutePanesN', { n: tabs.size }),
    run: () => tabs.forEach((mute) => mute()),
  };
}

/** The menu of several agents selected together: each item says how many
 * it acts on (only the agents it applies to count). */
function inboxItemsMenu(items: AttentionItem[]): MenuEntry[] {
  const n = items.length;
  const allDone = items.every((i) => i.status === 'done');
  const entries: MenuEntry[] = [
    { label: t('agents.inbox.openN', { n }), icon: <ExternalLink />, run: () => items.forEach(focusAttention) },
    {
      label: t(allDone ? 'agents.inbox.markReadN' : 'agents.inbox.dismissN', { n }),
      icon: allDone ? <Check /> : <X />,
      run: () => dismissAllAttentionItems(items),
    },
  ];
  const mute = captureMute(items);
  if (mute) entries.push('sep', { icon: <BellOff />, ...mute });
  return entries;
}

/** The section's own menu (its title's, its empty space's, its "⋯"):
 * every agent listed marked read, and only those waiting for an answer
 * shown or all again. */
function inboxMenu(items: readonly AttentionItem[], waitingOnly: boolean, setWaitingOnly: (on: boolean) => void): MenuEntry[] {
  return [
    {
      label: t('agents.inbox.markAllRead'),
      icon: <CheckCheck />,
      ...(items.length ? {} : { disabled: true, disabledReason: { text: t('agents.inbox.noPending') } }),
      run: () => dismissAllAttentionItems(items),
    },
    {
      label: t('agents.inbox.waitingOnly'),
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
      {working > 0 && t('agents.inbox.working', { n: working })}
      {pending > 0 && t('agents.inbox.pending', { n: pending })}
      {working === 0 && pending === 0 && t('agents.inbox.nothingPending')}
    </span>
  );
}

// A terminal adds its title to the location. A plugin pane already
// uses its title as the name. Only the tooltip includes the directory.
function rowText(item: AttentionItem, machine: MachineState | undefined) {
  const { m, terminal } = item;
  const where = item.unopened
    ? (machine?.label ?? '')
    : [terminalPlace(m, terminal), !item.view && attentionTitle(item), machine?.label].filter(Boolean).join(' · ');
  const dir = item.unopened ? item.unopened.directory : paneDirectory(m, item.view ? { view: item.view } : { terminal });
  return [attentionName(item), where, shortPath(dir, machine?.info?.home)] as const;
}

function InboxRow({ item, picked, selecting }: { item: AttentionItem; picked: boolean; selecting: boolean }) {
  const { m, terminal, status } = item;
  const machine = useStore((s) => s.machines[m]);
  const [name, where, dir] = rowText(item, machine);
  const lines = [where, dir].filter(Boolean);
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
            {name} · {statusLabel(status)}
          </span>
          <span className="muted small ellipsis">{where}</span>
        </span>
      </span>
    </Tooltip>
  );
}

interface InboxSnapshot {
  tm: ReturnType<typeof useTerms.getState>['machines'];
  machineKey: string;
  waitingOnly: boolean;
  dismissedVer: number;
  statusVer: number;
  viewVer: number;
  shown: AttentionItem[];
  pending: number;
  working: number;
  sig: string;
}

let cachedInbox: InboxSnapshot | undefined;

function readInboxSnapshot(
  tm: ReturnType<typeof useTerms.getState>['machines'],
  machineKey: string,
  waitingOnly: boolean,
  dismissedVer: number,
  statusVer: number,
  viewVer: number,
): InboxSnapshot {
  if (
    cachedInbox &&
    cachedInbox.tm === tm &&
    cachedInbox.machineKey === machineKey &&
    cachedInbox.waitingOnly === waitingOnly &&
    cachedInbox.dismissedVer === dismissedVer &&
    cachedInbox.statusVer === statusVer &&
    cachedInbox.viewVer === viewVer
  ) {
    return cachedInbox;
  }
  const { order, machines } = useStore.getState();
  const all = attentionList({ tm, order, machines });
  let pendingCount = 0;
  let working = 0;
  const shown: AttentionItem[] = [];
  for (const item of all) {
    if (item.status === 'working') {
      working++;
    } else if (item.status === 'blocked' || item.status === 'done') {
      pendingCount++;
      if (!waitingOnly || item.status === 'blocked') shown.push(item);
    }
  }
  // Fast path when no pending items are shown: skip rowText and JSON.stringify.
  const sig =
    shown.length === 0
      ? `${pendingCount}:${working}`
      : `${pendingCount}:${working}:` + JSON.stringify(shown.map((i) => [idOf(i), attentionFingerprint(i), rowText(i, machines[i.m])]));
  cachedInbox = { tm, machineKey, waitingOnly, dismissedVer, statusVer, viewVer, shown, pending: pendingCount, working, sig };
  return cachedInbox;
}

function readInboxForSigs(
  machineKey: string,
  waitingOnly: boolean,
  dismissedVer: number,
  _termsSig: string,
  _statusSig: string,
  _viewSig: string,
): InboxSnapshot {
  return readInboxSnapshot(
    useTerms.getState().machines,
    machineKey,
    waitingOnly,
    dismissedVer,
    getViewStatusVersion(),
    getViewChangeVersion(),
  );
}

export const Inbox = memo(function Inbox() {
  const machineKey = useStore((s) =>
    s.order
      .map((id) => {
        const m = s.machines[id];
        return `${id}\0${m?.status === 'ready' ? 1 : 0}\0${m?.label ?? ''}\0${m?.info?.home ?? ''}`;
      })
      .join('\n'),
  );
  const dismissedVer = useDismissedVersion();
  const [waitingOnly, setWaitingOnly] = usePersistentState('sidebar.inbox.waitingOnly', false);
  useEffect(
    () => () => {
      cachedInbox = undefined;
    },
    [],
  );
  // Terminal and plugin updates can both change a tooltip without changing
  // the alert. Follow the visible text and keep a new turn distinguishable.
  const termsSig = useTerms(
    (s) => readInboxSnapshot(s.machines, machineKey, waitingOnly, dismissedVer, getViewStatusVersion(), getViewChangeVersion()).sig,
  );
  const statusSig = useViewStatusOf(
    () =>
      readInboxSnapshot(useTerms.getState().machines, machineKey, waitingOnly, dismissedVer, getViewStatusVersion(), getViewChangeVersion())
        .sig,
  );
  const viewSig = useViewsOf(
    () =>
      readInboxSnapshot(useTerms.getState().machines, machineKey, waitingOnly, dismissedVer, getViewStatusVersion(), getViewChangeVersion())
        .sig,
  );
  const { shown, pending, working } = readInboxForSigs(machineKey, waitingOnly, dismissedVer, termsSig, statusSig, viewSig);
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
  const empty: ReactNode = <EmptyState>{t('agents.inbox.noneWaiting')}</EmptyState>;
  const idle = pending === 0;
  return (
    <section
      className="inbox"
      role="group"
      aria-label={t('agents.inbox.title')}
      data-waiting-only={waitingOnly || undefined}
      data-idle={idle || undefined}
    >
      <div className="section-title inbox-head" {...head}>
        <span className="inbox-head-label">
          {t('agents.inbox.title')}
          <Counts working={working} pending={pending} />
        </span>
        {shown.length > 1 && <SelectToggle mode={mode} />}
        <IconButton icon={Ellipsis} label={t('ui.more')} hasPopup="menu" onPress={(e) => openMenuAt(e.currentTarget, menu())} />
      </div>
      {!idle && (
        <List<AttentionItem>
          label={t('agents.inbox.title')}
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
          batchActions={(targets) => <InboxBatch items={targets.items} />}
          empty={empty}
          renderRow={(item, state) => (
            <InboxRow item={item} picked={swipePick === agentKey(item.m, item.terminal)} selecting={state.selecting} />
          )}
          rowActions={(item) => {
            const label = item.status === 'done' ? t('agents.inbox.markRead') : t('agents.inbox.dismiss');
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
function InboxBatch({ items }: { items: AttentionItem[] }) {
  const n = items.length;
  const allDone = items.every((i) => i.status === 'done');
  const mute = captureMute(items);
  return (
    <>
      <button type="button" className="sm" onClick={() => items.forEach(focusAttention)}>
        <ExternalLink aria-hidden />
        <span>{t('agents.inbox.openN', { n })}</span>
      </button>
      <button type="button" className="sm" onClick={() => dismissAllAttentionItems(items)}>
        {allDone ? <Check aria-hidden /> : <X aria-hidden />}
        <span>{t(allDone ? 'agents.inbox.markReadN' : 'agents.inbox.dismissN', { n })}</span>
      </button>
      {mute && (
        <button type="button" className="sm" onClick={mute.run}>
          <BellOff aria-hidden />
          <span>{mute.label}</span>
        </button>
      )}
    </>
  );
}

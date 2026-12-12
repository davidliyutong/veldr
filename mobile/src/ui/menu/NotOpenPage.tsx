// The chats in none of the panes (closed, asleep, or never opened in one),
// by workspace, read from each ready machine when the page is entered; the
// home list has those in panes. Terminals in no pane follow them. Its rows
// are selected together (a row's sheet's Select): archived, their agents
// stopped, their terminals ended at once.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { MessagesSquare, RefreshCw } from 'lucide-react';
import { IconButton } from '../../../../web/src/ui/IconButton.tsx';
import { EmptyState, ErrorState, LoadingState } from '../../../../web/src/ui/States.tsx';
import type { SelectedRow } from '../../app/batch.ts';
import { useApp } from '../../app/context.ts';
import { useListSelection } from '../../app/selectMode.ts';
import { navigate } from '../../app/navigation.ts';
import { t } from '../../i18n/index.ts';
import { buildWorkspaces } from '../../model/workspaces.ts';
import { useMobileStore } from '../../state/mobileStore.ts';
import { errorText } from '../errorText.ts';
import { notConnected } from '../reasons.ts';
import { useNow } from '../HomePage.tsx';
import { Group, Rows } from '../Page.tsx';
import { AgentRow, TerminalRow, type RowPick } from '../rows.tsx';
import { RowBatchActions, SelectingBar } from '../Selecting.tsx';
import { UndoNotice } from '../Notices.tsx';
import { MenuFrame } from './MenuLayer.tsx';

/** What a chat's state is called on its row. */
const chatStateText = (state: string | undefined): string | null =>
  state && ['starting', 'idle', 'working', 'waiting', 'sleeping', 'failed', 'closed'].includes(state)
    ? t(`chatState.${state}` as Parameters<typeof t>[0])
    : null;

export function NotOpenPage() {
  const { hub } = useApp();
  const now = useNow();
  const machines = useMobileStore((s) => s.machines);
  const layouts = useMobileStore((s) => s.layouts);
  const terminals = useMobileStore((s) => s.terminalRecords);
  const chats = useMobileStore((s) => s.chatStates);
  const connected = useMobileStore((s) => s.connectionStatus === 'connected');
  const activeHubId = useMobileStore((s) => s.activeHubId);
  const [state, setState] = useState<{ readonly loading: boolean; readonly error: string | null }>({ loading: true, error: null });

  const loadMachineChats = hub.loadMachineChats;
  const load = useCallback(() => {
    if (!connected) {
      setState({ loading: false, error: null });
      return;
    }
    setState({ loading: true, error: null });
    const ready = useMobileStore.getState().machines.filter((m) => m.status === 'ready');
    void Promise.allSettled(ready.map((m) => loadMachineChats(m.id))).then((results) => {
      const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      setState({ loading: false, error: failed ? errorText(failed.reason) : null });
    });
  }, [connected, loadMachineChats]);
  // Read once on entering (and on connecting again), not on every change it brings.
  useEffect(load, [load]);

  const showMachine = machines.length > 1;
  const groups = useMemo(
    () =>
      buildWorkspaces({ machines, layouts, terminals, chats, fallbackWorkspaceLabel: t('workspaces.otherName') })
        .map((ws) => ({
          ws,
          agents: ws.agents.filter((a) => !a.inPane && a.source === 'chat').sort((a, b) => b.updatedAt - a.updatedAt),
          terminals: ws.terminals.filter((term) => !term.inPane),
          termAgents: ws.agents.filter((a) => !a.inPane && a.source === 'terminal'),
        }))
        .filter((g) => g.agents.length + g.terminals.length + g.termAgents.length > 0),
    [machines, layouts, terminals, chats],
  );
  // Its rows, selected together.
  const rows = useMemo(
    () => new Map<string, SelectedRow>(groups.flatMap((g) => [...g.agents, ...g.termAgents, ...g.terminals].map((r) => [r.key, r]))),
    [groups],
  );
  const rowKeys = useMemo(() => [...rows.keys()], [rows]);
  const selection = useListSelection('notOpen', rowKeys);
  const selecting = selection.active;
  const pickOf = (key: string): RowPick | undefined =>
    selecting ? { picked: selection.picked.has(key), onToggle: () => selection.toggle(key) } : undefined;

  return (
    <MenuFrame
      title={t('menu.notOpen')}
      keepScroll={`notOpen:${activeHubId ?? ''}`}
      actions={
        <IconButton
          icon={<RefreshCw className={state.loading ? 'spin' : undefined} aria-hidden />}
          label={t('hubs.refresh')}
          busy={state.loading}
          disabledReason={!connected ? notConnected() : state.loading ? 'running' : undefined}
          onPress={load}
        />
      }
      {...(selecting
        ? {
            bar: <SelectingBar selection={selection} total={rowKeys.length} below={<UndoNotice />} />,
            foot: <RowBatchActions rows={selection.keys.flatMap((k) => rows.get(k) ?? [])} archive onDone={selection.stop} />,
          }
        : {})}
    >
      {state.error && <ErrorState onRetry={load}>{state.error}</ErrorState>}
      {groups.map(({ ws, agents, terminals: terms, termAgents }) => (
        <Group
          key={ws.key}
          title={
            <>
              {ws.title}
              {showMachine && <span className="m-group-sub">{ws.machineLabel}</span>}
            </>
          }
        >
          <Rows label={ws.title} multiselectable={selecting}>
            {agents.map((a) => (
              <AgentRow
                key={a.key}
                agent={a}
                showMachine={false}
                now={now}
                meta={[a.displayAgent, chatStateText(a.chatState)].filter(Boolean).join(' · ')}
                pick={pickOf(a.key)}
                onOpen={() => a.chatId && hub.openChatSession(a.machineId, a.chatId)}
                onMenu={
                  a.chatId
                    ? () => navigate({ page: 'sessionMenu', target: { machineId: a.machineId, chatId: a.chatId!, list: 'notOpen' } })
                    : undefined
                }
              />
            ))}
            {termAgents.map((a) => (
              <AgentRow
                key={a.key}
                agent={a}
                showMachine={false}
                now={now}
                pick={pickOf(a.key)}
                onOpen={() => a.terminal && hub.openTerminalSession(a.machineId, a.terminal)}
                onMenu={
                  a.terminal
                    ? () => navigate({ page: 'sessionMenu', target: { machineId: a.machineId, terminal: a.terminal!, list: 'notOpen' } })
                    : undefined
                }
              />
            ))}
            {terms.map((term) => (
              <TerminalRow
                key={term.key}
                term={term}
                showMachine={false}
                pick={pickOf(term.key)}
                onOpen={() => hub.openTerminalSession(term.machineId, term.terminal)}
                onMenu={() =>
                  navigate({ page: 'sessionMenu', target: { machineId: term.machineId, terminal: term.terminal, list: 'notOpen' } })
                }
              />
            ))}
          </Rows>
        </Group>
      ))}
      {groups.length === 0 &&
        (state.loading ? (
          <LoadingState>{t('notOpen.loading')}</LoadingState>
        ) : (
          !state.error && <EmptyState icon={<MessagesSquare />}>{connected ? t('notOpen.empty') : t('home.notConnected')}</EmptyState>
        ))}
    </MenuFrame>
  );
}

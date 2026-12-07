// MobileOpsClient factory and live agent-transition notification dispatcher.
import type { MutableRefObject } from 'react';
import { t } from '../i18n/index.ts';
import { permissionHintOf } from '../model/approvals.ts';
import {
  displayAgentName,
  normalizeAgentStatus,
  parseChatState,
  parseHubLayout,
  sessionMuted,
  type AgentStatus,
  type HubChatState,
  type HubMachineState,
  type HubTerminalRecord,
} from '../model/workspaces.ts';
import { MobileOpsClient, NO_CORE } from '../ops/index.ts';
import { sessionNotificationTag, showLocalNotification } from '../push/localNotify.ts';
import { sessionKey, useMobileStore } from '../state/mobileStore.ts';
import type { MobileNamespaceStore } from '../storage/index.ts';
import type { PendingApprovalProbe } from './approvalProbe.ts';
import { activeNamespace, persistUncertainActions } from './helpers.ts';
import { basePage } from './nav.ts';

export interface AgentTransitionInput {
  readonly kind: 'blocked' | 'done';
  readonly source: 'chat' | 'terminal';
  readonly machineId: string;
  readonly chatId?: string;
  readonly terminal?: string;
  readonly agent: string;
  readonly title: string;
}

/** What tells the transitions the phone did not hear live: the statuses it
 * knows, whether the live alerts are on, and how a transition is told. */
export interface AgentStatusDeps {
  readonly initialSyncDoneRef: MutableRefObject<boolean>;
  readonly knownAgentStatusRef: MutableRefObject<Map<string, AgentStatus>>;
  readonly notifyTransitionRef: MutableRefObject<(input: AgentTransitionInput) => void>;
}

/** Records an agent's status read from the Hub (a snapshot, not a live
 * event); once the live alerts are on, a change to blocked or done from the
 * status the phone knew is told: the phone missed it. */
export function noteAgentStatus(deps: AgentStatusDeps, key: string, next: AgentStatus, input: Omit<AgentTransitionInput, 'kind'>): void {
  const prev = deps.knownAgentStatusRef.current.get(key);
  deps.knownAgentStatusRef.current.set(key, next);
  if (deps.initialSyncDoneRef.current && prev !== undefined && prev !== next && (next === 'blocked' || next === 'done')) {
    deps.notifyTransitionRef.current({ kind: next, ...input });
  }
}

/** Records the statuses of the agents of a machine's terminal records. */
export function noteTerminalAgents(deps: AgentStatusDeps, machineId: string, records: readonly HubTerminalRecord[]): void {
  for (const rec of records) {
    if (typeof rec.agent !== 'string' || !rec.agent) continue;
    noteAgentStatus(deps, `term:${machineId}:${rec.address}`, normalizeAgentStatus(rec.agent_status), {
      source: 'terminal',
      machineId,
      terminal: rec.address,
      agent: rec.agent,
      title: rec.title || rec.address,
    });
  }
}

export interface OpsClientFactoryDeps extends AgentStatusDeps {
  readonly storage: MobileNamespaceStore;
  readonly opsRef: MutableRefObject<MobileOpsClient | null>;
  readonly approvalProbe: PendingApprovalProbe;
  readonly layoutReloadTimersRef: MutableRefObject<Map<string, ReturnType<typeof setTimeout>>>;
  readonly syncMachineRef: MutableRefObject<(machineId: string) => void>;
  /** Reads a machine's layout again soon: an event told of a session the
   * phone does not know there (useHubSync.ts layoutStale). */
  readonly layoutStaleRef: MutableRefObject<(machineId: string) => void>;
  /** The machines whose terminal agents the phone keeps as it knew them,
   * unconfirmed: read again when the app comes back to the front
   * (useHubSync.ts refreshLayouts) or connects again. */
  readonly unconfirmedMachinesRef: MutableRefObject<Set<string>>;
  /** Told what the Hub ended while the session goes on (`session.notice`). */
  readonly noticeRef: MutableRefObject<(notice: Record<string, unknown>) => void>;
}

/** Dispatches an in-app live banner and system/SW local notification when an
 * agent transitions to `blocked` or `done` while not currently viewed. */
export function dispatchAgentTransitionNotification(
  input: AgentTransitionInput,
  bannerTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>,
): void {
  const state = useMobileStore.getState();
  const visible = typeof document === 'undefined' || document.visibilityState === 'visible';
  const shown = basePage(state.nav);
  const viewingTarget =
    visible &&
    ((input.source === 'chat' && shown.page === 'chat' && shown.machineId === input.machineId && shown.chatId === input.chatId) ||
      (input.source === 'terminal' &&
        shown.page === 'terminal' &&
        shown.machineId === input.machineId &&
        shown.terminal === input.terminal));
  if (viewingTarget) return;
  // A session muted in its layout tells nothing, as in the desktop app.
  if (sessionMuted(state.layouts[input.machineId], input)) return;

  const agentLabel = displayAgentName(input.agent);
  const machineLabel = state.machines.find((m) => m.id === input.machineId)?.label ?? input.machineId;
  const titleText = input.kind === 'blocked' ? t('banner.blocked', { agent: agentLabel }) : t('banner.done', { agent: agentLabel });
  const subtitleText = input.title ? `${machineLabel} · ${input.title}` : machineLabel;

  if (bannerTimerRef.current) clearTimeout(bannerTimerRef.current);
  state.setLiveBanner({
    id: `${input.source}:${input.machineId}:${input.chatId ?? input.terminal ?? ''}:${Date.now()}`,
    kind: input.kind,
    source: input.source,
    agentLabel,
    title: titleText,
    subtitle: subtitleText,
    machineId: input.machineId,
    chatId: input.chatId,
    terminal: input.terminal,
  });
  if (input.kind === 'done') {
    bannerTimerRef.current = setTimeout(() => {
      useMobileStore.getState().setLiveBanner(null);
    }, 8_000);
  }

  if (state.activeHubId) {
    void showLocalNotification({
      title: titleText,
      body: subtitleText,
      // The Hub's lock-screen notification of the session carries the same
      // tag: a page still running hidden never shows both.
      tag: sessionNotificationTag({
        hubId: state.activeHubId,
        source: input.source,
        machineId: input.machineId,
        ...(input.chatId !== undefined ? { chatId: input.chatId } : {}),
        ...(input.terminal !== undefined ? { terminal: input.terminal } : {}),
      }),
      hubId: state.activeHubId,
      machineId: input.machineId,
      chatId: input.chatId,
      terminal: input.terminal,
    });
  }
}

/** Creates the stable MobileOpsClient wiring Hub push events into the Zustand store (a terminal's
 * output is its view's: terminal/link.ts). */
export function createMobileOpsClient(deps: OpsClientFactoryDeps): MobileOpsClient {
  return new MobileOpsClient({
    onUncertainChange(items) {
      const store = useMobileStore.getState();
      store.setUncertainActions(items);
      const ns = activeNamespace(store);
      if (ns) {
        persistUncertainActions(deps.storage, ns.accountId, ns.hubId, items);
      }
    },
    onEvent(ev) {
      const store = useMobileStore.getState();

      if (ev.event === 'session.notice') {
        deps.noticeRef.current(ev.data);
        return;
      }

      // Passive `/ws` plugin notifications for `terminals` layout changes (`t: 'doc' | 'changed'`).
      const rawEv = ev as {
        readonly event: string;
        readonly plugin?: unknown;
        readonly machineId?: unknown;
        readonly m?: unknown;
        readonly data: Readonly<Record<string, unknown>>;
      };
      const plugin =
        typeof ev.data.plugin === 'string'
          ? ev.data.plugin
          : typeof rawEv.plugin === 'string'
            ? rawEv.plugin
            : rawEv.event === 'terminals'
              ? 'terminals'
              : '';
      if (plugin === 'terminals') {
        const machineId =
          typeof ev.data.machineId === 'string'
            ? ev.data.machineId
            : typeof ev.data.m === 'string'
              ? ev.data.m
              : typeof rawEv.machineId === 'string'
                ? rawEv.machineId
                : typeof rawEv.m === 'string'
                  ? rawEv.m
                  : '';
        const payload = ev.data.data && typeof ev.data.data === 'object' ? (ev.data.data as Record<string, unknown>) : ev.data;
        if (machineId && (payload.t === 'doc' || payload.t === 'changed')) {
          deps.layoutStaleRef.current(machineId);
        }
        return;
      }

      if (ev.event === 'machines.update') {
        // A machine with no terminal core whose core the Hub is connected to
        // now (someone started one): its layout is read again.
        const coreBack = (m: HubMachineState) => {
          if (m.status === 'ready' && m.hc?.state === 'ready' && store.coreless[m.id]) deps.layoutStaleRef.current(m.id);
        };
        if (ev.data.full === true && Array.isArray(ev.data.list)) {
          const list = ev.data.list as HubMachineState[];
          store.setMachines(list);
          for (const m of list) {
            if (m.status === 'ready') deps.syncMachineRef.current(m.id);
            coreBack(m);
          }
        } else if (ev.data.state && typeof ev.data.state === 'object') {
          const st = ev.data.state as HubMachineState;
          if (typeof st.id === 'string' && st.id) {
            store.upsertMachine(st);
            if (st.status === 'ready') deps.syncMachineRef.current(st.id);
            coreBack(st);
          }
        }
        return;
      }

      if (ev.event === 'inbox.update') {
        const machineId = typeof ev.data.machineId === 'string' ? ev.data.machineId : '';
        if (!machineId || !Array.isArray(ev.data.states)) return;
        const parsed = (ev.data.states as unknown[]).map(parseChatState).filter((s): s is HubChatState => s !== null);
        // A chat the phone did not know: one may have opened in a pane.
        const known = store.chatStates[machineId] ?? {};
        if (parsed.some((st) => !known[st.id] && st.state !== 'deleted' && !st.archived)) deps.layoutStaleRef.current(machineId);
        store.applyMachineChatStates(machineId, parsed, ev.data.full === true);

        for (const st of parsed) {
          const key = `chat:${machineId}:${st.id}`;
          if (st.state === 'deleted' || st.archived) {
            deps.knownAgentStatusRef.current.delete(key);
            continue;
          }
          const nextStatus = normalizeAgentStatus(st.status, st.state, st.unread);
          const prevStatus = deps.knownAgentStatusRef.current.get(key);
          deps.knownAgentStatusRef.current.set(key, nextStatus);
          if (nextStatus !== 'blocked') {
            store.setPendingApproval(machineId, st.id, null);
            deps.approvalProbe.settled(machineId, st.id);
          } else {
            deps.approvalProbe.probe(machineId, st.id, st.seq);
          }
          if (deps.initialSyncDoneRef.current && (nextStatus === 'blocked' || nextStatus === 'done') && prevStatus !== nextStatus) {
            deps.notifyTransitionRef.current({
              kind: nextStatus,
              source: 'chat',
              machineId,
              chatId: st.id,
              agent: st.kind,
              title: st.title,
            });
          }
        }
        return;
      }

      if (ev.event === 'agent.update') {
        const machineId = typeof ev.data.machineId === 'string' ? ev.data.machineId : '';
        const terminal = typeof ev.data.terminal === 'string' ? ev.data.terminal : '';
        if (!machineId || !terminal) return;
        const agent = typeof ev.data.agent === 'string' ? ev.data.agent : null;
        // No agent, as a Hub of an earlier release says it also when it only
        // stopped observing the machine (no page followed it for a while):
        // without agent_left the agent stays as the phone knew it, and its
        // machine is read again when the app comes back to the front or
        // connects again.
        if (!agent && ev.data.agent_left !== true) {
          if (store.terminalRecords[machineId]?.[terminal]?.agent) deps.unconfirmedMachinesRef.current.add(machineId);
          return;
        }
        const agentStatus = typeof ev.data.agent_status === 'string' ? ev.data.agent_status : null;
        const agentStatusMs = typeof ev.data.agent_status_ms === 'number' ? ev.data.agent_status_ms : null;
        const title = typeof ev.data.title === 'string' ? ev.data.title : undefined;
        // An agent in a terminal the phone did not know of: a pane opened.
        const inLayout = (store.layouts[machineId] ?? []).some((ws) => ws.terminals.includes(terminal));
        if (!inLayout && !store.terminalRecords[machineId]?.[terminal]) deps.layoutStaleRef.current(machineId);
        store.applyTerminalAgentUpdate(machineId, terminal, { agent, agent_status: agentStatus, agent_status_ms: agentStatusMs, title });

        const key = `term:${machineId}:${terminal}`;
        const nextStatus = agent ? normalizeAgentStatus(agentStatus) : 'idle';
        const prevStatus = deps.knownAgentStatusRef.current.get(key);
        deps.knownAgentStatusRef.current.set(key, nextStatus);
        if (deps.initialSyncDoneRef.current && agent && (nextStatus === 'blocked' || nextStatus === 'done') && prevStatus !== nextStatus) {
          deps.notifyTransitionRef.current({
            kind: nextStatus,
            source: 'terminal',
            machineId,
            terminal,
            agent,
            title: title || terminal,
          });
        }
        return;
      }

      if (ev.event === 'terminal.update') {
        const machineId = typeof ev.data.machineId === 'string' ? ev.data.machineId : '';
        const msg = ev.data.msg as Record<string, unknown> | undefined;
        if (!machineId || !msg) return;
        store.applyMachineTerminalMsg(machineId, msg);
        // Whether a terminal core runs, as the Hub tells a machine the phone
        // follows: none (no_core, told to the phone's passive reads), or one
        // it connected to, whose layout is read again.
        if (msg.t === 'backend') {
          if (msg.state === 'error' && msg.code === NO_CORE) store.setMachineCore(machineId, false);
          else if (msg.state === 'ready' && store.coreless[machineId]) {
            store.setMachineCore(machineId, true);
            deps.layoutStaleRef.current(machineId);
          }
        }
        // A machine's terminals read anew (following it, or reading its
        // layout): its agents' statuses, a change the phone missed told.
        if (msg.t === 'snapshot' && Array.isArray(msg.terminals)) {
          noteTerminalAgents(deps, machineId, msg.terminals as HubTerminalRecord[]);
        }
        if (msg.t === 'doc' || msg.t === 'changed') {
          deps.layoutStaleRef.current(machineId);
        }
        // Re-fetch layout document whenever desktop edits workspaces or tabs.
        if (msg.t === 'event' && msg.type === 'doc') {
          const docData = msg.data as { name?: unknown } | undefined;
          if (docData?.name === 'layout') {
            const prevTimer = deps.layoutReloadTimersRef.current.get(machineId);
            if (prevTimer) clearTimeout(prevTimer);
            deps.layoutReloadTimersRef.current.set(
              machineId,
              setTimeout(() => {
                deps.layoutReloadTimersRef.current.delete(machineId);
                if (!deps.opsRef.current?.connected) return;
                void deps.opsRef.current
                  .getLayout(machineId)
                  .promise.then((reply) => {
                    const st = useMobileStore.getState();
                    if (reply.ok) {
                      st.setMachineCore(machineId, true);
                      st.setMachineLayout(machineId, parseHubLayout(reply.result));
                    } else if (reply.error === NO_CORE) {
                      st.setMachineCore(machineId, false);
                      st.setMachineLayout(machineId, []);
                    }
                  })
                  .catch(() => {});
              }, 250),
            );
          }
        }
        return;
      }

      // The permissions of the chats the phone is attached to: what the
      // inbox's quick approval answers.
      if (ev.event === 'chat.event' && typeof ev.data.chatId === 'string' && ev.data.ev && typeof ev.data.ev === 'object') {
        const machineId = typeof ev.data.machineId === 'string' ? ev.data.machineId : '';
        if (!machineId) return;
        const rawEv = ev.data.ev as Record<string, unknown>;
        const hint = permissionHintOf(rawEv);
        if (hint) store.setPendingApproval(machineId, ev.data.chatId, hint);
        else if (rawEv.t === 'permission_done') {
          const cur = store.pendingApprovals[sessionKey(machineId, ev.data.chatId)];
          if (!cur || cur.approvalId === rawEv.id) store.setPendingApproval(machineId, ev.data.chatId, null);
        }
      }
    },
  });
}

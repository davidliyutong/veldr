// MobileOpsClient factory and live agent-transition notification dispatcher.
import type { MutableRefObject } from 'react';
import { t } from '../i18n/index.ts';
import { summarizeToolCall } from '../model/chatTimeline.ts';
import {
  displayAgentName,
  normalizeAgentStatus,
  parseChatState,
  parseHubLayout,
  type AgentStatus,
  type HubChatState,
  type HubMachineState,
} from '../model/workspaces.ts';
import { MobileOpsClient } from '../ops/index.ts';
import { showLocalNotification } from '../push/localNotify.ts';
import { sessionKey, useMobileStore } from '../state/mobileStore.ts';
import type { MobileNamespaceStore } from '../storage/index.ts';
import { VtScreen } from '../terminal/vtScreen.ts';
import { activeNamespace, persistUncertainActions } from './helpers.ts';

export interface AgentTransitionInput {
  readonly kind: 'blocked' | 'done';
  readonly source: 'chat' | 'terminal';
  readonly machineId: string;
  readonly chatId?: string;
  readonly terminal?: string;
  readonly agent: string;
  readonly title: string;
}

export interface OpsClientFactoryDeps {
  readonly storage: MobileNamespaceStore;
  readonly opsRef: MutableRefObject<MobileOpsClient | null>;
  readonly vtScreensRef: MutableRefObject<Map<string, VtScreen>>;
  readonly layoutReloadTimersRef: MutableRefObject<Map<string, ReturnType<typeof setTimeout>>>;
  readonly initialSyncDoneRef: MutableRefObject<boolean>;
  readonly knownAgentStatusRef: MutableRefObject<Map<string, AgentStatus>>;
  readonly lastSeenSentRef: MutableRefObject<Map<string, number>>;
  readonly syncMachineRef: MutableRefObject<(machineId: string) => void>;
  readonly notifyTransitionRef: MutableRefObject<(input: AgentTransitionInput) => void>;
}

/** Dispatches an in-app live banner and system/SW local notification when an
 * agent transitions to `blocked` or `done` while not currently viewed. */
export function dispatchAgentTransitionNotification(
  input: AgentTransitionInput,
  bannerTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>,
): void {
  const state = useMobileStore.getState();
  const visible = typeof document === 'undefined' || document.visibilityState === 'visible';
  const viewingTarget =
    visible &&
    ((input.source === 'chat' &&
      state.tab === 'chat' &&
      state.selectedChatMachineId === input.machineId &&
      state.selectedChatId === input.chatId) ||
      (input.source === 'terminal' &&
        state.tab === 'terminal' &&
        state.selectedTerminalMachineId === input.machineId &&
        state.selectedTerminalId === input.terminal));
  if (viewingTarget) return;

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
      tag: `${state.activeHubId}:${input.source}:${input.machineId}:${input.chatId ?? input.terminal ?? ''}:${input.kind}`,
      hubId: state.activeHubId,
      machineId: input.machineId,
      chatId: input.chatId,
      terminal: input.terminal,
    });
  }
}

/** Creates the stable MobileOpsClient wiring Hub push events into the Zustand store and VT screens. */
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

      if (ev.event === 'machines.update') {
        if (ev.data.full === true && Array.isArray(ev.data.list)) {
          const list = ev.data.list as HubMachineState[];
          store.setMachines(list);
          for (const m of list) {
            if (m.status === 'ready') deps.syncMachineRef.current(m.id);
          }
        } else if (ev.data.state && typeof ev.data.state === 'object') {
          const st = ev.data.state as HubMachineState;
          if (typeof st.id === 'string' && st.id) {
            store.upsertMachine(st);
            if (st.status === 'ready') deps.syncMachineRef.current(st.id);
          }
        }
        return;
      }

      if (ev.event === 'inbox.update') {
        const machineId = typeof ev.data.machineId === 'string' ? ev.data.machineId : '';
        if (!machineId || !Array.isArray(ev.data.states)) return;
        const parsed = (ev.data.states as unknown[]).map(parseChatState).filter((s): s is HubChatState => s !== null);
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
        const agentStatus = typeof ev.data.agent_status === 'string' ? ev.data.agent_status : null;
        const title = typeof ev.data.title === 'string' ? ev.data.title : undefined;
        store.applyTerminalAgentUpdate(machineId, terminal, { agent, agent_status: agentStatus, title });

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
                    if (reply.ok) useMobileStore.getState().setMachineLayout(machineId, parseHubLayout(reply.result));
                  })
                  .catch(() => {});
              }, 250),
            );
          }
        }
        return;
      }

      if (ev.event === 'terminal.output' && typeof ev.data.terminal === 'string' && typeof ev.data.chunk === 'string') {
        const machineId = typeof ev.data.machineId === 'string' ? ev.data.machineId : (store.selectedTerminalMachineId ?? 'local');
        const key = sessionKey(machineId, ev.data.terminal);
        let screen = deps.vtScreensRef.current.get(key);
        if (!screen) {
          const meta = store.terminalViews[key];
          screen = new VtScreen(meta?.cols ?? 80, meta?.rows ?? 24, 400);
          deps.vtScreensRef.current.set(key, screen);
        }
        screen.write(ev.data.chunk);
        store.setTerminalViewMeta(machineId, ev.data.terminal, { bumpVersion: true });
        // Preserve legacy pane output for tests that inspect `terminals`.
        store.appendTerminalOutput(ev.data.terminal, ev.data.chunk);
        return;
      }

      if (ev.event === 'terminal.resize' && typeof ev.data.terminal === 'string') {
        const machineId = typeof ev.data.machineId === 'string' ? ev.data.machineId : (store.selectedTerminalMachineId ?? 'local');
        const cols = typeof ev.data.cols === 'number' ? ev.data.cols : 80;
        const rows = typeof ev.data.rows === 'number' ? ev.data.rows : 24;
        const key = sessionKey(machineId, ev.data.terminal);
        const screen = deps.vtScreensRef.current.get(key);
        if (screen) screen.resize(cols, rows);
        store.setTerminalViewMeta(machineId, ev.data.terminal, { cols, rows, bumpVersion: true });
        return;
      }

      if (ev.event === 'chat.event' && typeof ev.data.chatId === 'string' && ev.data.ev && typeof ev.data.ev === 'object') {
        const machineId = typeof ev.data.machineId === 'string' ? ev.data.machineId : (store.selectedChatMachineId ?? 'local');
        const chatId = ev.data.chatId;
        const rawEv = ev.data.ev as Record<string, unknown>;
        store.applyChatTimelineEvent(machineId, chatId, rawEv);

        if (rawEv.t === 'permission' && typeof rawEv.id === 'string') {
          const summary = summarizeToolCall(rawEv.toolCall);
          store.setPendingApproval(machineId, chatId, {
            approvalId: rawEv.id,
            title: summary.title,
            detail: summary.detail,
          });
        } else if (rawEv.t === 'permission_done') {
          store.setPendingApproval(machineId, chatId, null);
        }

        // Mark seen automatically while the user is actively viewing this chat.
        const seq = typeof rawEv.seq === 'number' ? rawEv.seq : 0;
        const cur = useMobileStore.getState();
        if (
          seq > 0 &&
          cur.tab === 'chat' &&
          cur.selectedChatId === chatId &&
          cur.selectedChatMachineId === machineId &&
          (typeof document === 'undefined' || document.visibilityState === 'visible')
        ) {
          const k = sessionKey(machineId, chatId);
          const sent = deps.lastSeenSentRef.current.get(k) ?? 0;
          if (seq > sent) {
            deps.lastSeenSentRef.current.set(k, seq);
            try {
              void deps.opsRef.current?.markInboxSeen(machineId, chatId, seq).promise.catch(() => {});
            } catch {
              // ignore if queue is full
            }
          }
        }
        return;
      }

      // Legacy fallback when tests emit `chat.message` directly without `chat.event`.
      if (ev.event === 'chat.message' && typeof ev.data.chatId === 'string' && typeof ev.data.text === 'string') {
        const machineId = typeof ev.data.machineId === 'string' ? ev.data.machineId : '';
        if (!machineId) {
          store.appendChatMessage({
            id: `msg_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
            chatId: ev.data.chatId,
            role: 'agent',
            text: ev.data.text,
            timestamp: Date.now(),
          });
        }
      }
    },
  });
}

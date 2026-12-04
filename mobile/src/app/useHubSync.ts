// Hook managing Hub machine/layout/terminal/chat sync and live session subscriptions.
import { useCallback, useEffect, type MutableRefObject } from 'react';
import { t } from '../i18n/index.ts';
import {
  normalizeAgentStatus,
  parseChatState,
  parseChatStatesSnapshot,
  parseHubLayout,
  type AgentStatus,
  type HubChatState,
  type HubMachineState,
  type HubTerminalRecord,
} from '../model/workspaces.ts';
import { BoundedQueueFullError, type MobileOpsClient } from '../ops/index.ts';
import { sessionKey, useMobileStore } from '../state/mobileStore.ts';
import { VtScreen } from '../terminal/vtScreen.ts';

export interface UseHubSyncDeps {
  readonly opsRef: MutableRefObject<MobileOpsClient | null>;
  readonly syncedMachinesRef: MutableRefObject<Set<string>>;
  readonly initialSyncDoneRef: MutableRefObject<boolean>;
  readonly knownAgentStatusRef: MutableRefObject<Map<string, AgentStatus>>;
  readonly lastSeenSentRef: MutableRefObject<Map<string, number>>;
  readonly vtScreensRef: MutableRefObject<Map<string, VtScreen>>;
  readonly activeSubChatRef: MutableRefObject<{ machineId: string; chatId: string } | null>;
  readonly activeSubTermRef: MutableRefObject<{ machineId: string; terminal: string } | null>;
  readonly syncMachineRef: MutableRefObject<(machineId: string) => void>;
  readonly setQueueError: (err: string | null) => void;
}

export function useHubSync({
  opsRef,
  syncedMachinesRef,
  initialSyncDoneRef,
  knownAgentStatusRef,
  lastSeenSentRef,
  vtScreensRef,
  activeSubChatRef,
  activeSubTermRef,
  syncMachineRef,
  setQueueError,
}: UseHubSyncDeps) {
  const setSyncing = useMobileStore((s) => s.setSyncing);
  const setMachines = useMobileStore((s) => s.setMachines);
  const setMachineLayout = useMobileStore((s) => s.setMachineLayout);
  const setMachineTerminals = useMobileStore((s) => s.setMachineTerminals);
  const setAllChatStates = useMobileStore((s) => s.setAllChatStates);
  const applyMachineChatStates = useMobileStore((s) => s.applyMachineChatStates);
  const selectWorkspace = useMobileStore((s) => s.selectWorkspace);
  const markInboxSeenLocal = useMobileStore((s) => s.markInboxSeenLocal);
  const setLiveBanner = useMobileStore((s) => s.setLiveBanner);
  const selectChat = useMobileStore((s) => s.selectChat);
  const setTab = useMobileStore((s) => s.setTab);
  const resetChatTimeline = useMobileStore((s) => s.resetChatTimeline);
  const applyChatTimelineEvent = useMobileStore((s) => s.applyChatTimelineEvent);
  const selectTerminal = useMobileStore((s) => s.selectTerminal);
  const setTerminalViewMeta = useMobileStore((s) => s.setTerminalViewMeta);

  // Sync a single ready machine's layout, terminals, and chats.
  const syncMachine = useCallback(
    (machineId: string, force = false) => {
      const ops = opsRef.current;
      if (!ops?.connected) return;
      if (!force && syncedMachinesRef.current.has(machineId)) return;
      syncedMachinesRef.current.add(machineId);

      void ops
        .getLayout(machineId)
        .promise.then((reply) => {
          if (reply.ok) setMachineLayout(machineId, parseHubLayout(reply.result));
        })
        .catch(() => {});

      void ops
        .listTerminals(machineId)
        .promise.then((reply) => {
          if (!reply.ok) return;
          const res = reply.result as { terminals?: unknown } | unknown[] | undefined;
          const list = Array.isArray(res)
            ? (res as HubTerminalRecord[])
            : Array.isArray(res?.terminals)
              ? (res.terminals as HubTerminalRecord[])
              : [];
          setMachineTerminals(machineId, list);
          for (const rec of list) {
            if (typeof rec.agent === 'string' && rec.agent) {
              knownAgentStatusRef.current.set(`term:${machineId}:${rec.address}`, normalizeAgentStatus(rec.agent_status));
            }
          }
        })
        .catch(() => {});

      void ops
        .listChats(machineId)
        .promise.then((reply) => {
          if (!reply.ok) return;
          const res = reply.result as { chats?: unknown } | undefined;
          if (!Array.isArray(res?.chats)) return;
          const parsed = (res.chats as unknown[]).map(parseChatState).filter((s): s is HubChatState => s !== null);
          applyMachineChatStates(machineId, parsed, false);
          for (const st of parsed) {
            if (st.state !== 'deleted' && !st.archived) {
              knownAgentStatusRef.current.set(`chat:${machineId}:${st.id}`, normalizeAgentStatus(st.status, st.state, st.unread));
            }
          }
        })
        .catch(() => {});
    },
    [opsRef, syncedMachinesRef, knownAgentStatusRef, setMachineLayout, setMachineTerminals, applyMachineChatStates],
  );

  useEffect(() => {
    syncMachineRef.current = (m) => syncMachine(m, false);
  }, [syncMachine, syncMachineRef]);

  const syncAllHubData = useCallback(
    async (isRefresh = false) => {
      const ops = opsRef.current;
      if (!ops?.connected) return;
      if (isRefresh) {
        syncedMachinesRef.current.clear();
      } else {
        syncedMachinesRef.current.clear();
        initialSyncDoneRef.current = false;
        knownAgentStatusRef.current.clear();
      }
      setSyncing(true);
      try {
        const [, machinesReply, inboxReply] = await Promise.all([
          ops.subscribeInbox().promise.catch(() => null),
          ops.listMachines().promise.catch(() => null),
          ops.listInbox().promise.catch(() => null),
        ]);

        if (inboxReply?.ok) {
          const snapshot = parseChatStatesSnapshot(inboxReply.result);
          setAllChatStates(snapshot);
          for (const [mId, byId] of Object.entries(snapshot)) {
            for (const st of Object.values(byId)) {
              if (st.state !== 'deleted' && !st.archived) {
                knownAgentStatusRef.current.set(`chat:${mId}:${st.id}`, normalizeAgentStatus(st.status, st.state, st.unread));
              }
            }
          }
        }

        if (machinesReply?.ok && Array.isArray(machinesReply.result)) {
          const list = machinesReply.result as HubMachineState[];
          setMachines(list);
          for (const m of list) {
            if (m.status === 'ready') syncMachine(m.id, true);
          }
        }
      } finally {
        setSyncing(false);
        // Allow initial snapshot messages to settle before enabling live transition alerts.
        setTimeout(() => {
          initialSyncDoneRef.current = true;
        }, 1_000);
      }
    },
    [opsRef, syncedMachinesRef, initialSyncDoneRef, knownAgentStatusRef, setSyncing, setAllChatStates, setMachines, syncMachine],
  );

  const openChatSession = useCallback(
    (
      machineId: string,
      chatId: string,
      opts?: { readonly workspaceKey?: string; readonly title?: string; readonly agentKind?: string; readonly forceResubscribe?: boolean },
    ) => {
      if (opts?.workspaceKey) selectWorkspace(opts.workspaceKey);
      const prev = activeSubChatRef.current;
      const sameSub = prev && prev.machineId === machineId && prev.chatId === chatId;
      if (prev && !sameSub && opsRef.current?.connected) {
        try {
          void opsRef.current.unsubscribeChat(prev.machineId, prev.chatId).promise.catch(() => {});
        } catch {
          // ignore
        }
      }

      const existingState = useMobileStore.getState().chatStates[machineId]?.[chatId];
      selectChat(chatId, machineId);
      setTab('chat');
      setLiveBanner(null);
      setQueueError(null);

      if (!opsRef.current?.connected) return;
      const key = sessionKey(machineId, chatId);
      if (sameSub && !opts?.forceResubscribe && useMobileStore.getState().chatTimelines[key]) {
        const seq = useMobileStore.getState().chatTimelines[key]?.maxSeq ?? existingState?.seq ?? 0;
        if (seq > (lastSeenSentRef.current.get(key) ?? 0)) {
          lastSeenSentRef.current.set(key, seq);
          try {
            void opsRef.current.markInboxSeen(machineId, chatId, seq).promise.catch(() => {});
          } catch {
            // ignore
          }
        }
        return;
      }

      activeSubChatRef.current = { machineId, chatId };
      resetChatTimeline(machineId, chatId, {
        title: opts?.title ?? existingState?.title,
        agentKind: opts?.agentKind ?? existingState?.kind,
      });

      try {
        void opsRef.current
          .subscribeChat(machineId, chatId, { from: 0, tail: 200 })
          .promise.then((reply) => {
            if (!reply.ok) {
              setQueueError(reply.error ?? 'chat_attach_failed');
              return;
            }
            const res = reply.result as { chat?: Record<string, unknown> } | undefined;
            if (res?.chat) {
              applyChatTimelineEvent(machineId, chatId, { t: 'info', chat: res.chat });
              const seq = typeof res.chat.seq === 'number' ? res.chat.seq : 0;
              if (seq > 0) {
                lastSeenSentRef.current.set(key, seq);
                try {
                  void opsRef.current?.markInboxSeen(machineId, chatId, seq).promise.catch(() => {});
                } catch {
                  // ignore
                }
              }
            }
          })
          .catch(() => {});
      } catch (err) {
        setQueueError(err instanceof BoundedQueueFullError ? t('chat.queueFull') : String(err));
      }
    },
    [
      opsRef,
      activeSubChatRef,
      lastSeenSentRef,
      selectWorkspace,
      selectChat,
      setTab,
      setLiveBanner,
      setQueueError,
      resetChatTimeline,
      applyChatTimelineEvent,
    ],
  );

  const openTerminalSession = useCallback(
    (machineId: string, terminal: string, opts?: { readonly workspaceKey?: string; readonly forceResubscribe?: boolean }) => {
      if (opts?.workspaceKey) selectWorkspace(opts.workspaceKey);
      const prev = activeSubTermRef.current;
      const sameSub = prev && prev.machineId === machineId && prev.terminal === terminal;
      if (prev && !sameSub && opsRef.current?.connected) {
        try {
          void opsRef.current.unsubscribeTerminal(prev.machineId, prev.terminal).promise.catch(() => {});
        } catch {
          // ignore
        }
      }

      selectTerminal(terminal, machineId);
      setTab('terminal');
      setLiveBanner(null);
      setQueueError(null);

      if (!opsRef.current?.connected) return;
      const key = sessionKey(machineId, terminal);
      if (sameSub && !opts?.forceResubscribe && vtScreensRef.current.has(key)) {
        try {
          void opsRef.current.focusTerminal(machineId, terminal, true).promise.catch(() => {});
        } catch {
          // ignore
        }
        markInboxSeenLocal(`term:${machineId}:${terminal}`);
        return;
      }

      activeSubTermRef.current = { machineId, terminal };

      // Preserve the terminal's existing size so desktop TUIs do not reflow unexpectedly.
      const rec = useMobileStore.getState().terminalRecords[machineId]?.[terminal];
      const cols = typeof rec?.cols === 'number' && rec.cols > 0 ? rec.cols : 80;
      const rows = typeof rec?.rows === 'number' && rec.rows > 0 ? rec.rows : 24;
      vtScreensRef.current.set(key, new VtScreen(cols, rows, 400));
      setTerminalViewMeta(machineId, terminal, { cols, rows, subscribed: false, bumpVersion: true });

      try {
        void opsRef.current
          .subscribeTerminal(machineId, terminal, { cols, rows, history: 500 })
          .promise.then((reply) => {
            if (!reply.ok) {
              setQueueError(reply.error ?? 'terminal_attach_failed');
              return;
            }
            const res = reply.result as { cols?: number; rows?: number } | undefined;
            const actualCols = typeof res?.cols === 'number' && res.cols > 0 ? res.cols : cols;
            const actualRows = typeof res?.rows === 'number' && res.rows > 0 ? res.rows : rows;
            const screen = vtScreensRef.current.get(key);
            if (screen && (actualCols !== screen.cols || actualRows !== screen.rows)) {
              screen.resize(actualCols, actualRows);
            }
            setTerminalViewMeta(machineId, terminal, {
              cols: actualCols,
              rows: actualRows,
              subscribed: true,
              bumpVersion: true,
            });
            markInboxSeenLocal(`term:${machineId}:${terminal}`);
          })
          .catch(() => {});
      } catch (err) {
        setQueueError(err instanceof BoundedQueueFullError ? t('terminal.queueFull') : String(err));
      }
    },
    [
      opsRef,
      activeSubTermRef,
      vtScreensRef,
      selectWorkspace,
      selectTerminal,
      setTab,
      setLiveBanner,
      setQueueError,
      setTerminalViewMeta,
      markInboxSeenLocal,
    ],
  );

  return { syncAllHubData, openChatSession, openTerminalSession };
}

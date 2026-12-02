import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bell, FolderGit2, MessageSquare, Moon, Server, ShieldCheck, Sun, Terminal as TerminalIcon, X } from 'lucide-react';
import {
  CloudApiError,
  CloudPairingStage,
  DirectPairingError,
  DirectPairingErrorCode,
  MobileCloudClient,
  PairingInputKind,
  claimQrPairing,
  finalizeConfirmedPairing,
  pairWithOffer,
  readPairingInput,
  waitForPairingConfirmation,
  type CloudDirectoryHub,
  type CloudServerInfo,
  type CloudUser,
  type ConnectWss,
} from './auth/index.ts';
import { APP_NAME } from './brand.ts';
import { loadMobileRuntimeConfig, validateCloudUrl, type MobileRuntimeConfig } from './config.ts';
import { t, type Locale } from './i18n/index.ts';
import { summarizeToolCall } from './model/chatTimeline.ts';
import {
  buildAttentionInbox,
  buildWorkspaces,
  displayAgentName,
  normalizeAgentStatus,
  parseChatState,
  parseChatStatesSnapshot,
  parseHubLayout,
  terminalDisplayName,
  type AgentStatus,
  type HubChatState,
  type HubMachineState,
  type HubTerminalRecord,
  type WorkspaceAgentItem,
} from './model/workspaces.ts';
import { BoundedQueueFullError, HubOpsLink, MobileActionUncertainError, MobileOpsClient } from './ops/index.ts';
import {
  getNotificationPermission,
  requestLocalNotificationPermission,
  showLocalNotification,
  updateAppBadge,
  type LocalNotificationPermission,
} from './push/localNotify.ts';
import { subscribeWebPush, unsubscribeWebPush } from './push/index.ts';
import { sessionKey, useMobileStore, type AttentionInboxItem } from './state/mobileStore.ts';
import { LOCAL_ACCOUNT_ID, MobileNamespaceStore, type HubPairingRecord } from './storage/index.ts';
import { VtScreen } from './terminal/vtScreen.ts';
import {
  connectBrowserWebRtcTransport,
  connectBrowserWssTransport,
  openMobileHublinkSession,
  type MobileHublinkSession,
  type Transport,
} from './transport/index.ts';
import { ChatView } from './ui/ChatView.tsx';
import { HubsView, type PairingProgress } from './ui/HubsView.tsx';
import { InboxView } from './ui/InboxView.tsx';
import { TerminalView } from './ui/TerminalView.tsx';
import { UncertainBanner } from './ui/UncertainBanner.tsx';
import { WorkspacesView } from './ui/WorkspacesView.tsx';

export interface MobileAppProps {
  /**
   * Injected Cloud API client, or `null` to run in direct WSS-only mode (Cloud disabled).
   * When omitted (`undefined`), `App` resolves the Cloud URL via `loadMobileRuntimeConfig()`.
   */
  readonly cloud?: MobileCloudClient | null;
  readonly store?: MobileNamespaceStore;
  /** Optional VAPID public key override (defaults to `vapid_public_key` returned by `GET /api/info`). */
  readonly vapidPublicKey?: string;
  readonly pairingPollIntervalMs?: number;
  readonly onOpsClientReady?: (client: MobileOpsClient) => void;
  /** Opens the transport to a Hub's WSS endpoint. Default: the browser's WebSocket. */
  readonly connectWss?: ConnectWss;
  /** Top-level browser navigation hook used for OIDC SSO redirect (default: `window.location.assign`). */
  readonly navigate?: (url: string) => void;
  /** Runtime config loader override used when `cloud` prop is omitted (for tests). */
  readonly loadConfig?: () => Promise<MobileRuntimeConfig>;
  /** Automatically connect to the last connected Hub on boot (default: true). */
  readonly autoConnect?: boolean;
}

interface PendingDeepLink {
  readonly hubId?: string;
  readonly machineId?: string;
  readonly chatId?: string;
  readonly terminal?: string;
}

const MAX_RECONNECT_ATTEMPTS = 5;
const BASE_RECONNECT_MS = 2_000;
const MAX_RECONNECT_MS = 15_000;

/** Reads optional notification deep-link query params (`?hub=&m=&chat=&terminal=`). */
function readInitialDeepLink(): PendingDeepLink | null {
  if (typeof window === 'undefined' || !window.location?.search) return null;
  const params = new URLSearchParams(window.location.search);
  const hubId = params.get('hub')?.trim() || undefined;
  const machineId = params.get('m')?.trim() || undefined;
  const chatId = params.get('chat')?.trim() || undefined;
  const terminal = params.get('terminal')?.trim() || undefined;
  if (!hubId && !machineId && !chatId && !terminal) return null;
  return { hubId, machineId, chatId, terminal };
}

/** The isolated `(accountId, hubId)` namespace of the active Hub: the account
 * of its pairing (a cloud account, or LOCAL_ACCOUNT_ID for a Hub paired
 * directly), else the signed-in account. */
function activeNamespace(s: {
  readonly pairings: readonly HubPairingRecord[];
  readonly activeHubId: string | null;
  readonly account: CloudUser | null;
}): { readonly accountId: string; readonly hubId: string } | null {
  if (!s.activeHubId) return null;
  const accountId = s.pairings.find((p) => p.hubId === s.activeHubId)?.accountId ?? s.account?.id;
  return accountId ? { accountId, hubId: s.activeHubId } : null;
}

function canAttemptConnect(
  pairing: HubPairingRecord,
  account: CloudUser | null,
  cloud: MobileCloudClient | null,
  mfaPending: boolean,
): boolean {
  const wssUrls = pairing.directEndpoints.filter((ep) => ep.kind === 'wss' && ep.url?.startsWith('wss://'));
  if (pairing.accountId === LOCAL_ACCOUNT_ID) {
    return wssUrls.length > 0;
  }
  if (!cloud || !account || mfaPending || pairing.accountId !== account.id) return false;
  return wssUrls.length > 0 || typeof RTCPeerConnection !== 'undefined';
}

export function App({
  cloud: injectedCloud,
  store: injectedStore,
  vapidPublicKey,
  pairingPollIntervalMs,
  onOpsClientReady,
  connectWss: injectedConnectWss,
  navigate,
  loadConfig,
  autoConnect = true,
}: MobileAppProps) {
  const [runtimeCloud, setRuntimeCloud] = useState<MobileCloudClient | null>(null);
  const [cloudResolved, setCloudResolved] = useState(injectedCloud !== undefined);
  const cloud = injectedCloud !== undefined ? injectedCloud : runtimeCloud;

  const storage = useMemo(() => injectedStore ?? new MobileNamespaceStore(), [injectedStore]);
  const connectWss = useMemo<ConnectWss>(() => injectedConnectWss ?? ((url) => connectBrowserWssTransport({ url })), [injectedConnectWss]);

  const [cloudInfo, setCloudInfo] = useState<CloudServerInfo | null>(null);
  const [mfaPending, setMfaPending] = useState(false);
  const [directoryHubs, setDirectoryHubs] = useState<readonly CloudDirectoryHub[]>([]);
  const [bootHydrated, setBootHydrated] = useState(false);
  const [notifyPerm, setNotifyPerm] = useState<LocalNotificationPermission>(() => getNotificationPermission());

  // Resolve runtime config when no `cloud` prop was injected explicitly.
  useEffect(() => {
    if (injectedCloud !== undefined) {
      setCloudResolved(true);
      return;
    }
    let active = true;
    const loader = loadConfig ?? loadMobileRuntimeConfig;
    void loader()
      .then((cfg) => {
        if (!active) return;
        setRuntimeCloud(cfg.cloudUrl !== null ? new MobileCloudClient({ baseUrl: cfg.cloudUrl }) : null);
        setCloudResolved(true);
      })
      .catch(() => {
        if (active) {
          setRuntimeCloud(null);
          setCloudResolved(true);
        }
      });
    return () => {
      active = false;
    };
  }, [injectedCloud, loadConfig]);

  /** The pairings this phone shows, newest first: the Hubs paired directly
   * and those of the signed-in cloud account. */
  const loadPairings = useCallback(
    async (accountId: string | null): Promise<HubPairingRecord[]> => {
      const [direct, viaCloud] = await Promise.all([
        storage.listPairingsForAccount(LOCAL_ACCOUNT_ID),
        accountId ? storage.listPairingsForAccount(accountId) : Promise.resolve([]),
      ]);
      return [...direct, ...viaCloud].sort((a, b) => b.pairedAt - a.pairedAt);
    },
    [storage],
  );

  const {
    locale,
    theme,
    tab,
    lastActiveSession,
    account,
    pairings,
    activeHubId,
    connectionStatus,
    transportKind,
    noiseVerified,
    leaseExpiresAt,
    syncing,
    machines,
    layouts,
    terminalRecords,
    chatStates,
    pendingApprovals,
    locallySeenIds,
    selectedWorkspaceKey,
    inbox,
    liveBanner,
    selectedChatId,
    selectedChatMachineId,
    chatTimelines,
    chatMessages,
    chatDrafts,
    selectedTerminalId,
    selectedTerminalMachineId,
    terminalViews,
    terminals,
    uncertainActions,
    statusMessage,
    setLocaleChoice,
    toggleTheme,
    setTab,
    setAccount,
    setPairings,
    setActiveHub,
    setConnection,
    setSyncing,
    setMachines,
    upsertMachine,
    setMachineLayout,
    setMachineTerminals,
    applyMachineTerminalMsg,
    applyTerminalAgentUpdate,
    setAllChatStates,
    applyMachineChatStates,
    setPendingApproval,
    selectWorkspace,
    markInboxSeenLocal,
    setLiveBanner,
    selectChat,
    resetChatTimeline,
    applyChatTimelineEvent,
    addOptimisticChatPrompt,
    appendChatMessage,
    updateApprovalStatus,
    updateQuestionStatus,
    setChatDraft,
    selectTerminal,
    setTerminalViewMeta,
    appendTerminalOutput,
    setUncertainActions,
    setStatusMessage,
  } = useMobileStore();

  const [queueError, setQueueError] = useState<string | null>(null);
  const sessionRef = useRef<MobileHublinkSession | null>(null);
  const pairingAbortRef = useRef<AbortController | null>(null);
  const connectingRef = useRef(false);
  const userDisconnectedRef = useRef(false);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectAttemptsRef = useRef(0);
  const autoConnectKeyRef = useRef<string | null>(null);
  const syncedMachinesRef = useRef<Set<string>>(new Set());
  const layoutReloadTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const initialSyncDoneRef = useRef(false);
  const knownAgentStatusRef = useRef<Map<string, AgentStatus>>(new Map());
  const bannerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSeenSentRef = useRef<Map<string, number>>(new Map());
  const vtScreensRef = useRef<Map<string, VtScreen>>(new Map());
  const pendingDeepLinkRef = useRef<PendingDeepLink | null>(readInitialDeepLink());
  const activeSubChatRef = useRef<{ machineId: string; chatId: string } | null>(null);
  const activeSubTermRef = useRef<{ machineId: string; terminal: string } | null>(null);

  // Refs to latest callbacks so the stable MobileOpsClient event handler always calls fresh logic.
  const syncMachineRef = useRef<(machineId: string) => void>(() => {});
  const notifyTransitionRef = useRef<
    (input: {
      readonly kind: 'blocked' | 'done';
      readonly source: 'chat' | 'terminal';
      readonly machineId: string;
      readonly chatId?: string;
      readonly terminal?: string;
      readonly agent: string;
      readonly title: string;
    }) => void
  >(() => {});

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const clearLayoutReloadTimers = useCallback(() => {
    for (const timer of layoutReloadTimersRef.current.values()) clearTimeout(timer);
    layoutReloadTimersRef.current.clear();
  }, []);

  const opsRef = useRef<MobileOpsClient | null>(null);
  if (!opsRef.current) {
    opsRef.current = new MobileOpsClient({
      onUncertainChange(items) {
        setUncertainActions(items);
        const ns = activeNamespace(useMobileStore.getState());
        if (ns) {
          const { accountId: targetAccountId, hubId: targetHubId } = ns;
          void storage
            .getSession(targetAccountId, targetHubId)
            .then((existing) =>
              storage.saveSession({
                accountId: targetAccountId,
                hubId: targetHubId,
                leaseId: existing?.leaseId ?? null,
                leaseToken: existing?.leaseToken ?? null,
                leaseExpiresAt: existing?.leaseExpiresAt ?? null,
                lastTransportKind: existing?.lastTransportKind ?? null,
                lastConnectedAt: existing?.lastConnectedAt ?? null,
                uncertainActions: items,
              }),
            )
            .catch(() => {});
        }
      },
      onEvent(ev) {
        const store = useMobileStore.getState();

        if (ev.event === 'machines.update') {
          if (ev.data.full === true && Array.isArray(ev.data.list)) {
            const list = ev.data.list as HubMachineState[];
            setMachines(list);
            for (const m of list) {
              if (m.status === 'ready') syncMachineRef.current(m.id);
            }
          } else if (ev.data.state && typeof ev.data.state === 'object') {
            const st = ev.data.state as HubMachineState;
            if (typeof st.id === 'string' && st.id) {
              upsertMachine(st);
              if (st.status === 'ready') syncMachineRef.current(st.id);
            }
          }
          return;
        }

        if (ev.event === 'inbox.update') {
          const machineId = typeof ev.data.machineId === 'string' ? ev.data.machineId : '';
          if (!machineId || !Array.isArray(ev.data.states)) return;
          const parsed = (ev.data.states as unknown[]).map(parseChatState).filter((s): s is HubChatState => s !== null);
          applyMachineChatStates(machineId, parsed, ev.data.full === true);

          for (const st of parsed) {
            const key = `chat:${machineId}:${st.id}`;
            if (st.state === 'deleted' || st.archived) {
              knownAgentStatusRef.current.delete(key);
              continue;
            }
            const nextStatus = normalizeAgentStatus(st.status, st.state, st.unread);
            const prevStatus = knownAgentStatusRef.current.get(key);
            knownAgentStatusRef.current.set(key, nextStatus);
            if (nextStatus !== 'blocked') {
              setPendingApproval(machineId, st.id, null);
            }
            if (initialSyncDoneRef.current && (nextStatus === 'blocked' || nextStatus === 'done') && prevStatus !== nextStatus) {
              notifyTransitionRef.current({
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
          applyTerminalAgentUpdate(machineId, terminal, { agent, agent_status: agentStatus, title });

          const key = `term:${machineId}:${terminal}`;
          const nextStatus = agent ? normalizeAgentStatus(agentStatus) : 'idle';
          const prevStatus = knownAgentStatusRef.current.get(key);
          knownAgentStatusRef.current.set(key, nextStatus);
          if (initialSyncDoneRef.current && agent && (nextStatus === 'blocked' || nextStatus === 'done') && prevStatus !== nextStatus) {
            notifyTransitionRef.current({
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
          applyMachineTerminalMsg(machineId, msg);
          // Re-fetch layout document whenever desktop edits workspaces or tabs.
          if (msg.t === 'event' && msg.type === 'doc') {
            const docData = msg.data as { name?: unknown } | undefined;
            if (docData?.name === 'layout') {
              const prevTimer = layoutReloadTimersRef.current.get(machineId);
              if (prevTimer) clearTimeout(prevTimer);
              layoutReloadTimersRef.current.set(
                machineId,
                setTimeout(() => {
                  layoutReloadTimersRef.current.delete(machineId);
                  if (!opsRef.current?.connected) return;
                  void opsRef.current
                    .getLayout(machineId)
                    .promise.then((reply) => {
                      if (reply.ok) setMachineLayout(machineId, parseHubLayout(reply.result));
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
          let screen = vtScreensRef.current.get(key);
          if (!screen) {
            const meta = store.terminalViews[key];
            screen = new VtScreen(meta?.cols ?? 80, meta?.rows ?? 24, 400);
            vtScreensRef.current.set(key, screen);
          }
          screen.write(ev.data.chunk);
          setTerminalViewMeta(machineId, ev.data.terminal, { bumpVersion: true });
          // Preserve legacy pane output for tests that inspect `terminals`.
          appendTerminalOutput(ev.data.terminal, ev.data.chunk);
          return;
        }

        if (ev.event === 'terminal.resize' && typeof ev.data.terminal === 'string') {
          const machineId = typeof ev.data.machineId === 'string' ? ev.data.machineId : (store.selectedTerminalMachineId ?? 'local');
          const cols = typeof ev.data.cols === 'number' ? ev.data.cols : 80;
          const rows = typeof ev.data.rows === 'number' ? ev.data.rows : 24;
          const key = sessionKey(machineId, ev.data.terminal);
          const screen = vtScreensRef.current.get(key);
          if (screen) screen.resize(cols, rows);
          setTerminalViewMeta(machineId, ev.data.terminal, { cols, rows, bumpVersion: true });
          return;
        }

        if (ev.event === 'chat.event' && typeof ev.data.chatId === 'string' && ev.data.ev && typeof ev.data.ev === 'object') {
          const machineId = typeof ev.data.machineId === 'string' ? ev.data.machineId : (store.selectedChatMachineId ?? 'local');
          const chatId = ev.data.chatId;
          const rawEv = ev.data.ev as Record<string, unknown>;
          applyChatTimelineEvent(machineId, chatId, rawEv);

          if (rawEv.t === 'permission' && typeof rawEv.id === 'string') {
            const summary = summarizeToolCall(rawEv.toolCall);
            setPendingApproval(machineId, chatId, {
              approvalId: rawEv.id,
              title: summary.title,
              detail: summary.detail,
            });
          } else if (rawEv.t === 'permission_done') {
            setPendingApproval(machineId, chatId, null);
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
            const sent = lastSeenSentRef.current.get(k) ?? 0;
            if (seq > sent) {
              lastSeenSentRef.current.set(k, seq);
              try {
                void opsRef.current?.markInboxSeen(machineId, chatId, seq).promise.catch(() => {});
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
            appendChatMessage({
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

  useEffect(() => {
    if (opsRef.current) onOpsClientReady?.(opsRef.current);
  }, [onOpsClientReady]);

  useEffect(() => {
    return () => {
      pairingAbortRef.current?.abort();
      pairingAbortRef.current = null;
      clearReconnectTimer();
      clearLayoutReloadTimers();
      if (bannerTimerRef.current) clearTimeout(bannerTimerRef.current);
    };
  }, [clearReconnectTimer, clearLayoutReloadTimers]);

  // Derived workspaces & unified attention inbox from live Hub data.
  const workspaces = useMemo(
    () =>
      buildWorkspaces({
        machines,
        layouts,
        terminals: terminalRecords,
        chats: chatStates,
        fallbackWorkspaceLabel: t('workspaces.otherName'),
      }),
    [machines, layouts, terminalRecords, chatStates, locale],
  );

  const derivedInbox = useMemo(() => {
    const live = buildAttentionInbox({
      hubId: activeHubId ?? '',
      workspaces,
      pendingApprovals,
      locallySeenKeys: new Set(locallySeenIds),
    });
    if (inbox.length === 0) return live;
    const liveIds = new Set(live.map((i) => i.id));
    return [...live, ...inbox.filter((i) => !liveIds.has(i.id))];
  }, [activeHubId, workspaces, pendingApprovals, locallySeenIds, inbox]);

  const unreadAttention = useMemo(
    () => derivedInbox.filter((i) => !i.seen && (i.kind === 'blocked' || i.kind === 'approval' || i.kind === 'done')).length,
    [derivedInbox],
  );

  useEffect(() => {
    updateAppBadge(unreadAttention);
  }, [unreadAttention]);

  // Live notification dispatcher (in-app banner + browser/SW system notification).
  notifyTransitionRef.current = (input) => {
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
    setLiveBanner({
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
        setLiveBanner(null);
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
  };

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
    [setMachineLayout, setMachineTerminals, applyMachineChatStates],
  );

  useEffect(() => {
    syncMachineRef.current = (m) => syncMachine(m, false);
  }, [syncMachine]);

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
    [setSyncing, setAllChatStates, setMachines, syncMachine],
  );

  // Open & subscribe to a chat agent.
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
    [selectWorkspace, selectChat, setTab, setLiveBanner, resetChatTimeline, applyChatTimelineEvent],
  );

  // Open & subscribe to a terminal (either a terminal-hosted agent or a shell).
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
    [selectWorkspace, selectTerminal, setTab, setLiveBanner, setTerminalViewMeta, markInboxSeenLocal],
  );

  // On mount / cloud change: load direct pairings first, then query Cloud `/api/info`
  // and `/api/auth/me` when Cloud is configured.
  useEffect(() => {
    if (!cloudResolved) return;
    let active = true;
    setBootHydrated(false);
    void (async () => {
      const shown = await loadPairings(useMobileStore.getState().account?.id ?? null);
      if (!active) return;
      setPairings(shown);
      if (!useMobileStore.getState().activeHubId && shown.length > 0) setActiveHub(shown[0]!.hubId);

      if (!cloud) {
        setCloudInfo(null);
        setMfaPending(false);
        setDirectoryHubs([]);
        setBootHydrated(true);
        return;
      }

      const [info, me] = await Promise.all([cloud.getInfo().catch(() => null), cloud.getMe().catch(() => null)]);
      if (!active) return;
      setCloudInfo(info);

      if (!me) {
        setMfaPending(false);
        setBootHydrated(true);
        return;
      }

      if (me.mfa_pending) {
        setMfaPending(true);
        setBootHydrated(true);
        return;
      }

      setMfaPending(false);
      opsRef.current?.replaceUncertainActions([]);
      setAccount(me.user);
      const [saved, hubs] = await Promise.all([loadPairings(me.user.id), cloud.listDirectoryHubs().catch(() => [])]);
      if (!active) return;
      setPairings(saved);
      setDirectoryHubs(hubs);
      if (saved.length > 0) {
        setActiveHub(saved[0]!.hubId);
      }
      setBootHydrated(true);
    })().catch(() => {
      if (active) setBootHydrated(true);
    });
    return () => {
      active = false;
    };
  }, [cloudResolved, cloud, loadPairings, setAccount, setPairings, setActiveHub]);

  // Keep published Cloud directory hubs in sync with the signed-in account.
  useEffect(() => {
    if (!cloud || !account || mfaPending) {
      setDirectoryHubs([]);
      return;
    }
    let active = true;
    void cloud
      .listDirectoryHubs()
      .then((hubs) => {
        if (active) setDirectoryHubs(hubs);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [cloud, account?.id, mfaPending]);

  const namespaceAccountId = activeNamespace({ pairings, activeHubId, account })?.accountId ?? null;

  // Hydrate isolated `(accountId, hubId)` session & UI state whenever active account/Hub changes.
  useEffect(() => {
    // Synchronously clear previous namespace's uncertain actions so switching
    // (accountId, hubId) can NEVER leak actions across namespace boundaries.
    opsRef.current?.replaceUncertainActions([]);
    vtScreensRef.current.clear();
    activeSubChatRef.current = null;
    activeSubTermRef.current = null;
    if (!namespaceAccountId || !activeHubId) {
      setUncertainActions([]);
      return;
    }
    const accountId = namespaceAccountId;
    const hubId = activeHubId;
    let active = true;
    void Promise.all([storage.getSession(accountId, hubId), storage.getUiState(accountId, hubId)]).then(([sess, ui]) => {
      if (!active) return;
      const hydrated = sess?.uncertainActions ?? [];
      opsRef.current?.replaceUncertainActions(hydrated);
      setUncertainActions(hydrated);
      if (ui) {
        if (ui.selectedChatId) selectChat(ui.selectedChatId);
        if (ui.selectedTerminalId) selectTerminal(ui.selectedTerminalId);
      }
    });
    return () => {
      active = false;
    };
  }, [namespaceAccountId, activeHubId, storage, setUncertainActions, selectChat, selectTerminal]);

  const disconnectActiveHub = useCallback(
    (userInitiated = false) => {
      if (userInitiated) {
        userDisconnectedRef.current = true;
      }
      clearReconnectTimer();
      clearLayoutReloadTimers();
      activeSubChatRef.current = null;
      activeSubTermRef.current = null;
      opsRef.current?.detachLink(userInitiated ? 'user_disconnect' : 'disconnected');
      sessionRef.current?.close(userInitiated ? 'user_disconnect' : 'disconnected');
      sessionRef.current = null;
      setConnection({ status: 'disconnected', transportKind: null, noiseVerified: false, leaseExpiresAt: null });
    },
    [clearReconnectTimer, clearLayoutReloadTimers, setConnection],
  );

  const connectToHubRef = useRef<(pairing: HubPairingRecord, opts?: { readonly isReconnect?: boolean }) => Promise<void>>(async () => {});

  const connectToHub = useCallback(
    async (pairing: HubPairingRecord, opts?: { readonly isReconnect?: boolean }) => {
      const direct = pairing.accountId === LOCAL_ACCOUNT_ID;
      if (!direct && (!account || !cloud)) return;
      if (connectingRef.current) return;
      connectingRef.current = true;

      if (!opts?.isReconnect) {
        userDisconnectedRef.current = false;
        reconnectAttemptsRef.current = 0;
      }
      clearReconnectTimer();
      disconnectActiveHub(false);

      if (pairing.hubId !== useMobileStore.getState().activeHubId) {
        opsRef.current?.replaceUncertainActions([]);
        setActiveHub(pairing.hubId);
      }
      setConnection({ status: opts?.isReconnect ? 'reconnecting' : 'connecting', noiseVerified: false });
      setStatusMessage(null);

      try {
        const deviceKeys = await storage.getDeviceKeys(pairing.accountId);
        if (!deviceKeys) {
          userDisconnectedRef.current = true;
          setConnection({ status: 'disconnected', noiseVerified: false });
          setStatusMessage(t('status.deviceKeysMissing'));
          return;
        }
        const wssUrls = pairing.directEndpoints
          .filter((ep) => ep.kind === 'wss' && ep.url?.startsWith('wss://'))
          .sort((a, b) => a.priority - b.priority)
          .map((ep) => ep.url!);

        let l0: Transport | undefined;
        let leaseExpires: number | null = null;
        for (const url of wssUrls) {
          try {
            l0 = await connectWss(url);
            break;
          } catch {
            // The next endpoint; then, for a cloud pairing, Cloud-signaled WebRTC.
          }
        }
        if (!l0 && (direct || !cloud)) throw new Error(t('status.hubUnreachable'));
        if (!l0 && cloud) {
          const rtc = await connectBrowserWebRtcTransport({
            cloud,
            hubId: pairing.hubId,
            deviceId: pairing.deviceId,
            onLeaseRenewed(lease) {
              setConnection({ status: 'connected', leaseExpiresAt: lease.expiresAt });
            },
            onRevoked() {
              userDisconnectedRef.current = true;
              clearReconnectTimer();
              setConnection({ status: 'revoked', noiseVerified: false, leaseExpiresAt: null });
            },
          });
          leaseExpires = rtc.leaseExpiresAt;
          l0 = rtc;
        }

        // The same hublink session layer as the desktop's: Noise IK, then
        // hublink's multiplexer, the operations being the Hub's own routes.
        const session = await openMobileHublinkSession(l0!, {
          staticKeyPair: {
            privateKey: deviceKeys.noisePrivateKey,
            publicKey: deviceKeys.noisePublicKeyRaw,
          },
          pinnedHubPubkey: pairing.hubPubkey,
        });
        if (session.noise.mode !== 'normal') {
          userDisconnectedRef.current = true;
          session.close('not_paired');
          setConnection({ status: 'disconnected', noiseVerified: false });
          setStatusMessage(t('status.notPaired'));
          return;
        }

        sessionRef.current = session;
        reconnectAttemptsRef.current = 0;
        const resolvedTransportKind = session.transportKind === 'wss' ? 'wss' : 'rtc';
        opsRef.current!.attachLink(new HubOpsLink(session, { hubId: pairing.hubId }));

        // Persist `lastConnectedAt` in the Hub's isolated session record so the app
        // automatically reconnects to this Hub on the next open.
        void storage
          .getSession(pairing.accountId, pairing.hubId)
          .then((existing) =>
            storage.saveSession({
              accountId: pairing.accountId,
              hubId: pairing.hubId,
              leaseId: existing?.leaseId ?? null,
              leaseToken: existing?.leaseToken ?? null,
              leaseExpiresAt: leaseExpires ?? existing?.leaseExpiresAt ?? null,
              lastTransportKind: resolvedTransportKind,
              lastConnectedAt: Date.now(),
              uncertainActions: existing?.uncertainActions ?? opsRef.current?.getUncertainActions() ?? [],
            }),
          )
          .catch(() => {});

        session.onClose((reason) => {
          if (sessionRef.current !== session) return;
          sessionRef.current = null;
          activeSubChatRef.current = null;
          activeSubTermRef.current = null;
          const isRevoked = useMobileStore.getState().connectionStatus === 'revoked' || reason === 'device_revoked';
          if (userDisconnectedRef.current || isRevoked) {
            setConnection({ status: isRevoked ? 'revoked' : 'disconnected', noiseVerified: false });
            return;
          }
          // Unexpected drop: schedule bounded exponential backoff reconnect without
          // resending any quarantined uncertain actions.
          if (autoConnect && reconnectAttemptsRef.current < MAX_RECONNECT_ATTEMPTS) {
            const attempt = reconnectAttemptsRef.current++;
            const delayMs = Math.min(BASE_RECONNECT_MS * 2 ** attempt, MAX_RECONNECT_MS);
            setConnection({ status: 'reconnecting', noiseVerified: false });
            clearReconnectTimer();
            reconnectTimerRef.current = setTimeout(() => {
              reconnectTimerRef.current = null;
              if (userDisconnectedRef.current) return;
              void connectToHubRef.current(pairing, { isReconnect: true });
            }, delayMs);
          } else {
            setConnection({ status: 'disconnected', noiseVerified: false });
          }
        });

        setConnection({
          status: 'connected',
          transportKind: resolvedTransportKind,
          noiseVerified: true,
          leaseExpiresAt: leaseExpires,
        });

        void syncAllHubData(false).then(() => {
          // Honor pending deep-link target from a notification tap, or seamlessly
          // re-attach the currently open Chat/Terminal after an auto-reconnect.
          const deep = pendingDeepLinkRef.current;
          if (deep && (!deep.hubId || deep.hubId === pairing.hubId)) {
            pendingDeepLinkRef.current = null;
            if (deep.machineId && deep.chatId) {
              openChatSession(deep.machineId, deep.chatId, { forceResubscribe: true });
            } else if (deep.machineId && deep.terminal) {
              openTerminalSession(deep.machineId, deep.terminal, { forceResubscribe: true });
            }
            return;
          }
          const cur = useMobileStore.getState();
          if (cur.tab === 'chat' && cur.selectedChatMachineId && cur.selectedChatId) {
            openChatSession(cur.selectedChatMachineId, cur.selectedChatId, { forceResubscribe: true });
          } else if (cur.tab === 'terminal' && cur.selectedTerminalMachineId && cur.selectedTerminalId) {
            openTerminalSession(cur.selectedTerminalMachineId, cur.selectedTerminalId, { forceResubscribe: true });
          }
        });
      } catch (err) {
        setConnection({ status: 'disconnected', noiseVerified: false });
        setStatusMessage(err instanceof Error ? err.message : String(err));
      } finally {
        connectingRef.current = false;
      }
    },
    [
      account,
      cloud,
      storage,
      connectWss,
      autoConnect,
      clearReconnectTimer,
      disconnectActiveHub,
      setActiveHub,
      setConnection,
      setStatusMessage,
      syncAllHubData,
      openChatSession,
      openTerminalSession,
    ],
  );

  useEffect(() => {
    connectToHubRef.current = connectToHub;
  }, [connectToHub]);

  // Auto-connect the last connected Hub once boot hydration settles.
  useEffect(() => {
    if (!autoConnect || !bootHydrated || userDisconnectedRef.current) return;
    if (pairings.length === 0) return;
    const state = useMobileStore.getState();
    if (state.connectionStatus !== 'disconnected' || sessionRef.current || connectingRef.current) return;

    const connectable = pairings.filter((p) => canAttemptConnect(p, account, cloud, mfaPending));
    if (connectable.length === 0) return;

    const attemptKey = `${account?.id ?? 'local'}:${connectable.map((p) => p.nsKey).join(',')}`;
    if (autoConnectKeyRef.current === attemptKey) return;
    autoConnectKeyRef.current = attemptKey;

    let cancelled = false;
    void (async () => {
      const deepHubId = pendingDeepLinkRef.current?.hubId;
      let chosen: HubPairingRecord | undefined = deepHubId ? connectable.find((p) => p.hubId === deepHubId) : undefined;
      if (!chosen) {
        const sessions = await Promise.all(
          connectable.map(async (p) => ({
            pairing: p,
            lastConnectedAt: (await storage.getSession(p.accountId, p.hubId))?.lastConnectedAt ?? 0,
          })),
        );
        sessions.sort((a, b) => b.lastConnectedAt - a.lastConnectedAt || b.pairing.pairedAt - a.pairing.pairedAt);
        chosen = sessions[0]?.pairing;
      }
      if (cancelled || !chosen || userDisconnectedRef.current) return;
      if (useMobileStore.getState().connectionStatus !== 'disconnected' || sessionRef.current) return;
      void connectToHub(chosen);
    })();

    return () => {
      cancelled = true;
    };
  }, [autoConnect, bootHydrated, pairings, account, cloud, mfaPending, storage, connectToHub]);

  // Reconnect automatically when returning to foreground or regaining network.
  useEffect(() => {
    if (!autoConnect || typeof window === 'undefined' || typeof document === 'undefined') return;
    const maybeReconnect = () => {
      if (document.visibilityState !== 'visible') return;
      if (userDisconnectedRef.current || sessionRef.current || connectingRef.current) return;
      const state = useMobileStore.getState();
      if (state.connectionStatus !== 'disconnected' || !state.activeHubId) return;
      const pairing = state.pairings.find((p) => p.hubId === state.activeHubId);
      if (!pairing || !canAttemptConnect(pairing, state.account, cloud, mfaPending)) return;
      reconnectAttemptsRef.current = 0;
      void connectToHub(pairing, { isReconnect: true });
    };
    document.addEventListener('visibilitychange', maybeReconnect);
    window.addEventListener('online', maybeReconnect);
    return () => {
      document.removeEventListener('visibilitychange', maybeReconnect);
      window.removeEventListener('online', maybeReconnect);
    };
  }, [autoConnect, cloud, mfaPending, connectToHub]);

  // Handle Service Worker & local notification click deep links without tearing down WebRTC.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleTarget = (detail: PendingDeepLink) => {
      const state = useMobileStore.getState();
      if (detail.hubId && detail.hubId !== state.activeHubId) {
        pendingDeepLinkRef.current = detail;
        const targetPairing = state.pairings.find((p) => p.hubId === detail.hubId);
        if (targetPairing) void connectToHub(targetPairing);
        return;
      }
      if (detail.machineId && detail.chatId) {
        openChatSession(detail.machineId, detail.chatId);
      } else if (detail.machineId && detail.terminal) {
        openTerminalSession(detail.machineId, detail.terminal);
      }
    };

    const onCustom = (ev: Event) => {
      const detail = (ev as CustomEvent<PendingDeepLink>).detail;
      if (detail) handleTarget(detail);
    };
    const onSwMessage = (ev: MessageEvent) => {
      const data = ev.data as (PendingDeepLink & { type?: string }) | null;
      if (data?.type === 'open_target') handleTarget(data);
    };

    window.addEventListener('mobile:open-target', onCustom);
    navigator.serviceWorker?.addEventListener?.('message', onSwMessage);
    return () => {
      window.removeEventListener('mobile:open-target', onCustom);
      navigator.serviceWorker?.removeEventListener?.('message', onSwMessage);
    };
  }, [connectToHub, openChatSession, openTerminalSession]);

  const finishCloudSignIn = useCallback(
    async (user: CloudUser) => {
      if (!cloud) return;
      setMfaPending(false);
      userDisconnectedRef.current = false;
      autoConnectKeyRef.current = null;
      disconnectActiveHub(false);
      opsRef.current?.replaceUncertainActions([]);
      setAccount(user);
      const [saved, hubs] = await Promise.all([loadPairings(user.id), cloud.listDirectoryHubs().catch(() => [])]);
      setPairings(saved);
      setDirectoryHubs(hubs);
      if (saved.length > 0) setActiveHub(saved[0]!.hubId);
    },
    [cloud, disconnectActiveHub, loadPairings, setAccount, setPairings, setActiveHub],
  );

  const handleLogin = async (username: string, password: string) => {
    if (!cloud) return;
    const res = await cloud.login(username, password);
    if (res.mfa_required) {
      setMfaPending(true);
      return;
    }
    await finishCloudSignIn(res.user);
  };

  const handleVerifyMfa = async (code: string) => {
    if (!cloud) return;
    try {
      const res = await cloud.verifyMfa(code);
      await finishCloudSignIn(res.user);
    } catch (err) {
      if (err instanceof CloudApiError && err.status === 401) {
        setMfaPending(false);
      }
      throw err;
    }
  };

  const handleOidcLogin = useCallback(() => {
    if (!cloud) return;
    const origin =
      typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null' ? window.location.origin : '';
    const target = cloud.oidcStartUrl(`${origin}/`);
    if (navigate) {
      navigate(target);
    } else if (typeof window !== 'undefined' && window.location) {
      window.location.assign(target);
    }
  }, [cloud, navigate]);

  const handleLogout = async () => {
    pairingAbortRef.current?.abort();
    pairingAbortRef.current = null;
    disconnectActiveHub(true);
    opsRef.current?.replaceUncertainActions([]);
    if (cloud) {
      try {
        await cloud.logout();
      } catch {
        // ignore network error on logout
      }
    }
    setMfaPending(false);
    setDirectoryHubs([]);
    setAccount(null);
    const direct = await loadPairings(null);
    setPairings(direct);
    if (direct.length > 0) setActiveHub(direct[0]!.hubId);
  };

  const handleRefreshDirectoryHubs = useCallback(async () => {
    if (!cloud || !useMobileStore.getState().account) return;
    const hubs = await cloud.listDirectoryHubs().catch(() => []);
    setDirectoryHubs(hubs);
  }, [cloud]);

  /** Shows a Hub just paired as the active one. */
  const showPairedHub = async (hubId: string) => {
    setPairings(await loadPairings(useMobileStore.getState().account?.id ?? null));
    if (hubId !== useMobileStore.getState().activeHubId) {
      disconnectActiveHub(false);
      opsRef.current?.replaceUncertainActions([]);
      setActiveHub(hubId);
    }
  };

  const handlePair = async (raw: string, deviceName: string, onProgress: (progress: PairingProgress) => void) => {
    pairingAbortRef.current?.abort();
    const ac = new AbortController();
    pairingAbortRef.current = ac;

    try {
      const input = readPairingInput(raw, Date.now());
      if (input.kind === PairingInputKind.Offer) {
        const pairing = await pairWithOffer({
          offer: input.offer,
          store: storage,
          deviceName,
          signal: ac.signal,
          onProgress,
          connect: connectWss,
        });
        await showPairedHub(pairing.hubId);
        void connectToHub(pairing);
        return;
      }

      if (!cloud) {
        throw new DirectPairingError(DirectPairingErrorCode.CloudUnavailable, 'Cloud is not configured on this app');
      }
      if (!account) {
        throw new DirectPairingError(DirectPairingErrorCode.SignInRequired, 'a cloud QR payload needs a signed-in account');
      }
      const qr = input.qr;
      onProgress({ stage: CloudPairingStage.Claiming });
      const claimed = await claimQrPairing({
        cloud,
        store: storage,
        accountId: account.id,
        qr,
        deviceName,
      });

      let confirmedSession = claimed.session;
      if (confirmedSession.status !== 'confirmed') {
        onProgress({ stage: CloudPairingStage.WaitingConfirm });
        confirmedSession = await waitForPairingConfirmation({
          cloud,
          sessionId: qr.sessionId,
          expiresAt: qr.expiresAt,
          ...(pairingPollIntervalMs !== undefined ? { pollIntervalMs: pairingPollIntervalMs } : {}),
          signal: ac.signal,
        });
      }

      const finalized = await finalizeConfirmedPairing({
        store: storage,
        accountId: account.id,
        qr,
        confirmedSession,
        deviceName,
        pushPubkey: claimed.pushKey.publicKeyB64Url,
      });
      await showPairedHub(qr.hubId);
      onProgress({ stage: CloudPairingStage.Confirmed });
      if (canAttemptConnect(finalized, account, cloud, false)) {
        void connectToHub(finalized);
      }
    } finally {
      if (pairingAbortRef.current === ac) {
        pairingAbortRef.current = null;
      }
    }
  };

  const handleCancelPair = () => {
    pairingAbortRef.current?.abort();
  };

  const handleRemovePairing = async (pairing: HubPairingRecord) => {
    const { hubId } = pairing;
    if (activeHubId === hubId) {
      disconnectActiveHub(true);
      opsRef.current?.replaceUncertainActions([]);
    }
    await storage.purgeHubNamespace(pairing.accountId, hubId);
    const updated = await loadPairings(account?.id ?? null);
    setPairings(updated);
    if (activeHubId === hubId) setActiveHub(updated[0]?.hubId ?? null);
  };

  const effectiveVapidPublicKey = vapidPublicKey ?? cloudInfo?.vapid_public_key ?? null;

  const cloudPublicUrl = useMemo(() => {
    if (!cloud) return null;
    const fromInfo = cloudInfo?.public_url ? validateCloudUrl(cloudInfo.public_url) : null;
    if (fromInfo) return fromInfo;
    const fromBase = cloud.baseUrl ? validateCloudUrl(cloud.baseUrl) : null;
    return fromBase || null;
  }, [cloud, cloudInfo]);

  const handleEnablePush = async (pairing: HubPairingRecord) => {
    if (!cloud || !account || !effectiveVapidPublicKey || pairing.accountId !== account.id) return;
    await subscribeWebPush({
      cloud,
      store: storage,
      accountId: account.id,
      hubId: pairing.hubId,
      deviceId: pairing.deviceId,
      vapidPublicKey: effectiveVapidPublicKey,
    });
    setNotifyPerm(getNotificationPermission());
    setPairings(await loadPairings(account.id));
  };

  const handleDisablePush = async (pairing: HubPairingRecord) => {
    if (!cloud || !account || !pairing.pushRoutingId || pairing.accountId !== account.id) return;
    await unsubscribeWebPush({
      cloud,
      store: storage,
      accountId: account.id,
      hubId: pairing.hubId,
      routingId: pairing.pushRoutingId,
    });
    setPairings(await loadPairings(account.id));
  };

  const handleEnableLocalNotifications = async () => {
    const perm = await requestLocalNotificationPermission();
    setNotifyPerm(perm);
  };

  const handleSendChat = (text: string) => {
    const chatId = selectedChatId ?? 'default';
    const machineId = selectedChatMachineId ?? 'local';
    const clientId = `mc_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
    setQueueError(null);
    try {
      const { promise } = opsRef.current!.sendChatMessage(chatId, text, machineId, clientId);
      addOptimisticChatPrompt(machineId, chatId, text, clientId);
      setChatDraft(chatId, '');
      void promise
        .then((reply) => {
          if (!reply.ok) setQueueError(reply.error ?? 'send_failed');
        })
        .catch((err) => {
          if (!(err instanceof MobileActionUncertainError)) {
            setQueueError(err instanceof Error ? err.message : String(err));
          }
        });
    } catch (err) {
      setQueueError(err instanceof BoundedQueueFullError ? t('chat.queueFull') : String(err));
    }
  };

  const handleApproval = (
    approvalId: string,
    decision: 'approve' | 'deny',
    chatId = selectedChatId ?? 'default',
    machineId = selectedChatMachineId ?? 'local',
    optionId?: string,
  ) => {
    setQueueError(null);
    try {
      const { promise } = opsRef.current!.submitApproval({ machineId, chatId, approvalId, decision, optionId });
      void promise
        .then((reply) => {
          if (reply.ok) {
            updateApprovalStatus(approvalId, decision === 'approve' ? 'approved' : 'denied', { machineId, chatId });
            setPendingApproval(machineId, chatId, null);
          } else {
            setQueueError(reply.error ?? 'approval_failed');
          }
        })
        .catch((err) => {
          if (err instanceof MobileActionUncertainError) {
            updateApprovalStatus(approvalId, 'uncertain', { machineId, chatId });
          } else {
            setQueueError(err instanceof Error ? err.message : String(err));
          }
        });
    } catch (err) {
      setQueueError(err instanceof BoundedQueueFullError ? t('chat.queueFull') : String(err));
    }
  };

  const handleAnswerQuestion = (questionId: string, answers: Record<string, string[]>, cancelled = false) => {
    const chatId = selectedChatId;
    const machineId = selectedChatMachineId;
    if (!chatId || !machineId) return;
    setQueueError(null);
    try {
      const { promise } = opsRef.current!.answerQuestion({ machineId, chatId, questionId, answers, cancelled });
      void promise
        .then((reply) => {
          if (reply.ok) {
            updateQuestionStatus(machineId, chatId, questionId, cancelled ? 'cancelled' : 'answered', answers);
          } else {
            setQueueError(reply.error ?? 'answer_failed');
          }
        })
        .catch((err) => {
          if (err instanceof MobileActionUncertainError) {
            updateQuestionStatus(machineId, chatId, questionId, 'uncertain');
          } else {
            setQueueError(err instanceof Error ? err.message : String(err));
          }
        });
    } catch (err) {
      setQueueError(err instanceof BoundedQueueFullError ? t('chat.queueFull') : String(err));
    }
  };

  const handleCancelTurn = () => {
    if (!selectedChatId || !selectedChatMachineId) return;
    try {
      void opsRef.current!.cancelChat(selectedChatMachineId, selectedChatId).promise.catch(() => {});
    } catch {
      // ignore
    }
  };

  const handleQuickApproval = (item: AttentionInboxItem, decision: 'approve' | 'deny') => {
    if (!item.approvalId) return;
    handleApproval(item.approvalId, decision, item.chatId ?? 'default', item.machineId);
  };

  const handleTerminalInput = (terminalId: string, data: string) => {
    setQueueError(null);
    const pane = terminals.find((term) => term.id === terminalId);
    const machineId = selectedTerminalMachineId ?? pane?.machineId ?? 'local';
    try {
      const { promise } = opsRef.current!.sendTerminalInput(machineId, terminalId, data);
      void promise.catch((err) => {
        if (!(err instanceof MobileActionUncertainError)) {
          setQueueError(err instanceof Error ? err.message : String(err));
        }
      });
    } catch (err) {
      setQueueError(err instanceof BoundedQueueFullError ? t('terminal.queueFull') : String(err));
    }
  };

  const handleFitTerminalToPhone = () => {
    if (!selectedTerminalId || !selectedTerminalMachineId) return;
    const widthPx = typeof window !== 'undefined' ? Math.min(window.innerWidth - 48, 680) : 340;
    const fitCols = Math.max(40, Math.min(120, Math.floor(widthPx / 6.8)));
    const fitRows = 28;
    const key = sessionKey(selectedTerminalMachineId, selectedTerminalId);
    const screen = vtScreensRef.current.get(key);
    if (screen) screen.resize(fitCols, fitRows);
    setTerminalViewMeta(selectedTerminalMachineId, selectedTerminalId, { cols: fitCols, rows: fitRows, bumpVersion: true });
    try {
      void opsRef.current!.resizeTerminal(selectedTerminalMachineId, selectedTerminalId, fitCols, fitRows).promise.catch(() => {});
    } catch {
      // ignore
    }
  };

  const activePairing = pairings.find((p) => p.hubId === activeHubId) ?? null;
  const isConnected = connectionStatus === 'connected';
  const nextLocale: Locale = locale === 'en' ? 'zh-CN' : 'en';

  // Metadata for currently active chat / terminal view.
  const activeChatKey = selectedChatId && selectedChatMachineId ? sessionKey(selectedChatMachineId, selectedChatId) : null;
  const activeChatTimeline = activeChatKey ? (chatTimelines[activeChatKey] ?? null) : null;
  const activeChatState = selectedChatId && selectedChatMachineId ? chatStates[selectedChatMachineId]?.[selectedChatId] : undefined;
  const activeChatWorkspace = useMemo(() => {
    if (!selectedChatId || !selectedChatMachineId) return null;
    return workspaces.find((w) => w.agents.some((a) => a.machineId === selectedChatMachineId && a.chatId === selectedChatId)) ?? null;
  }, [workspaces, selectedChatId, selectedChatMachineId]);

  const activeTermKey = selectedTerminalId && selectedTerminalMachineId ? sessionKey(selectedTerminalMachineId, selectedTerminalId) : null;
  const activeTermMeta = activeTermKey ? terminalViews[activeTermKey] : undefined;
  const activeTermRec =
    selectedTerminalId && selectedTerminalMachineId ? terminalRecords[selectedTerminalMachineId]?.[selectedTerminalId] : undefined;
  const activeTermWorkspace = useMemo(() => {
    if (!selectedTerminalId || !selectedTerminalMachineId) return null;
    return (
      workspaces.find(
        (w) =>
          w.agents.some((a) => a.machineId === selectedTerminalMachineId && a.terminal === selectedTerminalId) ||
          w.terminals.some((term) => term.machineId === selectedTerminalMachineId && term.terminal === selectedTerminalId),
      ) ?? null
    );
  }, [workspaces, selectedTerminalId, selectedTerminalMachineId]);

  const renderedTerminalLines = useMemo(() => {
    if (!activeTermKey) return null;
    const screen = vtScreensRef.current.get(activeTermKey);
    return screen ? screen.renderLines() : null;
    // Re-evaluate whenever output/resize increments activeTermMeta.version.
  }, [activeTermKey, activeTermMeta?.version]);

  const sessionTabTarget = lastActiveSession ?? (selectedChatId ? 'chat' : selectedTerminalId ? 'terminal' : 'chat');
  const isSessionTabActive = tab === 'chat' || tab === 'terminal';

  return (
    <div className="mobile-shell" data-locale={locale}>
      <header className="top-bar">
        <div className="brand-pill">
          <img className="brand-logo" src="/icon.svg" alt={APP_NAME} />
          <button type="button" className="hub-chip" onClick={() => setTab('hubs')}>
            <span className={`status-dot ${connectionStatus}`} />
            <span>{activePairing ? activePairing.hubName : APP_NAME}</span>
          </button>
        </div>

        <div className="top-actions">
          <button type="button" className="icon-btn" aria-label={t('settings.language')} onClick={() => setLocaleChoice(nextLocale)}>
            {locale === 'en' ? '中文' : 'EN'}
          </button>
          <button type="button" className="icon-btn" aria-label={t('settings.theme')} onClick={toggleTheme}>
            {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
          </button>
        </div>
      </header>

      <div className="connection-strip">
        <div className="badge-row">
          <span className={`pill ${isConnected ? 'ok' : connectionStatus === 'revoked' ? 'danger' : ''}`}>
            {t(`status.${connectionStatus}`)}
          </span>
          {transportKind && <span className="pill">{t(`status.transport.${transportKind}`)}</span>}
          {noiseVerified && (
            <span className="pill ok">
              <ShieldCheck size={11} />
              {t('status.noiseVerified')}
            </span>
          )}
        </div>
        {statusMessage && <span className="error-text">{statusMessage}</span>}
      </div>

      {liveBanner && (
        <div className={`live-banner ${liveBanner.kind}`} role="status">
          <div className="live-banner-body">
            <div className="live-banner-title">
              <span className={`status-dot ${liveBanner.kind}`} />
              <span>{liveBanner.title}</span>
            </div>
            <div className="live-banner-sub">{liveBanner.subtitle}</div>
          </div>
          <div className="live-banner-actions">
            <button
              type="button"
              className="btn sm primary"
              onClick={() => {
                const b = liveBanner;
                setLiveBanner(null);
                if (b.source === 'chat' && b.chatId) {
                  openChatSession(b.machineId, b.chatId);
                } else if (b.source === 'terminal' && b.terminal) {
                  openTerminalSession(b.machineId, b.terminal);
                }
              }}
            >
              {t('banner.open')}
            </button>
            <button type="button" className="icon-btn" aria-label={t('pair.cancel')} onClick={() => setLiveBanner(null)}>
              <X size={14} />
            </button>
          </div>
        </div>
      )}

      <UncertainBanner
        items={uncertainActions}
        connected={isConnected}
        onExplicitRetry={(id) => {
          try {
            const { promise } = opsRef.current!.explicitlyResendUncertainAction(id);
            void promise.catch(() => {});
          } catch (err) {
            setQueueError(err instanceof Error ? err.message : String(err));
          }
        }}
        onDismiss={(id) => {
          opsRef.current!.dismissUncertainAction(id);
        }}
      />

      {tab === 'workspaces' && (
        <WorkspacesView
          connected={isConnected}
          connectionStatus={connectionStatus}
          activeHubName={activePairing?.hubName ?? null}
          hasPairings={pairings.length > 0}
          syncing={syncing}
          machines={machines}
          workspaces={workspaces}
          selectedWorkspaceKey={selectedWorkspaceKey}
          onSelectWorkspace={selectWorkspace}
          onOpenChat={(agent: WorkspaceAgentItem) => {
            if (agent.chatId) {
              openChatSession(agent.machineId, agent.chatId, {
                workspaceKey: agent.workspaceKey,
                title: agent.title,
                agentKind: agent.agent,
              });
            }
          }}
          onOpenTerminal={(target) => {
            openTerminalSession(target.machineId, target.terminal, { workspaceKey: target.workspaceKey });
          }}
          onRefresh={() => {
            void syncAllHubData(true);
          }}
          onGoHubs={() => setTab('hubs')}
        />
      )}

      {tab === 'inbox' && (
        <InboxView
          items={derivedInbox}
          connected={isConnected}
          notificationPermission={notifyPerm}
          onEnableNotifications={() => {
            void handleEnableLocalNotifications();
          }}
          onOpenChat={(chatId, machineId) => {
            const mId = machineId ?? derivedInbox.find((i) => i.chatId === chatId)?.machineId ?? 'local';
            openChatSession(mId, chatId);
          }}
          onOpenTerminal={(termId, machineId) => {
            const mId = machineId ?? derivedInbox.find((i) => i.terminal === termId)?.machineId ?? 'local';
            openTerminalSession(mId, termId);
          }}
          onMarkSeen={(id) => {
            markInboxSeenLocal(id);
            const item = derivedInbox.find((i) => i.id === id);
            if (isConnected && item?.chatId && item.seq) {
              try {
                void opsRef.current!.markInboxSeen(item.machineId, item.chatId, item.seq).promise.catch(() => {});
              } catch {
                // ignore if queue full
              }
            }
          }}
          onQuickApproval={handleQuickApproval}
        />
      )}

      {tab === 'chat' && (
        <ChatView
          chatId={selectedChatId}
          title={activeChatState?.title || activeChatTimeline?.title}
          agentKind={activeChatState?.kind || activeChatTimeline?.agentKind}
          status={activeChatState ? normalizeAgentStatus(activeChatState.status, activeChatState.state, activeChatState.unread) : undefined}
          workspaceTitle={activeChatWorkspace?.title}
          timeline={activeChatTimeline}
          messages={chatMessages}
          draft={chatDrafts[selectedChatId ?? 'default'] ?? ''}
          connected={isConnected}
          queueError={queueError}
          onBack={() => {
            if (activeChatWorkspace) selectWorkspace(activeChatWorkspace.key);
            setTab('workspaces');
          }}
          onDraftChange={(val) => setChatDraft(selectedChatId ?? 'default', val)}
          onSend={handleSendChat}
          onCancelTurn={handleCancelTurn}
          onApprovalDecision={(approvalId, decision, optionId) =>
            handleApproval(approvalId, decision, selectedChatId ?? 'default', selectedChatMachineId ?? 'local', optionId)
          }
          onAnswerQuestion={handleAnswerQuestion}
        />
      )}

      {tab === 'terminal' && (
        <TerminalView
          terminals={terminals}
          selectedTerminalId={selectedTerminalId}
          activeTitle={activeTermRec ? terminalDisplayName(activeTermRec) : undefined}
          workspaceTitle={activeTermWorkspace?.title}
          agentKind={typeof activeTermRec?.agent === 'string' && activeTermRec.agent ? activeTermRec.agent : undefined}
          agentStatus={
            typeof activeTermRec?.agent === 'string' && activeTermRec.agent ? normalizeAgentStatus(activeTermRec.agent_status) : undefined
          }
          subscribed={activeTermMeta?.subscribed}
          renderedLines={renderedTerminalLines}
          cols={activeTermMeta?.cols}
          rows={activeTermMeta?.rows}
          connected={isConnected}
          queueError={queueError}
          onBack={() => {
            if (activeTermWorkspace) selectWorkspace(activeTermWorkspace.key);
            setTab('workspaces');
          }}
          onSelectTerminal={(id) => {
            const pane = terminals.find((term) => term.id === id);
            openTerminalSession(pane?.machineId ?? selectedTerminalMachineId ?? 'local', id);
          }}
          onSendInput={handleTerminalInput}
          onFitPhone={handleFitTerminalToPhone}
        />
      )}

      {tab === 'hubs' && (
        <HubsView
          cloudEnabled={cloud !== null}
          cloudInfo={cloudInfo}
          cloudPublicUrl={cloudPublicUrl}
          account={account}
          mfaPending={mfaPending}
          directoryHubs={directoryHubs}
          pairings={pairings}
          activeHubId={activeHubId}
          namespaceAccountId={namespaceAccountId}
          leaseExpiresAt={leaseExpiresAt}
          connected={isConnected}
          pushConfigured={Boolean(effectiveVapidPublicKey)}
          onLogin={handleLogin}
          onVerifyMfa={handleVerifyMfa}
          onOidcLogin={handleOidcLogin}
          onLogout={handleLogout}
          onRefreshDirectoryHubs={handleRefreshDirectoryHubs}
          onPair={handlePair}
          onCancelPair={handleCancelPair}
          onSelectHub={(hubId) => {
            if (hubId !== activeHubId) {
              disconnectActiveHub(false);
              opsRef.current?.replaceUncertainActions([]);
              setActiveHub(hubId);
            }
          }}
          onConnectHub={(p) => connectToHub(p)}
          onDisconnectHub={() => disconnectActiveHub(true)}
          onRemovePairing={handleRemovePairing}
          onEnablePush={handleEnablePush}
          onDisablePush={handleDisablePush}
        />
      )}

      <nav className="bottom-nav" aria-label="Primary navigation">
        <button type="button" className={`nav-item ${tab === 'workspaces' ? 'active' : ''}`} onClick={() => setTab('workspaces')}>
          <FolderGit2 size={19} />
          <span>{t('nav.workspaces')}</span>
        </button>

        <button type="button" className={`nav-item ${tab === 'inbox' ? 'active' : ''}`} onClick={() => setTab('inbox')}>
          <Bell size={19} />
          <span>{t('nav.inbox')}</span>
          {unreadAttention > 0 && <span className="nav-badge">{unreadAttention > 99 ? '99+' : unreadAttention}</span>}
        </button>

        <button type="button" className={`nav-item ${isSessionTabActive ? 'active' : ''}`} onClick={() => setTab(sessionTabTarget)}>
          {sessionTabTarget === 'terminal' ? <TerminalIcon size={19} /> : <MessageSquare size={19} />}
          <span>{sessionTabTarget === 'terminal' ? t('nav.terminal') : t('nav.chat')}</span>
        </button>

        <button type="button" className={`nav-item ${tab === 'hubs' ? 'active' : ''}`} onClick={() => setTab('hubs')}>
          <Server size={19} />
          <span>{t('nav.hubs')}</span>
        </button>
      </nav>
    </div>
  );
}

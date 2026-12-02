import { create } from 'zustand';
import type { CloudUser } from '../auth/cloudClient.ts';
import { getLocale, setLocale, type Locale } from '../i18n/index.ts';
import {
  EMPTY_CHAT_TIMELINE,
  appendOptimisticUserPrompt,
  applyChatEvent,
  setApprovalItemStatus,
  setQuestionItemStatus,
  type ChatTimelineState,
} from '../model/chatTimeline.ts';
import {
  applyTerminalProtocolMessage,
  type HubChatState,
  type HubMachineState,
  type HubTerminalRecord,
  type ParsedLayoutWorkspace,
  type PendingApprovalHint,
} from '../model/workspaces.ts';
import type { HubPairingRecord, UncertainActionRecord } from '../storage/idb.ts';

export type MobileTab = 'workspaces' | 'inbox' | 'chat' | 'terminal' | 'hubs';
export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'revoked';

export interface AttentionInboxItem {
  readonly id: string;
  readonly hubId: string;
  readonly machineId: string;
  readonly machineLabel: string;
  readonly agent: string;
  readonly displayAgent: string;
  readonly kind: 'blocked' | 'done' | 'approval' | 'mention';
  readonly title: string;
  readonly body: string;
  readonly chatId?: string;
  /** The chat's last sequence number this item shows: marking it seen tells
   * the Hub the chat was seen up to it. */
  readonly seq?: number;
  readonly terminal?: string;
  readonly approvalId?: string;
  readonly seen: boolean;
  readonly timestamp: number;
}

export interface MobileChatMessage {
  readonly id: string;
  readonly chatId: string;
  readonly role: 'user' | 'agent' | 'approval';
  readonly text: string;
  readonly approvalId?: string;
  readonly approvalStatus?: 'pending' | 'approved' | 'denied' | 'uncertain';
  readonly timestamp: number;
}

export interface MobileTerminalPane {
  readonly id: string;
  readonly machineId: string;
  readonly title: string;
  readonly subscribed: boolean;
  readonly lines: readonly string[];
}

export interface TerminalViewMeta {
  readonly machineId: string;
  readonly terminal: string;
  readonly cols: number;
  readonly rows: number;
  readonly subscribed: boolean;
  readonly version: number;
}

export interface LiveNotificationBanner {
  readonly id: string;
  readonly kind: 'blocked' | 'done';
  readonly source: 'chat' | 'terminal';
  readonly agentLabel: string;
  readonly title: string;
  readonly subtitle: string;
  readonly machineId: string;
  readonly chatId?: string;
  readonly terminal?: string;
}

export const sessionKey = (machineId: string, id: string): string => `${machineId}:${id}`;

export interface MobileAppState {
  locale: Locale;
  theme: 'dark' | 'light';
  tab: MobileTab;
  lastActiveSession: 'chat' | 'terminal' | null;
  account: CloudUser | null;
  pairings: readonly HubPairingRecord[];
  activeHubId: string | null;
  connectionStatus: ConnectionStatus;
  transportKind: 'rtc' | 'wss' | null;
  noiseVerified: boolean;
  leaseExpiresAt: number | null;
  syncing: boolean;

  // Live Hub data (strictly cleared on Hub / Account switch)
  machines: readonly HubMachineState[];
  layouts: Readonly<Record<string, readonly ParsedLayoutWorkspace[]>>;
  terminalRecords: Readonly<Record<string, Readonly<Record<string, HubTerminalRecord>>>>;
  chatStates: Readonly<Record<string, Readonly<Record<string, HubChatState>>>>;
  pendingApprovals: Readonly<Record<string, PendingApprovalHint>>;
  locallySeenIds: readonly string[];

  // Navigation & interaction selection
  selectedWorkspaceKey: string | null;
  selectedChatId: string | null;
  selectedChatMachineId: string | null;
  chatTimelines: Readonly<Record<string, ChatTimelineState>>;
  chatMessages: readonly MobileChatMessage[];
  chatDrafts: Readonly<Record<string, string>>;
  selectedTerminalId: string | null;
  selectedTerminalMachineId: string | null;
  terminalViews: Readonly<Record<string, TerminalViewMeta>>;
  terminals: readonly MobileTerminalPane[];

  // Legacy/override inbox list (merged with derived live inbox)
  inbox: readonly AttentionInboxItem[];
  liveBanner: LiveNotificationBanner | null;
  uncertainActions: readonly UncertainActionRecord[];
  statusMessage: string | null;

  setLocaleChoice: (locale: Locale) => void;
  toggleTheme: () => void;
  setTab: (tab: MobileTab) => void;
  setAccount: (account: CloudUser | null) => void;
  setPairings: (pairings: readonly HubPairingRecord[]) => void;
  setActiveHub: (hubId: string | null) => void;
  setConnection: (patch: {
    status: ConnectionStatus;
    transportKind?: 'rtc' | 'wss' | null;
    noiseVerified?: boolean;
    leaseExpiresAt?: number | null;
  }) => void;
  setSyncing: (syncing: boolean) => void;

  setMachines: (machines: readonly HubMachineState[]) => void;
  upsertMachine: (machine: HubMachineState) => void;
  setMachineLayout: (machineId: string, workspaces: readonly ParsedLayoutWorkspace[]) => void;
  setMachineTerminals: (machineId: string, records: readonly HubTerminalRecord[]) => void;
  applyMachineTerminalMsg: (machineId: string, msg: Record<string, unknown>) => void;
  applyTerminalAgentUpdate: (
    machineId: string,
    terminal: string,
    patch: { readonly agent?: string | null; readonly agent_status?: string | null; readonly title?: string },
  ) => void;
  setAllChatStates: (byMachine: Readonly<Record<string, Readonly<Record<string, HubChatState>>>>) => void;
  applyMachineChatStates: (machineId: string, states: readonly HubChatState[], full: boolean) => void;
  setPendingApproval: (machineId: string, chatId: string, hint: PendingApprovalHint | null) => void;

  selectWorkspace: (key: string | null) => void;
  setInbox: (items: readonly AttentionInboxItem[]) => void;
  markInboxSeenLocal: (id: string) => void;
  setLiveBanner: (banner: LiveNotificationBanner | null) => void;

  selectChat: (chatId: string | null, machineId?: string | null) => void;
  resetChatTimeline: (machineId: string, chatId: string, meta?: { readonly title?: string; readonly agentKind?: string }) => void;
  applyChatTimelineEvent: (machineId: string, chatId: string, ev: Record<string, unknown>) => void;
  addOptimisticChatPrompt: (machineId: string, chatId: string, text: string, clientId: string) => void;
  appendChatMessage: (msg: MobileChatMessage) => void;
  updateApprovalStatus: (
    approvalId: string,
    status: 'pending' | 'approved' | 'denied' | 'uncertain',
    target?: { readonly machineId: string; readonly chatId: string },
  ) => void;
  updateQuestionStatus: (
    machineId: string,
    chatId: string,
    questionId: string,
    status: 'pending' | 'answered' | 'cancelled' | 'uncertain',
    answers?: Readonly<Record<string, readonly string[]>>,
  ) => void;
  setChatDraft: (chatId: string, text: string) => void;

  selectTerminal: (terminalId: string | null, machineId?: string | null) => void;
  setTerminalViewMeta: (
    machineId: string,
    terminal: string,
    patch: Partial<Pick<TerminalViewMeta, 'cols' | 'rows' | 'subscribed'>> & { readonly bumpVersion?: boolean },
  ) => void;
  appendTerminalOutput: (terminalId: string, chunk: string) => void;
  setUncertainActions: (items: readonly UncertainActionRecord[]) => void;
  setStatusMessage: (msg: string | null) => void;
  resetNamespaceData: () => void;
}

function emptyHubData() {
  return {
    syncing: false,
    machines: [] as readonly HubMachineState[],
    layouts: {} as Readonly<Record<string, readonly ParsedLayoutWorkspace[]>>,
    terminalRecords: {} as Readonly<Record<string, Readonly<Record<string, HubTerminalRecord>>>>,
    chatStates: {} as Readonly<Record<string, Readonly<Record<string, HubChatState>>>>,
    pendingApprovals: {} as Readonly<Record<string, PendingApprovalHint>>,
    locallySeenIds: [] as readonly string[],
    selectedWorkspaceKey: null as string | null,
    inbox: [] as readonly AttentionInboxItem[],
    liveBanner: null as LiveNotificationBanner | null,
    selectedChatId: null as string | null,
    selectedChatMachineId: null as string | null,
    chatTimelines: {} as Readonly<Record<string, ChatTimelineState>>,
    chatMessages: [] as readonly MobileChatMessage[],
    chatDrafts: {} as Readonly<Record<string, string>>,
    selectedTerminalId: null as string | null,
    selectedTerminalMachineId: null as string | null,
    terminalViews: {} as Readonly<Record<string, TerminalViewMeta>>,
    terminals: [] as readonly MobileTerminalPane[],
    lastActiveSession: null as 'chat' | 'terminal' | null,
    uncertainActions: [] as readonly UncertainActionRecord[],
  };
}

export const useMobileStore = create<MobileAppState>((set) => ({
  locale: getLocale(),
  theme: 'dark',
  tab: 'workspaces',
  account: null,
  pairings: [],
  activeHubId: null,
  connectionStatus: 'disconnected',
  transportKind: null,
  noiseVerified: false,
  leaseExpiresAt: null,
  statusMessage: null,
  ...emptyHubData(),

  setLocaleChoice(locale) {
    setLocale(locale);
    set({ locale });
  },
  toggleTheme() {
    set((s) => {
      const next = s.theme === 'dark' ? 'light' : 'dark';
      if (typeof document !== 'undefined') {
        document.documentElement.dataset.theme = next;
      }
      return { theme: next };
    });
  },
  setTab(tab) {
    set((s) => ({
      tab,
      ...(tab === 'chat' || tab === 'terminal' ? { lastActiveSession: tab } : {}),
      // Clear non-urgent toast when user opens inbox.
      ...(tab === 'inbox' && s.liveBanner?.kind === 'done' ? { liveBanner: null } : {}),
    }));
  },
  setAccount(account) {
    set({
      account,
      pairings: [],
      activeHubId: null,
      connectionStatus: 'disconnected',
      transportKind: null,
      noiseVerified: false,
      leaseExpiresAt: null,
      ...emptyHubData(),
    });
  },
  setPairings(pairings) {
    set({ pairings });
  },
  setActiveHub(hubId) {
    set({
      activeHubId: hubId,
      // Strictly clear in-memory Hub workspace state when switching Hubs (PLAN.md §8.4).
      ...emptyHubData(),
      connectionStatus: 'disconnected',
      transportKind: null,
      noiseVerified: false,
      leaseExpiresAt: null,
    });
  },
  setConnection(patch) {
    set((s) => ({
      connectionStatus: patch.status,
      transportKind: patch.transportKind !== undefined ? patch.transportKind : s.transportKind,
      noiseVerified: patch.noiseVerified !== undefined ? patch.noiseVerified : s.noiseVerified,
      leaseExpiresAt: patch.leaseExpiresAt !== undefined ? patch.leaseExpiresAt : s.leaseExpiresAt,
    }));
  },
  setSyncing(syncing) {
    set({ syncing });
  },

  setMachines(machines) {
    set({ machines });
  },
  upsertMachine(machine) {
    set((s) => {
      const idx = s.machines.findIndex((m) => m.id === machine.id);
      if (idx < 0) return { machines: [...s.machines, machine] };
      const next = [...s.machines];
      next[idx] = machine;
      return { machines: next };
    });
  },
  setMachineLayout(machineId, workspaces) {
    set((s) => ({ layouts: { ...s.layouts, [machineId]: workspaces } }));
  },
  setMachineTerminals(machineId, records) {
    set((s) => {
      const byAddr: Record<string, HubTerminalRecord> = {};
      for (const r of records) {
        if (r && typeof r.address === 'string' && r.address) byAddr[r.address] = r;
      }
      return { terminalRecords: { ...s.terminalRecords, [machineId]: byAddr } };
    });
  },
  applyMachineTerminalMsg(machineId, msg) {
    set((s) => {
      const prev = s.terminalRecords[machineId] ?? {};
      const next = applyTerminalProtocolMessage(prev, msg);
      if (!next) return s;
      return { terminalRecords: { ...s.terminalRecords, [machineId]: next } };
    });
  },
  applyTerminalAgentUpdate(machineId, terminal, patch) {
    set((s) => {
      const prevMachine = s.terminalRecords[machineId] ?? {};
      const prev = prevMachine[terminal] ?? { address: terminal, state: 'live' };
      const updated: Record<string, unknown> = { ...prev };
      if (patch.agent === null || patch.agent === '') {
        delete updated.agent;
        delete updated.agent_status;
      } else if (typeof patch.agent === 'string') {
        updated.agent = patch.agent;
        if (typeof patch.agent_status === 'string') updated.agent_status = patch.agent_status;
      }
      if (patch.title) updated.title = patch.title;
      return {
        terminalRecords: {
          ...s.terminalRecords,
          [machineId]: { ...prevMachine, [terminal]: updated as HubTerminalRecord },
        },
      };
    });
  },
  setAllChatStates(byMachine) {
    set({ chatStates: byMachine });
  },
  applyMachineChatStates(machineId, states, full) {
    set((s) => {
      const nextMachine: Record<string, HubChatState> = full ? {} : { ...(s.chatStates[machineId] ?? {}) };
      for (const st of states) {
        if (st.state === 'deleted') {
          delete nextMachine[st.id];
        } else {
          nextMachine[st.id] = st;
        }
      }
      // Clear local seen override if a chat transitioned back to unread/done with a newer seq.
      const nextSeen = s.locallySeenIds.filter((id) => {
        const prefix = `chat:${machineId}:`;
        if (!id.startsWith(prefix)) return true;
        const chatId = id.slice(prefix.length);
        const updated = nextMachine[chatId];
        return updated ? updated.status !== 'working' : false;
      });
      return {
        chatStates: { ...s.chatStates, [machineId]: nextMachine },
        locallySeenIds: nextSeen,
      };
    });
  },
  setPendingApproval(machineId, chatId, hint) {
    set((s) => {
      const key = sessionKey(machineId, chatId);
      const next = { ...s.pendingApprovals };
      if (hint) next[key] = hint;
      else delete next[key];
      return { pendingApprovals: next };
    });
  },

  selectWorkspace(key) {
    set({ selectedWorkspaceKey: key });
  },
  setInbox(items) {
    set({ inbox: items });
  },
  markInboxSeenLocal(id) {
    set((s) => ({
      inbox: s.inbox.map((item) => (item.id === id ? { ...item, seen: true } : item)),
      locallySeenIds: s.locallySeenIds.includes(id) ? s.locallySeenIds : [...s.locallySeenIds, id],
    }));
  },
  setLiveBanner(banner) {
    set({ liveBanner: banner });
  },

  selectChat(chatId, machineId) {
    set((s) => ({
      selectedChatId: chatId,
      selectedChatMachineId: machineId !== undefined ? machineId : chatId ? s.selectedChatMachineId : null,
      ...(chatId ? { lastActiveSession: 'chat' as const } : {}),
    }));
  },
  resetChatTimeline(machineId, chatId, meta) {
    set((s) => {
      const key = sessionKey(machineId, chatId);
      return {
        chatTimelines: {
          ...s.chatTimelines,
          [key]: {
            ...EMPTY_CHAT_TIMELINE,
            title: meta?.title ?? s.chatTimelines[key]?.title ?? '',
            agentKind: meta?.agentKind ?? s.chatTimelines[key]?.agentKind ?? '',
          },
        },
      };
    });
  },
  applyChatTimelineEvent(machineId, chatId, ev) {
    set((s) => {
      const key = sessionKey(machineId, chatId);
      const cur = s.chatTimelines[key] ?? EMPTY_CHAT_TIMELINE;
      const next = applyChatEvent(cur, ev);
      if (next === cur) return s;
      return {
        chatTimelines: { ...s.chatTimelines, [key]: next },
      };
    });
  },
  addOptimisticChatPrompt(machineId, chatId, text, clientId) {
    set((s) => {
      const key = sessionKey(machineId, chatId);
      const cur = s.chatTimelines[key] ?? EMPTY_CHAT_TIMELINE;
      return {
        chatTimelines: {
          ...s.chatTimelines,
          [key]: appendOptimisticUserPrompt(cur, { text, clientId }),
        },
      };
    });
  },
  appendChatMessage(msg) {
    set((s) => ({ chatMessages: [...s.chatMessages, msg] }));
  },
  updateApprovalStatus(approvalId, status, target) {
    set((s) => {
      const nextMessages = s.chatMessages.map((m) => (m.approvalId === approvalId ? { ...m, approvalStatus: status } : m));
      let nextTimelines = s.chatTimelines;
      const targetKey = target ? sessionKey(target.machineId, target.chatId) : null;
      if (targetKey && s.chatTimelines[targetKey]) {
        nextTimelines = {
          ...s.chatTimelines,
          [targetKey]: setApprovalItemStatus(s.chatTimelines[targetKey]!, approvalId, status),
        };
      } else {
        for (const [k, tl] of Object.entries(s.chatTimelines)) {
          const updated = setApprovalItemStatus(tl, approvalId, status);
          if (updated !== tl) {
            if (nextTimelines === s.chatTimelines) nextTimelines = { ...s.chatTimelines };
            nextTimelines = { ...nextTimelines, [k]: updated };
          }
        }
      }
      return { chatMessages: nextMessages, chatTimelines: nextTimelines };
    });
  },
  updateQuestionStatus(machineId, chatId, questionId, status, answers) {
    set((s) => {
      const key = sessionKey(machineId, chatId);
      const cur = s.chatTimelines[key];
      if (!cur) return s;
      const updated = setQuestionItemStatus(cur, questionId, status, answers);
      if (updated === cur) return s;
      return { chatTimelines: { ...s.chatTimelines, [key]: updated } };
    });
  },
  setChatDraft(chatId, text) {
    set((s) => ({ chatDrafts: { ...s.chatDrafts, [chatId]: text } }));
  },

  selectTerminal(terminalId, machineId) {
    set((s) => ({
      selectedTerminalId: terminalId,
      selectedTerminalMachineId: machineId !== undefined ? machineId : terminalId ? s.selectedTerminalMachineId : null,
      ...(terminalId ? { lastActiveSession: 'terminal' as const } : {}),
    }));
  },
  setTerminalViewMeta(machineId, terminal, patch) {
    set((s) => {
      const key = sessionKey(machineId, terminal);
      const prev = s.terminalViews[key] ?? {
        machineId,
        terminal,
        cols: 80,
        rows: 24,
        subscribed: false,
        version: 0,
      };
      const next: TerminalViewMeta = {
        machineId,
        terminal,
        cols: patch.cols ?? prev.cols,
        rows: patch.rows ?? prev.rows,
        subscribed: patch.subscribed ?? prev.subscribed,
        version: patch.bumpVersion ? prev.version + 1 : prev.version,
      };
      return { terminalViews: { ...s.terminalViews, [key]: next } };
    });
  },
  appendTerminalOutput(terminalId, chunk) {
    set((s) => ({
      terminals: s.terminals.map((term) => (term.id === terminalId ? { ...term, lines: [...term.lines.slice(-400), chunk] } : term)),
    }));
  },
  setUncertainActions(items) {
    set({ uncertainActions: items });
  },
  setStatusMessage(msg) {
    set({ statusMessage: msg });
  },
  resetNamespaceData() {
    set(emptyHubData());
  },
}));

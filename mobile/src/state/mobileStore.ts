import { create } from 'zustand';
import type { CloudAccount } from '../auth/cloudClient.ts';
import { getLocale, setLocale, type Locale } from '../i18n/index.ts';
import type { HubPairingRecord, UncertainActionRecord } from '../storage/idb.ts';

export type MobileTab = 'inbox' | 'chat' | 'terminal' | 'hubs';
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

export interface MobileAppState {
  locale: Locale;
  theme: 'dark' | 'light';
  tab: MobileTab;
  account: CloudAccount | null;
  pairings: readonly HubPairingRecord[];
  activeHubId: string | null;
  connectionStatus: ConnectionStatus;
  transportKind: 'rtc' | 'wss' | null;
  noiseVerified: boolean;
  leaseExpiresAt: number | null;
  inbox: readonly AttentionInboxItem[];
  selectedChatId: string | null;
  chatMessages: readonly MobileChatMessage[];
  chatDrafts: Readonly<Record<string, string>>;
  selectedTerminalId: string | null;
  terminals: readonly MobileTerminalPane[];
  uncertainActions: readonly UncertainActionRecord[];
  statusMessage: string | null;

  setLocaleChoice: (locale: Locale) => void;
  toggleTheme: () => void;
  setTab: (tab: MobileTab) => void;
  setAccount: (account: CloudAccount | null) => void;
  setPairings: (pairings: readonly HubPairingRecord[]) => void;
  setActiveHub: (hubId: string | null) => void;
  setConnection: (patch: {
    status: ConnectionStatus;
    transportKind?: 'rtc' | 'wss' | null;
    noiseVerified?: boolean;
    leaseExpiresAt?: number | null;
  }) => void;
  setInbox: (items: readonly AttentionInboxItem[]) => void;
  markInboxSeenLocal: (id: string) => void;
  selectChat: (chatId: string | null) => void;
  appendChatMessage: (msg: MobileChatMessage) => void;
  updateApprovalStatus: (approvalId: string, status: 'pending' | 'approved' | 'denied' | 'uncertain') => void;
  setChatDraft: (chatId: string, text: string) => void;
  selectTerminal: (terminalId: string | null) => void;
  appendTerminalOutput: (terminalId: string, chunk: string) => void;
  setUncertainActions: (items: readonly UncertainActionRecord[]) => void;
  setStatusMessage: (msg: string | null) => void;
  resetNamespaceData: () => void;
}

export const useMobileStore = create<MobileAppState>((set) => ({
  locale: getLocale(),
  theme: 'dark',
  tab: 'inbox',
  account: null,
  pairings: [],
  activeHubId: null,
  connectionStatus: 'disconnected',
  transportKind: null,
  noiseVerified: false,
  leaseExpiresAt: null,
  inbox: [],
  selectedChatId: null,
  chatMessages: [],
  chatDrafts: {},
  selectedTerminalId: null,
  terminals: [],
  uncertainActions: [],
  statusMessage: null,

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
    set({ tab });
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
      inbox: [],
      selectedChatId: null,
      chatMessages: [],
      chatDrafts: {},
      selectedTerminalId: null,
      terminals: [],
      uncertainActions: [],
    });
  },
  setPairings(pairings) {
    set({ pairings });
  },
  setActiveHub(hubId) {
    set({
      activeHubId: hubId,
      // Strictly clear in-memory Hub workspace state when switching Hubs (PLAN.md §8.4).
      inbox: [],
      selectedChatId: null,
      chatMessages: [],
      chatDrafts: {},
      selectedTerminalId: null,
      terminals: [],
      uncertainActions: [],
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
  setInbox(items) {
    set({ inbox: items });
  },
  markInboxSeenLocal(id) {
    set((s) => ({
      inbox: s.inbox.map((item) => (item.id === id ? { ...item, seen: true } : item)),
    }));
  },
  selectChat(chatId) {
    set({ selectedChatId: chatId });
  },
  appendChatMessage(msg) {
    set((s) => ({ chatMessages: [...s.chatMessages, msg] }));
  },
  updateApprovalStatus(approvalId, status) {
    set((s) => ({
      chatMessages: s.chatMessages.map((m) => (m.approvalId === approvalId ? { ...m, approvalStatus: status } : m)),
    }));
  },
  setChatDraft(chatId, text) {
    set((s) => ({ chatDrafts: { ...s.chatDrafts, [chatId]: text } }));
  },
  selectTerminal(terminalId) {
    set({ selectedTerminalId: terminalId });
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
    set({
      inbox: [],
      selectedChatId: null,
      chatMessages: [],
      chatDrafts: {},
      selectedTerminalId: null,
      terminals: [],
      uncertainActions: [],
    });
  },
}));

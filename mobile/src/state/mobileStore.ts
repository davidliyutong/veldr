import { create } from 'zustand';
import { setClientScope } from '../../../web/src/lib/clientScope.ts';
import { basePage, HOME_STACK, type NavStack } from '../app/nav.ts';
import type { CloudUser } from '../auth/cloudClient.ts';
import { getLocale, setLocale, type Locale } from '../i18n/index.ts';
import {
  applyTerminalProtocolMessage,
  type HubChatState,
  type HubMachineState,
  type HubTerminalRecord,
  type ParsedLayoutWorkspace,
  type PendingApprovalHint,
} from '../model/workspaces.ts';
import type { HubPairingRecord, UncertainActionRecord } from '../storage/idb.ts';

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

/** What was just done, said with the Undo that puts it back where the app
 * can (else said alone: what came of an action on several rows). */
export interface UndoNotice {
  readonly id: number;
  readonly text: string;
  readonly undo?: () => void;
}

let undoSeq = 0;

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
  /** Where the user is: the places entered, the home list at the bottom
   * (app/nav.ts; app/navigation.ts keeps it in step with the history). */
  nav: NavStack;
  account: CloudUser | null;
  pairings: readonly HubPairingRecord[];
  activeHubId: string | null;
  connectionStatus: ConnectionStatus;
  transportKind: 'rtc' | 'wss' | null;
  noiseVerified: boolean;
  leaseExpiresAt: number | null;
  syncing: boolean;
  /** Error text from the last hub sync read failure (cleared on retry/success or hub switch). */
  syncError: string | null;

  // Live Hub data (strictly cleared on Hub / Account switch)
  machines: readonly HubMachineState[];
  layouts: Readonly<Record<string, readonly ParsedLayoutWorkspace[]>>;
  /** The ready machines on which no terminal core runs, as the layout's
   * read last found them (the Hub starts none for the phone's reads): no
   * session is open there. */
  coreless: Readonly<Record<string, true>>;
  terminalRecords: Readonly<Record<string, Readonly<Record<string, HubTerminalRecord>>>>;
  chatStates: Readonly<Record<string, Readonly<Record<string, HubChatState>>>>;
  pendingApprovals: Readonly<Record<string, PendingApprovalHint>>;
  locallySeenIds: readonly string[];

  // The chat and the terminal shown last (the page of the stack's).
  selectedChatId: string | null;
  selectedChatMachineId: string | null;
  selectedTerminalId: string | null;
  selectedTerminalMachineId: string | null;

  // Legacy/override inbox list (merged with derived live inbox)
  inbox: readonly AttentionInboxItem[];
  liveBanner: LiveNotificationBanner | null;
  /** What was just done that the app can put back, with its Undo
   * (ui/Notices.tsx `UndoNotice`); the active Hub's only. */
  undoNotice: UndoNotice | null;
  uncertainActions: readonly UncertainActionRecord[];
  statusMessage: string | null;
  /** Why the Hubs page was opened in place of what a notification or link
   * named: its Hub is not paired here, or its Cloud account not signed in. */
  hubsNote: 'notPaired' | 'signIn' | null;
  /** The code with which each Hub refused this phone's push target (its
   * notifications do not reach the phone), by Hub. */
  pushRefusals: Readonly<Record<string, string>>;
  /** The user's levels on the active Hub as it told them when the phone
   * connected (`hub.info`'s capabilities): the Hub's own and each
   * machine's; null until told. Below operate the phone only observes. */
  levels: HubLevels | null;

  /** The language: 'auto' follows the browser's. */
  setLocaleChoice: (choice: string) => void;
  setNav: (stack: NavStack) => void;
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
  setSyncError: (err: string | null) => void;

  setMachines: (machines: readonly HubMachineState[]) => void;
  upsertMachine: (machine: HubMachineState) => void;
  setMachineLayout: (machineId: string, workspaces: readonly ParsedLayoutWorkspace[]) => void;
  /** Records whether a terminal core runs on the machine (its layout read,
   * or `no_core`). */
  setMachineCore: (machineId: string, runs: boolean) => void;
  setMachineTerminals: (machineId: string, records: readonly HubTerminalRecord[]) => void;
  applyMachineTerminalMsg: (machineId: string, msg: Record<string, unknown>) => void;
  applyTerminalAgentUpdate: (
    machineId: string,
    terminal: string,
    patch: {
      readonly agent?: string | null;
      readonly agent_status?: string | null;
      readonly agent_status_ms?: number | null;
      readonly title?: string;
    },
  ) => void;
  setAllChatStates: (byMachine: Readonly<Record<string, Readonly<Record<string, HubChatState>>>>) => void;
  applyMachineChatStates: (machineId: string, states: readonly HubChatState[], full: boolean) => void;
  setPendingApproval: (machineId: string, chatId: string, hint: PendingApprovalHint | null) => void;

  setInbox: (items: readonly AttentionInboxItem[]) => void;
  markInboxSeenLocal: (id: string) => void;
  setLiveBanner: (banner: LiveNotificationBanner | null) => void;
  /** Says what was done, with its Undo; null takes it away. */
  showUndo: (notice: Omit<UndoNotice, 'id'> | null) => void;

  selectChat: (chatId: string | null, machineId?: string | null) => void;

  selectTerminal: (terminalId: string | null, machineId?: string | null) => void;
  setUncertainActions: (items: readonly UncertainActionRecord[]) => void;
  setStatusMessage: (msg: string | null) => void;
  setHubsNote: (note: 'notPaired' | 'signIn' | null) => void;
  /** A Hub refused the push target (code), or took it (null). */
  setPushRefusal: (hubId: string, code: string | null) => void;
  setLevels: (levels: HubLevels | null) => void;
  resetNamespaceData: () => void;
}

function emptyHubData() {
  return {
    syncing: false,
    syncError: null as string | null,
    machines: [] as readonly HubMachineState[],
    layouts: {} as Readonly<Record<string, readonly ParsedLayoutWorkspace[]>>,
    coreless: {} as Readonly<Record<string, true>>,
    terminalRecords: {} as Readonly<Record<string, Readonly<Record<string, HubTerminalRecord>>>>,
    chatStates: {} as Readonly<Record<string, Readonly<Record<string, HubChatState>>>>,
    pendingApprovals: {} as Readonly<Record<string, PendingApprovalHint>>,
    locallySeenIds: [] as readonly string[],
    inbox: [] as readonly AttentionInboxItem[],
    liveBanner: null as LiveNotificationBanner | null,
    undoNotice: null as UndoNotice | null,
    selectedChatId: null as string | null,
    selectedChatMachineId: null as string | null,
    selectedTerminalId: null as string | null,
    selectedTerminalMachineId: null as string | null,
    uncertainActions: [] as readonly UncertainActionRecord[],
    levels: null as HubLevels | null,
  };
}

/** The user's level on the Hub and on each of its machines ("view",
 * "operate", "admin"; null: none). */
export interface HubLevels {
  readonly hub: string | null;
  readonly machines: Readonly<Record<string, string | null>>;
}

/** Whether the user only observes machine m (its level, else the Hub's, is
 * view): nothing it sends there would be taken. Unknown levels do not. */
export function observesOnly(levels: HubLevels | null, m: string): boolean {
  if (!levels) return false;
  const level = m in levels.machines ? levels.machines[m] : levels.hub;
  return level === 'view';
}

/** The levels a Hub's config (`GET /api/backend/config`) tells. */
export function levelsOfConfig(config: unknown): HubLevels | null {
  if (!config || typeof config !== 'object') return null;
  const c = config as { level?: unknown; capabilities?: { level?: unknown; machines?: unknown } };
  const str = (v: unknown) => (typeof v === 'string' ? v : null);
  const machines: Record<string, string | null> = {};
  const raw = c.capabilities?.machines;
  if (raw && typeof raw === 'object') {
    for (const [id, cap] of Object.entries(raw as Record<string, unknown>)) {
      if (cap && typeof cap === 'object') machines[id] = str((cap as { level?: unknown }).level);
    }
  }
  return { hub: str(c.capabilities?.level ?? c.level), machines };
}

/** A terminal agent's session in its record (docs/features/35-agent-native-view.md). */
const SESSION_FIELDS = ['agent_session', 'agent_session_source', 'agent_session_status'] as const;

export const useMobileStore = create<MobileAppState>((set) => ({
  locale: getLocale(),
  nav: HOME_STACK,
  account: null,
  pairings: [],
  activeHubId: null,
  connectionStatus: 'disconnected',
  transportKind: null,
  noiseVerified: false,
  leaseExpiresAt: null,
  statusMessage: null,
  hubsNote: null,
  pushRefusals: {},
  ...emptyHubData(),

  setLocaleChoice(choice) {
    set({ locale: setLocale(choice) });
  },
  setNav(stack) {
    const page = basePage(stack);
    set({
      nav: stack,
      ...(page.page === 'chat' ? { selectedChatId: page.chatId, selectedChatMachineId: page.machineId } : {}),
      ...(page.page === 'terminal' ? { selectedTerminalId: page.terminal, selectedTerminalMachineId: page.machineId } : {}),
    });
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
  setSyncError(syncError) {
    set({ syncError });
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
  setMachineCore(machineId, runs) {
    set((s) => {
      if (!runs === (s.coreless[machineId] === true)) return s;
      const coreless = { ...s.coreless };
      if (runs) delete coreless[machineId];
      else coreless[machineId] = true;
      return { coreless };
    });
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
      // /ws tells the agent and its status, not its session: the terminal
      // channel's agent event (its machine followed) tells that. A session
      // of another agent, or of none, is gone.
      if (patch.agent === null || patch.agent === '' || (typeof patch.agent === 'string' && patch.agent !== prev.agent)) {
        for (const k of SESSION_FIELDS) delete updated[k];
      }
      if (patch.agent === null || patch.agent === '') {
        delete updated.agent;
        delete updated.agent_status;
        delete updated.agent_status_ms;
      } else if (typeof patch.agent === 'string') {
        updated.agent = patch.agent;
        if (typeof patch.agent_status === 'string') updated.agent_status = patch.agent_status;
        // When the status began, as the Hub tells it with every message; a
        // Hub of an earlier release tells none, and the terminal's start
        // stands in (terminalAgentChangedAt).
        if (typeof patch.agent_status_ms === 'number') updated.agent_status_ms = patch.agent_status_ms;
        else delete updated.agent_status_ms;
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
  showUndo(notice) {
    set({ undoNotice: notice ? { ...notice, id: ++undoSeq } : null });
  },

  selectChat(chatId, machineId) {
    set((s) => ({
      selectedChatId: chatId,
      selectedChatMachineId: machineId !== undefined ? machineId : chatId ? s.selectedChatMachineId : null,
    }));
  },
  selectTerminal(terminalId, machineId) {
    set((s) => ({
      selectedTerminalId: terminalId,
      selectedTerminalMachineId: machineId !== undefined ? machineId : terminalId ? s.selectedTerminalMachineId : null,
    }));
  },
  setUncertainActions(items) {
    set({ uncertainActions: items });
  },
  setHubsNote(note) {
    set({ hubsNote: note });
  },
  setPushRefusal(hubId, code) {
    set((s) => {
      if ((s.pushRefusals[hubId] ?? null) === code) return {};
      const next = { ...s.pushRefusals };
      if (code) next[hubId] = code;
      else delete next[hubId];
      return { pushRefusals: next };
    });
  },
  setLevels(levels) {
    set({ levels });
  },
  setStatusMessage(msg) {
    set({ statusMessage: msg });
  },
  resetNamespaceData() {
    set(emptyHubData());
  },
}));

/** The scope of a hub's machines, terminals and chats (its account's and its
 * own id): what the web UI's modules keep on this phone by their ids (the
 * preview's forms, the composers' drafts and inputs, reading positions,
 * web/src/lib/clientScope.ts), since another hub may have the same ids. */
export function hubScope(accountId: string, hubId: string): string {
  return `${accountId}/${hubId}`;
}

/** The scope of the hub shown, '' for none. */
function activeScope(s: MobileAppState): string {
  if (!s.activeHubId) return '';
  const accountId = s.pairings.find((p) => p.hubId === s.activeHubId)?.accountId ?? s.account?.id;
  return accountId ? hubScope(accountId, s.activeHubId) : '';
}

// Set before the pages of the hub switched to draw (a store's listeners run
// as it changes, before React draws again).
setClientScope(activeScope(useMobileStore.getState()));
useMobileStore.subscribe((s) => setClientScope(activeScope(s)));

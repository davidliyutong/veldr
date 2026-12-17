// @state mobile-projection | Account, hub and connection | reconnect, revoke or account switch | reload the current hub snapshot | retain unresolved actions separately | Authenticated hub feeds
// @state-input mobile-sync | Current connection and machine reads supply visible terminal layouts
// @state-input mobile-actions | The active link owns pending confirmations and response delivery
// @state-input mobile-sessions | Changing pairing replaces the active account and hub scope
import { create } from 'zustand';
import { setClientScope } from '@workspace/client-core/clientScope';
import { HOME_STACK, type NavStack } from '../app/nav.ts';
import type { CloudUser } from '../auth/cloudClient.ts';
import { getLocale, setLocale, type Locale } from '../i18n/index.ts';
import {
  applyTerminalProtocolMessage,
  chatStatus,
  type HubChatState,
  type HubMachineState,
  type HubTerminalRecord,
  type ParsedLayoutWorkspace,
  type PendingApprovalHint,
} from '../model/workspaces.ts';
import { activeNamespace, hubScope, samePushTarget } from './pairing.ts';
import { LOCAL_ACCOUNT_ID, samePairing, type HubPairingRecord, type UncertainActionRecord } from '../storage/idb.ts';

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
  readonly approval?: PendingApprovalHint;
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

const PLUGIN_SWITCH_RE = /^plugins\.([a-z][a-z0-9]*)\.enabled$/;

/** Extracts plugin enabled switches (`plugins.<id>.enabled`) from a `/api/backend/settings` reply or `/ws` `settings` payload. */
export function pluginSwitchesOfSettings(raw: unknown): Record<string, boolean> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const values = obj.values && typeof obj.values === 'object' ? (obj.values as Record<string, unknown>) : obj;
  let found: Record<string, boolean> | undefined;
  for (const [key, entry] of Object.entries(values)) {
    const match = PLUGIN_SWITCH_RE.exec(key);
    if (!match) continue;
    if (entry && typeof entry === 'object' && 'value' in entry && typeof (entry as { value?: unknown }).value === 'boolean') {
      (found ??= {})[match[1]!] = (entry as { value: boolean }).value;
    }
  }
  return found;
}

export interface MobileAppState {
  locale: Locale;
  /** Where the user is: the places entered, the home list at the bottom
   * (app/nav.ts; app/navigation.ts keeps it in step with the history). */
  nav: NavStack;
  account: CloudUser | null;
  pairings: readonly HubPairingRecord[];
  activeHubId: string | null;
  activePairingKey: string | null;
  connectionStatus: ConnectionStatus;
  transportKind: 'rtc' | 'wss' | null;
  noiseVerified: boolean;
  leaseExpiresAt: number | null;
  syncing: boolean;
  inboxPending: boolean;
  /** Error text from the last hub sync read failure (cleared on retry/success or hub switch). */
  syncError: string | null;

  // Live Hub data (strictly cleared on Hub / Account switch)
  /** Hub plugin switches (`plugins.<id>.enabled`) keyed by plugin id. */
  pluginSwitches: Readonly<Record<string, boolean>>;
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
   * notifications do not reach the phone), by pairing namespace. */
  pushRefusals: Readonly<Record<string, string>>;
  /** The language: 'auto' follows the browser's. */
  setLocaleChoice: (choice: string) => void;
  setNav: (stack: NavStack) => void;
  setAccount: (account: CloudUser | null, mode?: 'restore') => void;
  setPairings: (pairings: readonly HubPairingRecord[]) => void;
  setActiveHub: (hubId: string | null, pairingKey?: string) => void;
  setConnection: (patch: {
    status: ConnectionStatus;
    statusMessage?: string | null;
    transportKind?: 'rtc' | 'wss' | null;
    noiseVerified?: boolean;
    leaseExpiresAt?: number | null;
  }) => void;
  setSyncing: (syncing: boolean) => void;
  setSyncError: (err: string | null) => void;
  applyHubSettings: (raw: unknown) => void;

  setMachines: (machines: readonly HubMachineState[], retired: ReadonlySet<string>) => void;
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

  setUncertainActions: (items: readonly UncertainActionRecord[]) => void;
  setStatusMessage: (msg: string | null) => void;
  setHubsNote: (note: 'notPaired' | 'signIn' | null) => void;
  /** A Hub refused the push target (code), or took it (null). */
  setPushRefusal: (pairing: HubPairingRecord, code: string | null) => void;
  resetNamespaceData: () => void;
}

function disconnectedHub() {
  return { ...emptyHubData(), connectionStatus: 'disconnected' as const, transportKind: null, noiseVerified: false, leaseExpiresAt: null };
}

function emptyHubData() {
  return {
    pluginSwitches: {} as Readonly<Record<string, boolean>>,
    syncing: false,
    inboxPending: false,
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
    uncertainActions: [] as readonly UncertainActionRecord[],
  };
}

/** A terminal agent's session in its record (docs/features/35-agent-native-view.md). */
const SESSION_FIELDS = ['agent_session', 'agent_session_source', 'agent_session_status'] as const;

export const useMobileStore = create<MobileAppState>((set) => ({
  locale: getLocale(),
  nav: HOME_STACK,
  account: null,
  pairings: [],
  activeHubId: null,
  activePairingKey: null,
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
    set({ nav: stack });
  },
  setAccount(account, mode) {
    set((s) => {
      // Restoring a Cloud cookie can finish after a direct Hub is already in
      // use. Keep that local workspace and retire all previous Cloud routes.
      if (mode === 'restore' && account && activeNamespace(s)?.accountId === LOCAL_ACCOUNT_ID) {
        return { account, pushRefusals: {}, pairings: s.pairings.filter((p) => p.accountId === LOCAL_ACCOUNT_ID) };
      }
      return { account, pushRefusals: {}, pairings: [], activeHubId: null, activePairingKey: null, ...disconnectedHub() };
    });
  },
  setPairings(pairings) {
    set((s) => {
      const pushRefusals: Record<string, string> = {};
      for (const p of pairings) {
        const refusal = s.pushRefusals[p.nsKey];
        if (refusal && s.pairings.some((old) => samePushTarget(old, p))) pushRefusals[p.nsKey] = refusal;
      }
      const before = activeNamespace(s);
      const after = activeNamespace({ ...s, pairings });
      // Never show an old session's workspace under a replacement's key.
      if (before && (!after || !samePairing(before, after))) return { pairings, pushRefusals, ...disconnectedHub() };
      return { pairings, pushRefusals, activePairingKey: after?.nsKey ?? s.activePairingKey };
    });
  },
  setActiveHub(hubId, pairingKey) {
    set((s) => {
      const selection = { activeHubId: hubId, activePairingKey: pairingKey ?? null };
      const pairing = activeNamespace({ ...s, ...selection });
      return { ...selection, activePairingKey: pairing?.nsKey ?? selection.activePairingKey, ...disconnectedHub() };
    });
  },
  setConnection(patch) {
    set((s) => ({
      connectionStatus: patch.status,
      statusMessage: patch.statusMessage !== undefined ? patch.statusMessage : s.statusMessage,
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
  applyHubSettings(raw) {
    const switches = pluginSwitchesOfSettings(raw);
    if (switches) set((s) => ({ pluginSwitches: { ...s.pluginSwitches, ...switches } }));
  },

  setMachines(machines, retired) {
    if (!retired.size) return set({ machines });
    const keep = <T>(rows: Readonly<Record<string, T>>) => Object.fromEntries(Object.entries(rows).filter(([id]) => !retired.has(id)));
    set((s) => ({
      machines,
      layouts: keep(s.layouts),
      coreless: keep(s.coreless),
      chatStates: keep(s.chatStates),
      terminalRecords: keep(s.terminalRecords),
      pendingApprovals: Object.fromEntries(Object.entries(s.pendingApprovals).filter(([key]) => !retired.has(key.split(':', 1)[0]!))),
      locallySeenIds: s.locallySeenIds.filter((key) => !retired.has(key.split(':', 2)[1] ?? '')),
    }));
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
      // A snapshot can skip an entire transition. Drop the old permission
      // in the same publication, preserving a newer live event already received.
      let approvals: Record<string, PendingApprovalHint> | undefined;
      const prefix = sessionKey(machineId, '');
      const changed = full ? null : new Set(states.map((row) => row.id));
      for (const [key, hint] of Object.entries(s.pendingApprovals)) {
        if (!key.startsWith(prefix)) continue;
        const id = key.slice(prefix.length);
        const st = nextMachine[id];
        if (changed && !changed.has(id)) continue;
        const previous = s.chatStates[machineId]?.[id]?.seq;
        if (
          st &&
          !st.archived &&
          chatStatus(st) === 'blocked' &&
          (!previous || previous === st.seq || !st.seq || (hint.seq ?? 0) >= st.seq)
        )
          continue;
        approvals ??= { ...s.pendingApprovals };
        delete approvals[key];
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
        pendingApprovals: approvals ?? s.pendingApprovals,
      };
    });
  },
  setPendingApproval(machineId, chatId, hint) {
    set((s) => {
      const key = sessionKey(machineId, chatId);
      const next = { ...s.pendingApprovals };
      if (hint && !s.chatStates[machineId]?.[chatId]?.handedOverTo) next[key] = hint;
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

  setUncertainActions(items) {
    set({ uncertainActions: items });
  },
  setHubsNote(note) {
    set({ hubsNote: note });
  },
  setPushRefusal(pairing, code) {
    set((s) => {
      const active = activeNamespace(s);
      const key = pairing.nsKey;
      if (!active || !samePushTarget(active, pairing) || (s.pushRefusals[key] ?? null) === code) return s;
      const next = { ...s.pushRefusals };
      if (code) next[key] = code;
      else delete next[key];
      return { pushRefusals: next };
    });
  },
  setStatusMessage(msg) {
    set({ statusMessage: msg });
  },
  resetNamespaceData() {
    set({ ...emptyHubData(), pushRefusals: {} });
  },
}));

export function activeScope(s: MobileAppState) {
  const pairing = activeNamespace(s);
  return pairing ? hubScope(pairing) : '';
}

// Set before the pages of the hub switched to draw (a store's listeners run
// as it changes, before React draws again).
setClientScope(activeScope(useMobileStore.getState()));
useMobileStore.subscribe((next, previous) => {
  if (
    next.activeHubId !== previous.activeHubId ||
    next.activePairingKey !== previous.activePairingKey ||
    next.account !== previous.account ||
    next.pairings !== previous.pairings
  )
    setClientScope(activeScope(next));
});

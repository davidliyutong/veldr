// Workspace aggregation, layout parsing, agent display naming, and unified
// Attention Inbox projection for Mobile PWA.
//
// Combines the Hub's read-only data streams:
//   - GET /api/machines + /ws `machines` / `machine`
//   - /api/v1/term `doc.get { name: 'layout' }` (workspaces, tabs, panes)
//   - /api/v1/term `snapshot` / `terminal.list` / `event` (live terminals + detected agents)
//   - GET /api/p/chat/states + /api/m/{m}/p/chat/chats + /ws `plugin: chat` (chat agents)

import { layoutPlacements, placementOf, type LayoutPlacements } from '../../../backend/shared/push/layout.ts';
import registry from '../../../spec/generated/registry.json';
import { t } from '../i18n/index.ts';
import type { AttentionInboxItem } from '../state/mobileStore.ts';

export type AgentStatus = 'blocked' | 'working' | 'done' | 'idle';

export interface HubMachineState {
  readonly id: string;
  readonly label: string;
  readonly kind: string;
  readonly status: string;
  readonly target?: string;
  readonly info?: {
    readonly home?: string;
    readonly os?: string;
    readonly arch?: string;
  };
  /** The Hub's connection to the machine's terminal core, while it has one
   * (or a desktop client follows the machine). */
  readonly hc?: { readonly state?: string };
}

export interface HubTerminalRecord {
  readonly address: string;
  readonly state?: string;
  readonly title?: string;
  readonly name?: string;
  readonly cwd?: string;
  readonly cols?: number;
  readonly rows?: number;
  readonly argv?: readonly unknown[];
  readonly foreground?: { readonly name?: string; readonly cwd?: string } | null;
  readonly agent?: string;
  readonly agent_status?: string;
  /** When the Hub saw the agent's status begin (ms); a Hub of an earlier
   * release does not tell it. */
  readonly agent_status_ms?: number;
  readonly created_ms?: number;
  readonly [key: string]: unknown;
}

/** When a terminal's agent last changed, as far as the phone knows: when
 * the Hub saw its status begin, else (a Hub of an earlier release) when its
 * terminal started; 0 when neither is known. */
export function terminalAgentChangedAt(rec: HubTerminalRecord): number {
  const at = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  return at(rec.agent_status_ms) || at(rec.created_ms);
}

export interface HubChatState {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly cwd: string;
  readonly state: string;
  readonly status: string;
  readonly updated: string;
  readonly seq: number;
  readonly seen?: number;
  readonly unread?: boolean;
  readonly stale?: boolean;
  readonly sessionId?: string;
  readonly archived?: boolean;
  /** The chat is a side chat (`/btw`) of that chat. */
  readonly sideOf?: string;
}

export interface ParsedLayoutChatRef {
  readonly chatId: string;
  readonly agent?: string;
  readonly title?: string;
  readonly tabName?: string;
}

export interface ParsedLayoutWorkspace {
  readonly id: string;
  readonly name: string;
  readonly cwd: string;
  /** The workspace itself is muted. */
  readonly muted: boolean;
  readonly terminals: readonly string[];
  readonly terminalTabNames: Readonly<Record<string, string>>;
  readonly chats: readonly ParsedLayoutChatRef[];
  /** The terminals and chats of its panes that are muted as the Hub counts
   * them for notifications (backend/shared/push/layout.ts): every pane of
   * the layout that holds one is in a muted tab or workspace. */
  readonly mutedTerminals: readonly string[];
  readonly mutedChats: readonly string[];
}

export interface WorkspaceAgentItem {
  readonly key: string;
  readonly source: 'chat' | 'terminal';
  readonly machineId: string;
  readonly machineLabel: string;
  readonly workspaceKey: string;
  readonly workspaceTitle: string;
  readonly agent: string;
  readonly displayAgent: string;
  readonly status: AgentStatus;
  readonly title: string;
  readonly cwd: string;
  readonly chatId?: string;
  readonly chatState?: string;
  readonly seq?: number;
  readonly unread?: boolean;
  readonly updatedAt: number;
  readonly terminal?: string;
  readonly cols?: number;
  readonly rows?: number;
  /** In one of the workspace's panes (its layout's leaves); else matched
   * to the workspace by its folder. */
  readonly inPane: boolean;
  /** Every pane it is in is in a muted tab or workspace: no badge, alert or
   * notification tells of it, as in the desktop app. */
  readonly muted: boolean;
}

export interface WorkspaceTerminalItem {
  readonly key: string;
  readonly machineId: string;
  readonly machineLabel: string;
  readonly workspaceKey: string;
  readonly workspaceTitle: string;
  readonly terminal: string;
  readonly title: string;
  readonly cwd: string;
  readonly cols?: number;
  readonly rows?: number;
  /** Its folder, the home folder as `~`. */
  readonly displayCwd: string;
  /** In one of the workspace's panes; else matched to it by its folder. */
  readonly inPane: boolean;
  /** Every pane it is in is in a muted tab or workspace. */
  readonly muted: boolean;
  /** When it was started (ms), when known. */
  readonly createdAt?: number;
}

export interface MobileWorkspace {
  readonly key: string;
  readonly id: string;
  readonly machineId: string;
  readonly machineLabel: string;
  readonly machineStatus: string;
  readonly title: string;
  readonly cwd: string;
  readonly displayCwd: string;
  readonly muted: boolean;
  readonly isFallback: boolean;
  readonly agents: readonly WorkspaceAgentItem[];
  readonly terminals: readonly WorkspaceTerminalItem[];
  readonly blockedCount: number;
  readonly workingCount: number;
  readonly doneCount: number;
}

/** A permission a chat waits on: its request id, what it asks, and its
 * options (an answer names one). */
export interface PendingApprovalHint {
  readonly approvalId: string;
  readonly title: string;
  readonly detail: string;
  readonly options?: readonly PermissionOptionHint[];
}

export interface PermissionOptionHint {
  readonly optionId: string;
  readonly kind: string;
  readonly name?: string;
}

const CHAT_ID_RE = /^c[0-9a-f]{16}$/;
const GENERATED_NAMES = new Set(['Workspace', '工作区']);
const DEFAULT_WORKSPACE_ID = 'default';
const FALLBACK_WORKSPACE_ID = '__other__';

const AGENT_TITLES: ReadonlyMap<string, string> = new Map(
  ((registry as { agents?: Array<{ id?: string; title?: string }> }).agents ?? [])
    .filter((a): a is { id: string; title: string } => typeof a.id === 'string' && typeof a.title === 'string')
    .map((a) => [a.id.toLowerCase(), a.title]),
);

/** Human-readable name for a coding agent id (e.g. "claude" -> "Claude Code"). */
export function displayAgentName(agent: string | undefined | null): string {
  const raw = (agent ?? '').trim();
  if (!raw) return t('agent.generic');
  return AGENT_TITLES.get(raw.toLowerCase()) ?? raw.charAt(0).toUpperCase() + raw.slice(1);
}

/** Normalizes any Hub agent status string into the 4-value mobile status vocabulary. */
export function normalizeAgentStatus(status: string | undefined | null, chatState?: string, unread?: boolean): AgentStatus {
  const s = (status ?? '').toLowerCase();
  if (s === 'blocked' || chatState === 'waiting') return 'blocked';
  if (s === 'working' || chatState === 'working' || chatState === 'starting') return 'working';
  if (s === 'done' || unread === true) return 'done';
  return 'idle';
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export function normFolder(folder: string): string {
  const trimmed = folder.trim();
  if (!trimmed) return '';
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') || '/' : trimmed;
}

export function folderHolds(folder: string, targetPath: string): boolean {
  const f = normFolder(folder);
  const p = normFolder(targetPath);
  if (!f || !p) return false;
  return p === f || p.startsWith(f === '/' ? '/' : `${f}/`);
}

export function folderName(cwd: string, home = ''): string {
  const dir = normFolder(cwd);
  if (!dir || dir === '~' || (home && dir === normFolder(home))) return '~';
  return dir === '/' ? '/' : dir.slice(dir.lastIndexOf('/') + 1);
}

export function shortenHome(cwd: string, home = ''): string {
  const dir = normFolder(cwd);
  const h = normFolder(home);
  if (!dir) return '';
  if (h && dir === h) return '~';
  if (h && dir.startsWith(`${h}/`)) return `~${dir.slice(h.length)}`;
  return dir;
}

export function workspaceDisplayTitle(ws: { readonly name: string; readonly cwd: string }, home = '', fallbackDir = ''): string {
  const name = ws.name.trim();
  if (name && !GENERATED_NAMES.has(name)) return name;
  const fixed = ws.cwd.trim();
  return folderName(fixed || fallbackDir || '', home);
}

export function terminalDirectory(rec: HubTerminalRecord): string {
  const fg = rec.foreground;
  if (fg && typeof fg.cwd === 'string' && fg.cwd.trim()) return fg.cwd.trim();
  return typeof rec.cwd === 'string' ? rec.cwd.trim() : '';
}

export function terminalDisplayName(rec: HubTerminalRecord): string {
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const fgName = text(rec.foreground?.name);
  const firstArg = Array.isArray(rec.argv) ? text(rec.argv[0]) : undefined;
  return text(rec.name) ?? text(rec.title) ?? fgName ?? firstArg?.split('/').pop() ?? rec.address;
}

export function isTerminalLive(rec: HubTerminalRecord): boolean {
  return rec.state === undefined || rec.state === 'live';
}

function collectNodeLeaves(
  node: unknown,
  tabName: string | undefined,
  terminals: string[],
  terminalSet: Set<string>,
  terminalTabNames: Record<string, string>,
  chats: ParsedLayoutChatRef[],
  chatSet: Set<string>,
): void {
  if (!isObj(node)) return;
  if (typeof node.terminal === 'string' && node.terminal) {
    if (!terminalSet.has(node.terminal)) {
      terminalSet.add(node.terminal);
      terminals.push(node.terminal);
    }
    if (tabName && !terminalTabNames[node.terminal]) {
      terminalTabNames[node.terminal] = tabName;
    }
    return;
  }
  if (isObj(node.view)) {
    const view = node.view;
    if (view.plugin === 'chat' && view.kind === 'chat' && typeof view.chat === 'string' && CHAT_ID_RE.test(view.chat)) {
      if (!chatSet.has(view.chat)) {
        chatSet.add(view.chat);
        chats.push({
          chatId: view.chat,
          ...(typeof view.agent === 'string' && view.agent ? { agent: view.agent } : {}),
          ...(typeof view.title === 'string' && view.title ? { title: view.title.slice(0, 200) } : {}),
          ...(tabName ? { tabName } : {}),
        });
      }
    }
    return;
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      collectNodeLeaves(child, tabName, terminals, terminalSet, terminalTabNames, chats, chatSet);
    }
  }
}

function parseWorkspaceTabs(rawTabs: unknown): {
  terminals: string[];
  terminalTabNames: Record<string, string>;
  chats: ParsedLayoutChatRef[];
} {
  const terminals: string[] = [];
  const terminalSet = new Set<string>();
  const terminalTabNames: Record<string, string> = {};
  const chats: ParsedLayoutChatRef[] = [];
  const chatSet = new Set<string>();
  if (Array.isArray(rawTabs)) {
    for (const tab of rawTabs) {
      if (!isObj(tab)) continue;
      const tabName = typeof tab.name === 'string' && tab.name.trim() ? tab.name.trim() : undefined;
      collectNodeLeaves(tab.root, tabName, terminals, terminalSet, terminalTabNames, chats, chatSet);
    }
  }
  return { terminals, terminalTabNames, chats };
}

/** The terminals and chats of a workspace's panes that are muted as the Hub
 * counts them (placementOf): in no pane of an unmuted tab of an unmuted
 * workspace. */
function mutedSessions(
  placements: LayoutPlacements | null,
  parsed: { terminals: readonly string[]; chats: readonly ParsedLayoutChatRef[] },
) {
  if (!placements) return { mutedTerminals: [], mutedChats: [] };
  return {
    mutedTerminals: parsed.terminals.filter((terminal) => placementOf(placements, { terminal }) === 'muted'),
    mutedChats: parsed.chats.map((c) => c.chatId).filter((chatId) => placementOf(placements, { chatId }) === 'muted'),
  };
}

/** Parses a machine's `layout` document (`doc.get { name: 'layout' }`) into workspaces. */
export function parseHubLayout(raw: unknown): ParsedLayoutWorkspace[] {
  // Handle both `{ version, value }` envelope from doc.get and a raw layout object.
  const value = isObj(raw) && 'value' in raw && !('workspaces' in raw) && !('tabs' in raw) ? raw.value : raw;
  if (!isObj(value)) return [];
  // Which sessions are muted, read as the Hub reads it for the phones'
  // notifications: a tab's `muted` and its workspace's.
  const placements = layoutPlacements(value);

  if (Array.isArray(value.workspaces)) {
    const out: ParsedLayoutWorkspace[] = [];
    const seenIds = new Set<string>();
    for (let i = 0; i < value.workspaces.length; i++) {
      const ws = value.workspaces[i];
      if (!isObj(ws)) continue;
      const id = str(ws.id).trim() || `ws_${i}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      const parsed = parseWorkspaceTabs(ws.tabs);
      out.push({
        id,
        name: str(ws.name),
        cwd: str(ws.cwd),
        muted: ws.muted === true,
        terminals: parsed.terminals,
        terminalTabNames: parsed.terminalTabNames,
        chats: parsed.chats,
        ...mutedSessions(placements, parsed),
      });
    }
    return out;
  }

  // Legacy version 1 layout: top-level tabs array.
  if (Array.isArray(value.tabs)) {
    const parsed = parseWorkspaceTabs(value.tabs);
    return [
      {
        id: DEFAULT_WORKSPACE_ID,
        name: '',
        cwd: '',
        muted: false,
        terminals: parsed.terminals,
        terminalTabNames: parsed.terminalTabNames,
        chats: parsed.chats,
        ...mutedSessions(placements, parsed),
      },
    ];
  }

  return [];
}

/** Parses `GET /api/p/chat/states` snapshot into a map by machineId -> chatId -> ChatState. */
export function parseChatStatesSnapshot(raw: unknown): Record<string, Record<string, HubChatState>> {
  const out: Record<string, Record<string, HubChatState>> = {};
  if (!isObj(raw) || !isObj(raw.machines)) return out;
  for (const [machineId, entry] of Object.entries(raw.machines)) {
    if (!isObj(entry) || !Array.isArray(entry.states)) continue;
    const byId: Record<string, HubChatState> = {};
    for (const s of entry.states) {
      const parsed = parseChatState(s);
      if (parsed && parsed.state !== 'deleted') byId[parsed.id] = parsed;
    }
    out[machineId] = byId;
  }
  return out;
}

export function parseChatState(raw: unknown): HubChatState | null {
  if (!isObj(raw) || typeof raw.id !== 'string' || !raw.id) return null;
  return {
    id: raw.id,
    kind: str(raw.kind),
    title: str(raw.title),
    cwd: str(raw.cwd),
    state: str(raw.state),
    status: str(raw.status),
    updated: str(raw.updated),
    seq: typeof raw.seq === 'number' && Number.isFinite(raw.seq) ? raw.seq : 0,
    ...(typeof raw.seen === 'number' && Number.isFinite(raw.seen) ? { seen: raw.seen } : {}),
    ...(raw.unread === true ? { unread: true } : {}),
    ...(raw.stale === true ? { stale: true } : {}),
    ...(typeof raw.sessionId === 'string' && raw.sessionId ? { sessionId: raw.sessionId } : {}),
    ...(raw.archived === true || (typeof raw.archived === 'string' && raw.archived !== '') ? { archived: true } : {}),
    ...(typeof raw.sideOf === 'string' && raw.sideOf ? { sideOf: raw.sideOf } : {}),
  };
}

/** Applies a `/api/v1/term` message (`snapshot` or `event`) to a machine's terminal map. */
export function applyTerminalProtocolMessage(
  prev: Readonly<Record<string, HubTerminalRecord>>,
  msg: Record<string, unknown>,
): Record<string, HubTerminalRecord> | null {
  if (msg.t === 'snapshot') {
    const next: Record<string, HubTerminalRecord> = {};
    const list = Array.isArray(msg.terminals) ? msg.terminals : [];
    for (const raw of list) {
      if (isObj(raw) && typeof raw.address === 'string' && raw.address) {
        next[raw.address] = raw as HubTerminalRecord;
      }
    }
    return next;
  }
  if (msg.t !== 'event') return null;
  const kind = msg.type;
  const address = msg.terminal;
  if (typeof kind !== 'string' || typeof address !== 'string' || !address) return null;
  const data = isObj(msg.data) ? msg.data : null;
  const cur = prev[address];
  if (kind === 'created' || kind === 'restarted') {
    if (!data) return null;
    return { ...prev, [address]: { ...data, address } as HubTerminalRecord };
  }
  if (kind === 'removed') {
    if (!cur) return null;
    const next = { ...prev };
    delete next[address];
    return next;
  }
  if (kind === 'labels' && data && isObj(data.record)) {
    return { ...prev, [address]: { ...(data.record as Record<string, unknown>), address } as HubTerminalRecord };
  }
  if (!cur) return null;
  const updated: Record<string, unknown> = { ...cur };
  if (kind === 'foreground') {
    if (data) updated.foreground = data;
    else delete updated.foreground;
  } else if (kind === 'turn') {
    updated.turn = data?.turn;
  } else if (kind === 'labels') {
    updated.labels = data?.labels;
  } else {
    for (const [k, v] of Object.entries(data ?? {})) {
      if (v === null) delete updated[k];
      else updated[k] = v;
    }
    if (kind === 'finished') {
      updated.state = 'finished';
      delete updated.foreground;
    } else if (kind === 'lost') {
      delete updated.pid;
      delete updated.foreground;
    }
  }
  return { ...prev, [address]: updated as HubTerminalRecord };
}

function statusPriority(status: AgentStatus): number {
  switch (status) {
    case 'blocked':
      return 0;
    case 'working':
      return 1;
    case 'done':
      return 2;
    case 'idle':
      return 3;
  }
}

function parseTimestamp(iso: string | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function findMatchingWorkspaceIndex(workspaces: readonly ParsedLayoutWorkspace[], cwd: string): number {
  const target = normFolder(cwd);
  if (!target) return -1;
  // Exact match first.
  for (let i = 0; i < workspaces.length; i++) {
    if (normFolder(workspaces[i]!.cwd) === target) return i;
  }
  // Longest containing workspace cwd prefix.
  let best = -1;
  let bestLen = -1;
  for (let i = 0; i < workspaces.length; i++) {
    const wCwd = normFolder(workspaces[i]!.cwd);
    if (wCwd && folderHolds(wCwd, target) && wCwd.length > bestLen) {
      best = i;
      bestLen = wCwd.length;
    }
  }
  return best;
}

/** Builds the full ordered list of workspaces across all machines, including
 * chat agents, terminal-hosted agents, and interactive terminals inside each
 * workspace: those in its panes (inPane), then the chats and terminals of no
 * pane matched to it by their folder (or to the machine's other sessions). */
export function buildWorkspaces(input: {
  readonly machines: readonly HubMachineState[];
  readonly layouts: Readonly<Record<string, readonly ParsedLayoutWorkspace[]>>;
  readonly terminals: Readonly<Record<string, Readonly<Record<string, HubTerminalRecord>>>>;
  readonly chats: Readonly<Record<string, Readonly<Record<string, HubChatState>>>>;
  readonly fallbackWorkspaceLabel?: string;
}): MobileWorkspace[] {
  const out: MobileWorkspace[] = [];
  const machineList: HubMachineState[] =
    input.machines.length > 0
      ? [...input.machines]
      : [...new Set([...Object.keys(input.layouts), ...Object.keys(input.terminals), ...Object.keys(input.chats)])].map((id) => ({
          id,
          label: id,
          kind: 'local',
          status: 'ready',
        }));

  for (const machine of machineList) {
    const mId = machine.id;
    const mLabel = machine.label || mId;
    const home = machine.info?.home ?? '';
    const layoutWs = input.layouts[mId] ?? [];
    const termMap = input.terminals[mId] ?? {};
    const chatMap = input.chats[mId] ?? {};

    const placedTerms = new Set<string>();
    const placedChats = new Set<string>();

    interface MutableWorkspace {
      readonly key: string;
      readonly id: string;
      readonly name: string;
      readonly cwd: string;
      readonly muted: boolean;
      readonly isFallback: boolean;
      readonly agents: WorkspaceAgentItem[];
      readonly terminals: WorkspaceTerminalItem[];
      firstDir: string;
    }

    const buckets: MutableWorkspace[] = layoutWs.map((ws) => ({
      key: `${mId}:${ws.id}`,
      id: ws.id,
      name: ws.name,
      cwd: ws.cwd,
      muted: ws.muted,
      isFallback: false,
      agents: [],
      terminals: [],
      firstDir: '',
    }));

    const makeChatAgent = (
      bucket: MutableWorkspace,
      chatId: string,
      state: HubChatState | undefined,
      leaf?: ParsedLayoutChatRef,
      muted = false,
    ): WorkspaceAgentItem => {
      const inPane = leaf !== undefined;
      const agent = state?.kind || leaf?.agent || 'agent';
      const status = normalizeAgentStatus(state?.status, state?.state, state?.unread);
      const title = state?.title?.trim() || leaf?.title?.trim() || leaf?.tabName?.trim() || displayAgentName(agent);
      const cwd = state?.cwd || bucket.cwd;
      if (!bucket.firstDir && cwd) bucket.firstDir = cwd;
      const wsTitle = workspaceDisplayTitle(bucket, home, bucket.firstDir);
      return {
        key: `chat:${mId}:${chatId}`,
        source: 'chat',
        machineId: mId,
        machineLabel: mLabel,
        workspaceKey: bucket.key,
        workspaceTitle: wsTitle,
        agent,
        displayAgent: displayAgentName(agent),
        status,
        title,
        cwd,
        chatId,
        chatState: state?.state,
        seq: state?.seq,
        unread: state?.unread,
        updatedAt: parseTimestamp(state?.updated),
        inPane,
        muted,
      };
    };

    const addTerminalRecord = (
      bucket: MutableWorkspace,
      rec: HubTerminalRecord,
      inPane: boolean,
      tabName?: string,
      muted = false,
    ): void => {
      const cwd = terminalDirectory(rec) || bucket.cwd;
      if (!bucket.firstDir && cwd) bucket.firstDir = cwd;
      const wsTitle = workspaceDisplayTitle(bucket, home, bucket.firstDir);
      const title = tabName || terminalDisplayName(rec);
      const cols = typeof rec.cols === 'number' && rec.cols > 0 ? rec.cols : undefined;
      const rows = typeof rec.rows === 'number' && rec.rows > 0 ? rec.rows : undefined;
      if (typeof rec.agent === 'string' && rec.agent.trim()) {
        bucket.agents.push({
          key: `term:${mId}:${rec.address}`,
          source: 'terminal',
          machineId: mId,
          machineLabel: mLabel,
          workspaceKey: bucket.key,
          workspaceTitle: wsTitle,
          agent: rec.agent.trim(),
          displayAgent: displayAgentName(rec.agent),
          status: normalizeAgentStatus(rec.agent_status),
          title,
          cwd,
          updatedAt: terminalAgentChangedAt(rec),
          terminal: rec.address,
          ...(cols !== undefined ? { cols } : {}),
          ...(rows !== undefined ? { rows } : {}),
          inPane,
          muted,
        });
      } else {
        bucket.terminals.push({
          key: `term:${mId}:${rec.address}`,
          machineId: mId,
          machineLabel: mLabel,
          workspaceKey: bucket.key,
          workspaceTitle: wsTitle,
          terminal: rec.address,
          title,
          cwd,
          displayCwd: shortenHome(cwd, home),
          ...(cols !== undefined ? { cols } : {}),
          ...(rows !== undefined ? { rows } : {}),
          inPane,
          muted,
          ...(typeof rec.created_ms === 'number' ? { createdAt: rec.created_ms } : {}),
        });
      }
    };

    // 1. Place every terminal & chat pane referenced in each layout workspace.
    for (let i = 0; i < layoutWs.length; i++) {
      const ws = layoutWs[i]!;
      const bucket = buckets[i]!;
      for (const addr of ws.terminals) {
        const rec = termMap[addr];
        if (!rec || !isTerminalLive(rec)) continue;
        placedTerms.add(addr);
        addTerminalRecord(bucket, rec, true, ws.terminalTabNames[addr], ws.mutedTerminals.includes(addr));
      }
      for (const leaf of ws.chats) {
        const state = chatMap[leaf.chatId];
        if (state?.state === 'deleted') continue;
        placedChats.add(leaf.chatId);
        bucket.agents.push(makeChatAgent(bucket, leaf.chatId, state, leaf, ws.mutedChats.includes(leaf.chatId)));
      }
    }

    let fallbackBucket: MutableWorkspace | null = null;
    const ensureFallback = (): MutableWorkspace => {
      if (!fallbackBucket) {
        fallbackBucket = {
          key: `${mId}:${FALLBACK_WORKSPACE_ID}`,
          id: FALLBACK_WORKSPACE_ID,
          name: input.fallbackWorkspaceLabel || mLabel,
          cwd: '',
          muted: false,
          isFallback: true,
          agents: [],
          terminals: [],
          firstDir: '',
        };
      }
      return fallbackBucket;
    };

    // 2. Match remaining non-archived chats by cwd to existing workspaces, or fallback.
    const remainingChats = Object.values(chatMap)
      .filter((c) => !placedChats.has(c.id) && c.state !== 'deleted' && !c.archived)
      .sort((a, b) => parseTimestamp(b.updated) - parseTimestamp(a.updated));

    for (const chat of remainingChats) {
      const idx = findMatchingWorkspaceIndex(layoutWs, chat.cwd);
      const bucket = idx >= 0 ? buckets[idx]! : ensureFallback();
      placedChats.add(chat.id);
      bucket.agents.push(makeChatAgent(bucket, chat.id, chat));
    }

    // 3. Match remaining live terminals by cwd to existing workspaces, or fallback.
    const remainingTerms = Object.values(termMap)
      .filter((rec) => !placedTerms.has(rec.address) && isTerminalLive(rec))
      .sort((a, b) => (a.created_ms ?? 0) - (b.created_ms ?? 0) || a.address.localeCompare(b.address));

    for (const rec of remainingTerms) {
      const idx = findMatchingWorkspaceIndex(layoutWs, terminalDirectory(rec));
      const bucket = idx >= 0 ? buckets[idx]! : ensureFallback();
      placedTerms.add(rec.address);
      addTerminalRecord(bucket, rec, false);
    }

    const allBuckets = fallbackBucket ? [...buckets, fallbackBucket] : buckets;
    for (const b of allBuckets) {
      const wsTitle = b.isFallback ? b.name : workspaceDisplayTitle(b, home, b.firstDir);
      const agents = [...b.agents]
        .map((a) => (a.workspaceTitle === wsTitle ? a : { ...a, workspaceTitle: wsTitle }))
        .sort(
          (a, bAgent) =>
            statusPriority(a.status) - statusPriority(bAgent.status) ||
            bAgent.updatedAt - a.updatedAt ||
            (a.source === bAgent.source ? a.title.localeCompare(bAgent.title) : a.source === 'chat' ? -1 : 1),
        );
      const terminals = b.terminals.map((term) => (term.workspaceTitle === wsTitle ? term : { ...term, workspaceTitle: wsTitle }));
      const blockedCount = agents.filter((a) => a.status === 'blocked').length;
      const workingCount = agents.filter((a) => a.status === 'working').length;
      const doneCount = agents.filter((a) => a.status === 'done').length;

      out.push({
        key: b.key,
        id: b.id,
        machineId: mId,
        machineLabel: mLabel,
        machineStatus: machine.status,
        title: wsTitle,
        cwd: b.cwd,
        displayCwd: shortenHome(b.cwd || b.firstDir, home),
        muted: b.muted,
        isFallback: b.isFallback,
        agents,
        terminals,
        blockedCount,
        workingCount,
        doneCount,
      });
    }
  }

  return out;
}

/** Whether a machine's terminal or chat is muted in its layout (every pane
 * holding it is in a muted tab or workspace): its transitions are not told. */
export function sessionMuted(
  layout: readonly ParsedLayoutWorkspace[] | undefined,
  session: { readonly terminal?: string; readonly chatId?: string },
): boolean {
  if (!layout) return false;
  const { terminal, chatId } = session;
  return layout.some((ws) => (terminal ? ws.mutedTerminals.includes(terminal) : !!chatId && ws.mutedChats.includes(chatId)));
}

/** Projects all agents needing a decision (`blocked`/`approval`) or finished (`done`)
 * across both chat agents and terminal agents into the unified Attention Inbox. */
export function buildAttentionInbox(input: {
  readonly hubId: string;
  readonly workspaces: readonly MobileWorkspace[];
  readonly pendingApprovals?: Readonly<Record<string, PendingApprovalHint>>;
  readonly locallySeenKeys?: ReadonlySet<string>;
}): AttentionInboxItem[] {
  const items: AttentionInboxItem[] = [];
  const seen = input.locallySeenKeys ?? new Set<string>();

  for (const ws of input.workspaces) {
    for (const agent of ws.agents) {
      if (agent.status !== 'blocked' && agent.status !== 'done') continue;
      // A muted session asks for nothing, as the desktop app's inbox omits it.
      if (agent.muted) continue;
      if (agent.source === 'chat' && agent.chatId) {
        const approvalKey = `${agent.machineId}:${agent.chatId}`;
        const pending = input.pendingApprovals?.[approvalKey];
        const kind: AttentionInboxItem['kind'] = agent.status === 'blocked' ? (pending ? 'approval' : 'blocked') : 'done';
        const id = `chat:${agent.machineId}:${agent.chatId}`;
        items.push({
          id,
          hubId: input.hubId,
          machineId: agent.machineId,
          machineLabel: ws.isFallback ? agent.machineLabel : `${agent.machineLabel} · ${ws.title}`,
          agent: agent.agent,
          displayAgent: agent.displayAgent,
          kind,
          title: agent.title,
          body: pending ? `${pending.title}${pending.detail ? `\n${pending.detail}` : ''}` : '',
          chatId: agent.chatId,
          ...(agent.seq ? { seq: agent.seq } : {}),
          ...(pending ? { approvalId: pending.approvalId } : {}),
          seen: kind === 'done' && seen.has(id),
          timestamp: agent.updatedAt,
        });
      } else if (agent.source === 'terminal' && agent.terminal) {
        const kind: AttentionInboxItem['kind'] = agent.status === 'blocked' ? 'blocked' : 'done';
        const id = `term:${agent.machineId}:${agent.terminal}`;
        items.push({
          id,
          hubId: input.hubId,
          machineId: agent.machineId,
          machineLabel: ws.isFallback ? agent.machineLabel : `${agent.machineLabel} · ${ws.title}`,
          agent: agent.agent,
          displayAgent: agent.displayAgent,
          kind,
          title: agent.title,
          body: '',
          terminal: agent.terminal,
          seen: kind === 'done' && seen.has(id),
          timestamp: agent.updatedAt,
        });
      }
    }
  }

  return items.sort((a, b) => {
    const prio = (k: AttentionInboxItem['kind']) => (k === 'approval' ? 0 : k === 'blocked' ? 1 : 2);
    const pa = prio(a.kind);
    const pb = prio(b.kind);
    if (pa !== pb) return pa - pb;
    if (a.seen !== b.seen) return a.seen ? 1 : -1;
    return b.timestamp - a.timestamp;
  });
}

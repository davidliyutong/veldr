// What the page knows of each machine's chats: their states (the chat
// host's watch, which the hub sends every page as the chat plugin's
// message, protocol.ts StatesData, after the snapshot GET STATES_PATH the
// page reads when it starts and each time its event channel comes back),
// the chats that are no more, the agents each machine can start (GET
// agents, kept AGENTS_TTL_MS), and what the attached chats state
// (source.ts: their state, configuration and usage). The pane, the panel,
// the status widget and the panes' statuses (status.ts) read it.
//
// A machine's messages are numbered (rev): one at or below the rev the
// page has is passed over; one that changes chats while the page has no
// full list of the machine (before the snapshot came, or after a gap)
// waits for the snapshot, which is read again then. The snapshot read after
// the page's event channel came back (a hub that may have started again)
// replaces what the page has: a machine that is not in it, and of which
// no message came meanwhile, has no states the page knows.
import { useCallback, useSyncExternalStore } from 'react';
import { create } from 'zustand';
import type { ChatLink, ChatLivePatch } from '../../conversation/chatProtocol';
import { chatKinds, type AgentKind } from '../../conversation/kinds';
import type { MachineState } from '../../lib/machine';
import { CollabLinkService, serviceRegistry } from '../platform';
import { isPluginOn } from '../registry';
import { settingValue, useSettings } from '../../settings';
import { useStore } from '../../state/store';
import { ChatFailure, chatApi, isChatProviderEnabled, MAX_CHATS, readStates, type States } from './api';
import { CHAT_PLUGIN } from './view';
import { STATE_DELETED, type AgentStatus, type ChatState } from './protocol';

/** How long a machine's list of agents is used before it is asked again. */
export const AGENTS_TTL_MS = 5 * 60_000;
/** The most chats that are no more remembered per machine. */
const MAX_DELETED = 500;
/** The most messages of a machine kept while its snapshot is read. */
const MAX_WAITING = 200;
/** The least time between two reads of the snapshot after a gap. */
export const SNAPSHOT_GAP_MS = 2_000;
/** Bounded exponential backoff when GET states fails transiently. */
export const SNAPSHOT_RETRY_BASE_MS = 2_000;
export const SNAPSHOT_RETRY_MAX_MS = 30_000;
export const SNAPSHOT_MAX_RETRIES = 6;

/** Where an attached chat's subscription is: attaching, attached, waiting
 * for the page's connection or the machine (offline), the chat is no more
 * (gone), or the hub refused it (failed, with the error). */
export type Link = ChatLink;

/** What an attached chat states (source.ts). */
export type LiveChat = ChatLivePatch;

export interface ChatsState {
  /** By machine, then chat id. */
  states: Record<string, Record<string, ChatState>>;
  /** The machines whose every chat is in states (a full list came). */
  full: Record<string, true>;
  /** Chats that are no more (deleted, or removed by the host's limits), by
   * machine. */
  deleted: Record<string, Record<string, true>>;
  /** The agents each machine can start, and when that was asked. */
  agents: Record<string, { list: AgentStatus[]; at: number }>;
  /** What the attached chats state, by liveKey. */
  live: Record<string, LiveChat>;
  /** Chats explicitly handed over via Switch & Handover (liveKey -> target chat id). */
  handedOver: Record<string, string>;
  /** Each machine's chat host as its states last said: its version, whether
   * it is another build than the hub's (outdated), and the modes it advertised. */
  hosts?: Record<string, { version: string; outdated: boolean; modes?: string[] }>;
}

const empty = (): ChatsState => ({ states: {}, full: {}, deleted: {}, agents: {}, live: {}, handedOver: {}, hosts: {} });

/** Whether a machine's known chat host supports Mode.Auto. Returns true when
 * no running host has reported yet (new hosts started from this build support it),
 * and false when a running host reported a version without 'auto' in hostModes. */
export function hostSupportsAuto(s: ChatsState, m: string): boolean {
  const h = s.hosts?.[m];
  if (!h || !h.version) return true;
  return Array.isArray(h.modes) && h.modes.includes('auto');
}

/** Whether a chat of machine m starts, works or waits: its host refuses
 * to end then. */
export function hostBusy(s: ChatsState, m: string): boolean {
  return Object.values(s.states[m] ?? {}).some((st) => st.state === 'starting' || st.state === 'working' || st.state === 'waiting');
}

/** Notes machine m's chat host as a states message tells it. */
function takeHost(m: string, st: States) {
  const cur = useChats.getState().hosts?.[m];
  const sameModes =
    cur?.modes === st.hostModes ||
    (Array.isArray(cur?.modes) &&
      Array.isArray(st.hostModes) &&
      cur.modes.length === st.hostModes.length &&
      cur.modes.every((v, i) => v === st.hostModes![i]));
  if (cur?.version === st.hostVersion && cur.outdated === st.outdated && sameModes) return;
  useChats.setState((s) => ({
    hosts: {
      ...s.hosts,
      [m]: { version: st.hostVersion, outdated: st.outdated, ...(st.hostModes ? { modes: st.hostModes } : {}) },
    },
  }));
}

export const useChats = create<ChatsState>(empty);

/** The key of a chat in ChatsState.live. */
export const liveKey = (m: string, chat: string) => `${m}\n${chat}`;

/** A chat's state as the page knows it. */
export function chatState(m: string, chat: string | undefined): ChatState | undefined {
  return chat === undefined ? undefined : useChats.getState().states[m]?.[chat];
}

/** A chat's directory: what its attached source states, else its state. */
export function chatCwd(m: string, chat: string): string | undefined {
  return useChats.getState().live[liveKey(m, chat)]?.info?.cwd || chatState(m, chat)?.cwd || undefined;
}

/** A chat's title: what its attached source states (a rename's info event
 * comes before the states that follow it), else its state's; '' when it
 * has none. */
export function chatTitle(m: string, chat: string, s: ChatsState = useChats.getState()): string {
  return s.live[liveKey(m, chat)]?.info?.title || s.states[m]?.[chat]?.title || '';
}

/** Records that `chat` on `m` was handed over to `toChat` (making the source read-only). */
export function markHandedOver(m: string, chat: string, toChat: string) {
  const k = liveKey(m, chat);
  useChats.setState((s) => (s.handedOver[k] === toChat ? s : { handedOver: { ...s.handedOver, [k]: toChat } }));
}

/** Takeover chat id if `chat` on `m` was handed over (local state or collab supersession). */
export function chatHandedOverTo(s: ChatsState, m: string, chat: string): string | undefined {
  return s.handedOver[liveKey(m, chat)] ?? serviceRegistry.peek(CollabLinkService)?.getChatSupersededBy?.(m, chat);
}

/** Reactive hook returning the takeover chat id if `chat` on `m` was handed over. */
export function useChatHandedOverTo(m: string, chat: string | undefined): string | undefined {
  const local = useChats((s) => (chat ? s.handedOver[liveKey(m, chat)] : undefined));
  const collab = useSyncExternalStore(
    useCallback((onChange: () => void) => serviceRegistry.subscribe(CollabLinkService, () => onChange()), []),
    () => serviceRegistry.peek(CollabLinkService),
    () => undefined,
  );
  const remote = useSyncExternalStore(
    useCallback(
      (onChange: () => void) => (collab?.subscribeChatSuperseded ? collab.subscribeChatSuperseded(onChange) : () => {}),
      [collab],
    ),
    () => (chat && collab?.getChatSupersededBy ? collab.getChatSupersededBy(m, chat) : undefined),
    () => undefined,
  );
  return local ?? remote;
}

/** Whether a chat is no more: the host said so, a full list came without
 * it, or attaching it found none. */
export function chatGone(s: ChatsState, m: string, chat: string): boolean {
  if (s.deleted[m]?.[chat]) return true;
  if (s.live[liveKey(m, chat)]?.link === 'gone') return true;
  return !!s.full[m] && !s.states[m]?.[chat];
}

function forget(deleted: Record<string, true> | undefined, ids: string[]): Record<string, true> {
  const out = { ...deleted };
  for (const id of ids) out[id] = true;
  const keys = Object.keys(out);
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_DELETED))) delete out[k];
  return out;
}

/** Takes states of machine m: every chat of it (full; one not among them
 * is gone), or those that changed; one in STATE_DELETED is no more. */
export function applyStates(m: string, list: readonly ChatState[], full: boolean) {
  useChats.setState((s) => {
    const next: Record<string, ChatState> = full ? {} : { ...s.states[m] };
    const gone: string[] = [];
    const back: string[] = [];
    for (const st of list) {
      if (st.state === STATE_DELETED) {
        delete next[st.id];
        gone.push(st.id);
      } else {
        next[st.id] = st;
        back.push(st.id);
      }
    }
    if (full) for (const id of Object.keys(s.states[m] ?? {})) if (!next[id]) gone.push(id);
    const ids = Object.keys(next);
    // Within the host's own bound: the oldest go.
    if (ids.length > MAX_CHATS)
      for (const id of ids.sort((a, b) => next[a].updated.localeCompare(next[b].updated)).slice(0, ids.length - MAX_CHATS)) delete next[id];
    let deleted = s.deleted;
    if (gone.length) deleted = { ...deleted, [m]: forget(deleted[m], gone) };
    // A chat there again is not gone.
    if (back.some((id) => deleted[m]?.[id])) {
      const d = { ...deleted[m] };
      for (const id of back) delete d[id];
      deleted = { ...deleted, [m]: d };
    }
    return { states: { ...s.states, [m]: next }, deleted, full: full ? { ...s.full, [m]: true } : s.full };
  });
}

/** Puts a chat the page made or opened into the states (until the host's
 * watch tells of it). */
export function upsertState(m: string, st: ChatState) {
  if (!useChats.getState().states[m]?.[st.id]) applyStates(m, [st], false);
}

// ---- the states messages and the snapshot ----

/** The rev of each machine's states the page has; none while it has no
 * full list of the machine. */
const revs = new Map<string, number>();
/** The messages of machines without a full list, until the snapshot. */
const waiting = new Map<string, States[]>();
let snapshot: Promise<void> | undefined;
let snapshotAt = 0;
/** Machines that received a live states message while `snapshot` was in flight. */
let snapshotArrived: Set<string> | undefined;
/** Consecutive failed GET states retries since last success or reconnect. */
let snapshotRetries = 0;
/** Another read is owed once the one under way ended. */
let owed = false;
/** The next snapshot read replaces every machine's states (follow's
 * again). */
let replaceAll = false;
let owedTimer: ReturnType<typeof setTimeout> | undefined;

/** Reads the snapshot again: after the one under way, at most once in
 * SNAPSHOT_GAP_MS. */
function wantSnapshot() {
  if (snapshot) {
    owed = true;
    return;
  }
  const wait = SNAPSHOT_GAP_MS - (Date.now() - snapshotAt);
  if (wait <= 0) void loadSnapshot();
  else
    owedTimer ??= setTimeout(() => {
      owedTimer = undefined;
      void loadSnapshot();
    }, wait);
}

function take(m: string, st: States) {
  const have = revs.get(m);
  if (have !== undefined && st.rev !== 0 && st.rev <= have) return;
  snapshotArrived?.add(m);
  if (have === undefined && !st.full) {
    const list = waiting.get(m) ?? [];
    list.push(st);
    waiting.set(m, list.slice(-MAX_WAITING));
    wantSnapshot();
    return;
  }
  if (have !== undefined && !st.full && st.rev > have + 1) {
    // A gap: what changed meanwhile is not known. This message holds, and
    // the snapshot tells the rest.
    applyStates(m, st.states, false);
    takeHost(m, st);
    revs.set(m, st.rev);
    wantSnapshot();
    return;
  }
  applyStates(m, st.states, st.full);
  takeHost(m, st);
  revs.set(m, st.rev);
}

/** Takes the chat plugin's message for machine m (StatesData). */
export function applyMessage(m: string, data: unknown) {
  follow();
  const st = readStates(data);
  if (st) take(m, st);
}

/** Reads every machine's states (GET STATES_PATH) and applies them, then
 * the messages that came meanwhile with a higher rev. */
export function loadSnapshot(): Promise<void> {
  snapshot ??= (async () => {
    snapshotAt = Date.now();
    const arrived = new Set<string>();
    snapshotArrived = arrived;
    try {
      const machines = await chatApi.states();
      snapshotRetries = 0;
      const replacing = replaceAll;
      replaceAll = false;
      for (const [m, st] of Object.entries(machines)) {
        const have = revs.get(m);
        if (have === undefined || st.rev >= have || st.rev === 0) {
          applyStates(m, st.states, true);
          takeHost(m, st);
          revs.set(m, st.rev);
        }
      }
      if (replacing) forgetMachines((m) => !Object.hasOwn(machines, m) && !arrived.has(m));
    } catch {
      // Retry with bounded backoff so a transient GET states failure never
      // leaves stale chat states stranded until a manual page reload.
      if (following && isPluginOn(CHAT_PLUGIN) && snapshotRetries < SNAPSHOT_MAX_RETRIES) {
        const delay = Math.min(SNAPSHOT_RETRY_BASE_MS * 2 ** snapshotRetries, SNAPSHOT_RETRY_MAX_MS);
        snapshotRetries++;
        clearTimeout(owedTimer);
        owedTimer = setTimeout(() => {
          owedTimer = undefined;
          if (following && isPluginOn(CHAT_PLUGIN)) void loadSnapshot();
        }, delay);
      }
    } finally {
      if (snapshotArrived === arrived) snapshotArrived = undefined;
      snapshot = undefined;
      for (const [m, list] of [...waiting]) {
        if (!revs.has(m)) continue;
        waiting.delete(m);
        for (const st of list) take(m, st);
      }
      if (owed) {
        owed = false;
        wantSnapshot();
      }
    }
  })();
  return snapshot;
}

/** Forgets the states, revs and host metadata of the machines `gone` matches
 * (keeping `deleted` tombstones intact): the page does not know them now. */
function forgetMachines(gone: (m: string) => boolean) {
  for (const m of [...revs.keys()]) if (gone(m)) revs.delete(m);
  for (const m of [...waiting.keys()]) if (gone(m)) waiting.delete(m);
  useChats.setState((s) => {
    const ms = new Set<string>([
      ...Object.keys(s.states).filter(gone),
      ...Object.keys(s.full).filter(gone),
      ...Object.keys(s.hosts ?? {}).filter(gone),
    ]);
    if (!ms.size) return s;
    const states = { ...s.states };
    const full = { ...s.full };
    const hosts = s.hosts ? { ...s.hosts } : undefined;
    for (const m of ms) {
      delete states[m];
      delete full[m];
      if (hosts) delete hosts[m];
    }
    return hosts ? { states, full, hosts } : { states, full };
  });
}

/** Changes what an attached chat states (undefined: forgets it). A chat
 * that now failed as not_found (its agent's program gone since the machine
 * said which it can start, or never asked) has the machine asked again,
 * past the hub's cache, so that the menus stop offering it; the chat still
 * says why it failed. */
export function setLive(m: string, chat: string, patch: Partial<LiveChat> | undefined) {
  const k = liveKey(m, chat);
  if (patch?.error?.code === 'not_found' && useChats.getState().live[k]?.error?.code !== 'not_found')
    void loadAgents(m, { force: true, fresh: true });
  useChats.setState((s) => {
    if (!patch) {
      if (!(k in s.live)) return s;
      const live = { ...s.live };
      delete live[k];
      return { live };
    }
    const prev = s.live[k] ?? { link: 'attaching' };
    return { live: { ...s.live, [k]: { ...prev, ...patch } } };
  });
}

// ---- the agents ----

const asking = new Map<string, Promise<void>>();

/** Keeps what machine m said it can start (GET or POST agents), whoever
 * asked. */
export function rememberAgents(m: string, list: AgentStatus[]) {
  useChats.setState((s) => ({ agents: { ...s.agents, [m]: { list, at: Date.now() } } }));
}

/** How a page asks a machine for its agents (loadAgents). */
export interface AgentsAsk {
  /** Even when asked within AGENTS_TTL_MS. */
  force?: boolean;
  /** Past the hub's cache of the answer (?refresh=1). */
  fresh?: boolean;
  /** Starts the machine's chat host to ask when none serves. */
  start?: boolean;
}

/** Reads the agents machine m can start, unless asked within
 * AGENTS_TTL_MS. A GET starts no chat host: while none serves
 * (not_running), what the page knew stays. With start, a page that may
 * make changes then starts the machine's host to ask (POST agents), which
 * a new workspace does (probeAgents); a read-only page asks none. A
 * failure leaves what the page knew. */
export function loadAgents(m: string, o: AgentsAsk = {}): Promise<void> {
  const known = useChats.getState().agents[m];
  if (!o.force && known && Date.now() - known.at < AGENTS_TTL_MS) return Promise.resolve();
  const key = `${m}\0${o.start ? 'start' : 'peek'}\0${o.fresh ? 'fresh' : ''}`;
  let p = asking.get(key);
  if (!p) {
    const opts = o.fresh ? { refresh: true } : undefined;
    const ask = async () => {
      try {
        return await chatApi.agents(m, opts);
      } catch (e) {
        if (!o.start || !(e instanceof ChatFailure && e.code === 'not_running') || useStore.getState().viewOnly) throw e;
        return chatApi.startAgents(m, opts);
      }
    };
    p = ask()
      .then((list) => rememberAgents(m, list))
      .catch(() => {})
      .finally(() => asking.delete(key));
    asking.set(key, p);
  }
  return p;
}

/** Asks machine m which agents it can start, past the hub's cache,
 * starting its chat host to ask when none serves, so that the menus offer
 * only those (offeredKinds) before the user picks one: when a workspace is
 * made (follow asks when the machine is ready). Nothing while the plugin
 * is off. */
export function probeAgents(m: string): Promise<void> {
  if (!isPluginOn(CHAT_PLUGIN)) return Promise.resolve();
  return loadAgents(m, { force: true, fresh: true, start: true });
}

/** The chat kinds to offer on machine m: enabled providers that it can start
 * once it said which (follow asks when it is ready); every enabled kind with
 * a chat until then, or when its host could not be started to ask (an agent
 * that is missing then fails its chat with not_found, which asks again). */
export function offeredKinds(m: string): AgentKind[] {
  const values = useSettings.getState().values;
  const enabled = chatKinds().filter((k) => isChatProviderEnabled(values, k.id));
  const known = useChats.getState().agents[m];
  if (!known) return enabled;
  const ok = new Set(known.list.filter((a) => a.available).map((a) => a.kind));
  return enabled.filter((k) => ok.has(k.id));
}

/** Whether the tab bar's new-tab menu lists agent kind (chat.newTabMenu.<kind>,
 * on its page in Settings › AI): the user may keep the menu short; the
 * Chats panel and New Agent Chat offer the agent all the same. */
export const inNewTabMenu = (kind: string): boolean => settingValue(`chat.newTabMenu.${kind}`) !== false;

/** Whether machine m said which agents it can start. */
export const agentsKnown = (m: string): boolean => !!useChats.getState().agents[m];

// ---- following the page's connection and the machines ----

let following: (() => void) | undefined;

/** Starts, once per page: reads the snapshot now and each time the
 * page's event channel comes back (the revs start over with a hub that
 * started again) or the plugin is turned on, and each machine's agents
 * when it is ready, starting its chat host to ask when none serves (it
 * idles out), so that the menus offer only what the machine can start
 * (offeredKinds); all of it while the plugin is on. */
export function follow() {
  if (following) return;
  const ready = new Set<string>();
  const seenNotReady = new Set<string>();
  let on = isPluginOn(CHAT_PLUGIN);
  const machines = (prev?: Record<string, MachineState>) => {
    const all = useStore.getState().machines;
    if (prev) {
      const removed = Object.keys(prev).filter((m) => !all[m]);
      if (removed.length) {
        const gone = new Set(removed);
        forgetMachines((m) => gone.has(m));
        for (const m of removed) {
          ready.delete(m);
          seenNotReady.delete(m);
        }
      }
    }
    let reconnected = false;
    for (const [m, st] of Object.entries(all)) {
      const now = on && st.status === 'ready';
      if (now && !ready.has(m)) {
        ready.add(m);
        void loadAgents(m, { force: true, start: true });
        if (seenNotReady.delete(m)) {
          revs.delete(m);
          reconnected = true;
        }
      } else if (!now) {
        ready.delete(m);
        if (st.status !== 'ready') {
          seenNotReady.add(m);
          revs.delete(m);
        }
      }
    }
    for (const m of [...ready]) if (!all[m]) ready.delete(m);
    if (reconnected && on) {
      snapshotRetries = 0;
      clearTimeout(owedTimer);
      owedTimer = undefined;
      replaceAll = true;
      if (snapshot) owed = true;
      else void loadSnapshot();
    }
  };
  const again = () => {
    revs.clear();
    replaceAll = true;
    snapshotRetries = 0;
    clearTimeout(owedTimer);
    owedTimer = undefined;
    if (on) {
      if (snapshot) owed = true;
      else void loadSnapshot();
    }
  };
  const offs = [
    useStore.subscribe((s, prev) => {
      if (s.machines !== prev.machines) machines(prev.machines);
      if (s.connected && !prev.connected) again();
    }),
    useSettings.subscribe(() => {
      const now = isPluginOn(CHAT_PLUGIN);
      if (now === on) return;
      on = now;
      machines();
      again();
    }),
  ];
  following = () => offs.forEach((off) => off());
  machines();
  if (on) void loadSnapshot();
}

/** Stops following and forgets everything (tests). */
export function resetChats() {
  following?.();
  following = undefined;
  revs.clear();
  waiting.clear();
  asking.clear();
  snapshot = undefined;
  snapshotAt = 0;
  snapshotArrived = undefined;
  snapshotRetries = 0;
  owed = false;
  replaceAll = false;
  clearTimeout(owedTimer);
  owedTimer = undefined;
  useChats.setState(empty());
}

// The desktop app's chat sources (conversation/chatSourceCore.ts ChatSourceCore):
// on the page's chat connection (connection.ts), with the page's stores (the
// chats' states and live state, state.ts; the machines, state/store.ts), the
// hub's routes for pages of events and folder trust (api.ts), and the `@` files
// of the chat's directory (lib/files.ts).
//
// Unmounted sources keep their live subscription for KEEP_MS up to
// KEEP_IDLE, then detach their WebSocket while keeping a
// bounded in-memory snapshot in detachedCache so returning later reconnects
// incrementally from `last` with zero replay.
import { useEffect, useMemo } from 'react';
import { resourceCapability, useAccess } from '../../access';
import { ChatSourceCore, CommandError, type ChatConn, type ChatSourceHost, type DetachedSnapshot } from '../../conversation/chatSourceCore';
import { peekSavedScroll } from '../../conversation/scrollState';
import type { FileSuggestion } from '../../conversation/source';
import { listDir } from '../../lib/files';
import { useStore } from '../../state/store';
import { chatApi } from './api';
import { chatConnection } from './connection';
import { chatCwd, setLive, useChats } from './state';

export {
  ATTACH_WAIT_MS,
  INITIAL_TAIL_EVENTS,
  MAX_LIVE,
  MAX_STORED,
  PAGE_EVENTS,
  REPLAY_PROGRESS_MS,
  type ChatConn,
  type ChatSourceHost,
} from '../../conversation/chatSourceCore';
export { chatCwd };

/** How long a source no pane shows keeps its live subscription. */
export const KEEP_MS = 180_000;
/** The most sources no pane shows with a live subscription at once. */
export const KEEP_IDLE = 16;
/** The most detached in-memory snapshots kept after WS detach. */
export const DETACHED_MAX = 64;
/** Approximate byte cap across all detached in-memory snapshots. */
export const DETACHED_MAX_BYTES = 48 << 20;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The page's answers to a source on conn. */
function pageHost(conn: ChatConn): ChatSourceHost {
  return {
    conn,
    events: (m, chat, q) => chatApi.events(m, chat, q),
    // Read-only everywhere, or on m alone (a level of view there).
    viewOnly: (m) => useStore.getState().viewOnly || resourceCapability(useAccess.getState().capabilities, 'machine', m).level === 'view',
    knownSeq: (m, chat) => useChats.getState().states[m]?.[chat]?.seq ?? 0,
    machine: (m) => {
      const ms = useStore.getState().machines[m];
      return ms && { status: ms.status, hcState: ms.hc?.state };
    },
    setLive,
    forget: (m, chat) => dropDetached(keyOf(m, chat)),
  };
}

/** A chat's source of the page: the core's, with the chat's folder trust and
 * its directory's `@` files. */
export class ChatSourceImpl extends ChatSourceCore {
  constructor(m: string, chat: string, conn: ChatConn = chatConnection(), cached?: DetachedSnapshot) {
    super(m, chat, pageHost(conn), cached);
  }

  /** Trusts the chat's folder, and those below it, on its machine (the
   * hub's route trust, audited): its agents load the project's own
   * settings from their next start. */
  trust(): Promise<void> {
    return this.folderTrust(chatApi.trust);
  }
  /** Takes back the trust that covers the chat's folder on its machine
   * (the hub's route untrust, audited): its agents start without the
   * project's own settings again. */
  untrust(): Promise<void> {
    return this.folderTrust(chatApi.untrust);
  }
  private async folderTrust(ask: (m: string, cwd: string) => Promise<void>): Promise<void> {
    if (this.viewOnly) throw new CommandError('forbidden');
    const cwd = chatCwd(this.m, this.chat);
    if (!cwd?.startsWith('/')) throw new CommandError('bad_request');
    await ask(this.m, cwd);
  }

  private suggestAbort?: AbortController;

  /** The files and folders of the chat's directory that match what the
   * user typed after `@`. For non-empty relative queries that do not end in
   * `/`, tries the machine's recursive `/p/files/find` endpoint first and
   * falls back gracefully to `listDir` on the folder before the last `/`. */
  async suggestFiles(query: string, callerSignal?: AbortSignal): Promise<FileSuggestion[]> {
    const cwd = chatCwd(this.m, this.chat);
    if (!cwd?.startsWith('/') || /\s/.test(query)) return [];
    if (callerSignal?.aborted) return [];
    this.suggestAbort?.abort();
    const ac = new AbortController();
    this.suggestAbort = ac;
    const onCallerAbort = () => ac.abort();
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
    const signal = ac.signal;
    try {
      if (query !== '' && !query.startsWith('/') && !query.endsWith('/')) {
        try {
          const params = new URLSearchParams({ dir: cwd, query, limit: '50' });
          const r = await fetch(`/api/m/${encodeURIComponent(this.m)}/p/files/find?${params}`, { cache: 'no-store', signal });
          if (r.ok) {
            const j: unknown = await r.json();
            if (isObject(j) && Array.isArray(j.matches)) {
              const out: FileSuggestion[] = [];
              for (const m of j.matches.slice(0, 50)) {
                if (!isObject(m) || typeof m.path !== 'string' || !m.path || typeof m.rel !== 'string' || !m.rel) continue;
                const isDir = m.is_dir === true;
                const label = isDir && !m.rel.endsWith('/') ? `${m.rel}/` : m.rel;
                out.push(isDir ? { path: m.path, label, isDir: true } : { path: m.path, label });
              }
              return out;
            }
          }
        } catch {
          if (signal.aborted) return [];
          // Fall through to directory listing.
        }
      }
      if (signal.aborted) return [];
      const cut = query.lastIndexOf('/');
      const head = cut >= 0 ? query.slice(0, cut + 1) : '';
      const tail = (cut >= 0 ? query.slice(cut + 1) : query).toLowerCase();
      const dir = head.startsWith('/') ? head : `${cwd.replace(/\/+$/, '')}/${head}`;
      const listing = await listDir(this.m, dir.length > 1 ? dir.replace(/\/+$/, '') : dir, signal);
      const entries = (Array.isArray(listing?.entries) ? listing.entries : []).filter(
        (e) => e && typeof e.name === 'string' && e.name && !/\s/.test(e.name) && (tail.startsWith('.') || !e.name.startsWith('.')),
      );
      const starts = entries.filter((e) => e.name.toLowerCase().startsWith(tail));
      const within = entries.filter((e) => !e.name.toLowerCase().startsWith(tail) && e.name.toLowerCase().includes(tail));
      const base = dir.endsWith('/') ? dir : `${dir}/`;
      return [...starts, ...within].slice(0, 50).map((e) => ({
        path: base + e.name,
        label: head + e.name + (e.is_dir ? '/' : ''),
        ...(e.is_dir ? { isDir: true } : {}),
      }));
    } finally {
      callerSignal?.removeEventListener('abort', onCallerAbort);
      if (this.suggestAbort === ac) this.suggestAbort = undefined;
    }
  }
}

// ---- detached in-memory event cache (zero live WS subscriptions) ----

const detachedCache = new Map<string, DetachedSnapshot>();
let detachedBytes = 0;

function dropDetached(k: string): void {
  const old = detachedCache.get(k);
  if (!old) return;
  detachedCache.delete(k);
  detachedBytes = Math.max(0, detachedBytes - old.approxBytes);
}

function saveDetached(k: string, snap: DetachedSnapshot | undefined): void {
  if (!snap) return;
  const maxBytes = DETACHED_MAX_BYTES;
  const maxCount = DETACHED_MAX;
  if (snap.approxBytes > maxBytes || maxCount <= 0) return;
  dropDetached(k);
  detachedCache.set(k, snap);
  detachedBytes += snap.approxBytes;
  while (detachedCache.size > maxCount || detachedBytes > maxBytes) {
    const oldest = detachedCache.keys().next().value;
    if (oldest === undefined) break;
    dropDetached(oldest);
  }
}

function takeDetached(k: string): DetachedSnapshot | undefined {
  const snap = detachedCache.get(k);
  if (!snap) return undefined;
  dropDetached(k);
  return snap;
}

/** Number of snapshots currently held in the detached memory cache (tests). */
export function detachedCacheSize(): number {
  return detachedCache.size;
}

// ---- the sources the page has ----

interface Held {
  source: ChatSourceImpl;
  refs: number;
  timer?: ReturnType<typeof setTimeout>;
  /** When no pane held it any more. */
  idleSince: number;
}

const held = new Map<string, Held>();
const keyOf = (m: string, chat: string) => `${m}\n${chat}`;
let unwatchMachines: (() => void) | undefined;

function syncMachineWatch() {
  if (held.size > 0) {
    unwatchMachines ??= useStore.subscribe((st, prev) => {
      if (st.machines === prev.machines) return;
      for (const [m, info] of Object.entries(st.machines)) {
        const was = prev.machines[m];
        const machineUp = info.status === 'ready' && was?.status !== 'ready';
        const hcUp = info.hc?.state === 'ready' && was?.hc?.state !== 'ready';
        if (!machineUp && !hcUp) continue;
        for (const h of held.values()) if (h.source.m === m) h.source.wake();
      }
    });
  } else {
    unwatchMachines?.();
    unwatchMachines = undefined;
  }
}

function drop(k: string, keepCache = true) {
  const h = held.get(k);
  if (!h) return;
  clearTimeout(h.timer);
  held.delete(k);
  if (keepCache) saveDetached(k, h.source.snapshotForCache());
  h.source.stop();
  syncMachineWatch();
}

/** Lets go of h: kept KEEP_MS, the sources kept longest going first past
 * KEEP_IDLE. Idle (non-working) unreferenced sources are always evicted
 * before actively working ones so an active agent's subscription is protected. */
function idle(k: string, h: Held) {
  h.idleSince = Date.now();
  clearTimeout(h.timer);
  h.timer = setTimeout(() => drop(k, true), KEEP_MS);
  const idleOnes = [...held.entries()]
    .filter(([, x]) => x.refs === 0)
    .sort((a, b) => Number(a[1].source.active) - Number(b[1].source.active) || a[1].idleSince - b[1].idleSince);
  for (const [key] of idleOnes.slice(0, Math.max(0, idleOnes.length - KEEP_IDLE))) drop(key, true);
}

/** Stored user turns of a currently held chat source (empty when not attached). */
export function chatUserTurns(m: string, chat: string): Array<{ seq: number; text: string }> {
  return held.get(keyOf(m, chat))?.source.userTurns() ?? [];
}

/** The page's source of a chat, made when there is none (hydrating from the
 * detached in-memory cache when present); it is kept KEEP_MS unless held
 * (holdSource). */
export function chatSource(m: string, chat: string): ChatSourceImpl {
  const k = keyOf(m, chat);
  let h = held.get(k);
  if (!h) {
    const rawCached = takeDetached(k);
    const saved = peekSavedScroll(chat);
    const cached =
      rawCached &&
      (!saved ||
        saved.atEnd ||
        !saved.anchorSeq ||
        (rawCached.windowFirst !== undefined && saved.anchorSeq >= rawCached.windowFirst && saved.anchorSeq <= rawCached.last))
        ? rawCached
        : undefined;
    h = { source: new ChatSourceImpl(m, chat, chatConnection(), cached), refs: 0, idleSince: Date.now() };
    held.set(k, h);
    syncMachineWatch();
    idle(k, h);
  }
  return h.source;
}

/** Holds a chat's source until the function returned is called. */
export function holdSource(m: string, chat: string): () => void {
  const source = chatSource(m, chat);
  const k = keyOf(m, chat);
  const h = held.get(k)!;
  h.refs++;
  clearTimeout(h.timer);
  h.timer = undefined;
  source.wake();
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const now = held.get(k);
    if (now !== h) return;
    h.refs--;
    if (h.refs === 0) idle(k, h);
  };
}

/** The source of a chat for a component, held while it is mounted. */
export function useChatSource(m: string, chat: string | undefined): ChatSourceImpl | undefined {
  const source = useMemo(() => (chat ? chatSource(m, chat) : undefined), [m, chat]);
  useEffect(() => (chat ? holdSource(m, chat) : undefined), [m, chat]);
  return source;
}

/** Runs fn with a chat's source, attached, held meanwhile (a command from
 * a menu of a pane not shown). */
export async function withSource<T>(m: string, chat: string, fn: (s: ChatSourceImpl) => Promise<T>): Promise<T> {
  const release = holdSource(m, chat);
  try {
    return await fn(chatSource(m, chat));
  } finally {
    release();
  }
}

/** Ends every source and clears the detached cache (tests). */
export function dropSources() {
  for (const k of [...held.keys()]) drop(k, false);
  detachedCache.clear();
  detachedBytes = 0;
}

// @state desktop-chat-sources | Window, machine and chat | pane mount or command | share one attachment until the final release | evict idle subscriptions by age and count | ChatSourceCore
// @state-input detached-chat-snapshots | Reattach from the detached window once
// The desktop app's chat sources (conversation/chatSourceCore.ts ChatSourceCore):
// on the page's chat connection (connection.ts), with the page's stores (the
// chats' states and live state, state.ts; the machines, state/store.ts), the
// hub's routes for pages of events and folder trust (api.ts), and the `@` files
// of the chat's directory (mentions/files.ts).
//
// Unmounted sources keep their live subscription for KEEP_MS up to
// KEEP_IDLE, then detach their WebSocket while keeping a
// bounded in-memory snapshot in detachedCache so returning later reconnects
// incrementally from `last` with zero replay.
import { useLayoutEffect, useState } from 'react';
import {
  ChatSourceCore,
  CommandError,
  type ChatConn,
  type ChatSourceHost,
  type DetachedSnapshot,
} from '@workspace/conversation/chatSourceCore';
import { DetachedSnapshots } from '@workspace/conversation/detachedSnapshots';
import type { FileSuggestion } from '@workspace/conversation/source';
import { findFiles } from '@host/mentions';
import { useStore } from '@host/windowState';
import { chatApi } from './api';
import { chatConnection } from './connection';
import { chatCwd, chatHandedOverTo, setLive, useChats } from './state';

export { INITIAL_TAIL_EVENTS } from '@workspace/conversation/chatSourceCore';
export { chatCwd };

/** How long a source no pane shows keeps its live subscription. */
export const KEEP_MS = 180_000;
/** The most sources no pane shows with a live subscription at once. */
export const KEEP_IDLE = 16;
/** The most detached in-memory snapshots kept after WS detach. */
export const DETACHED_MAX = 64;
/** Approximate byte cap across all detached in-memory snapshots. */
export const DETACHED_MAX_BYTES = 48 << 20;

/** The page's answers to a source on conn. */
function pageHost(conn: ChatConn): ChatSourceHost {
  return {
    conn,
    events: (m, chat, q) => chatApi.events(m, chat, q),
    viewOnly: (m, chat) => !!chatHandedOverTo(useChats.getState(), m, chat),
    knownSeq: (m, chat) => useChats.getState().states[m]?.[chat]?.seq ?? 0,
    machine: (m) => {
      const ms = useStore.getState().machines[m];
      return ms && { status: ms.status };
    },
    setLive,
    forget: (m, chat) => detachedCache.take(keyOf(m, chat)),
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
    if (this.viewOnly) throw new CommandError('handed_over');
    const cwd = chatCwd(this.m, this.chat);
    if (!cwd?.startsWith('/')) throw new CommandError('bad_request');
    await ask(this.m, cwd);
  }

  private suggestAbort?: AbortController;

  /** The files and folders of the chat's directory that match what the
   * user typed after `@` (mentions/files.ts, as every input that takes
   * mentions finds them); a newer query aborts the one before. */
  async suggestFiles(query: string, callerSignal?: AbortSignal): Promise<FileSuggestion[]> {
    const cwd = chatCwd(this.m, this.chat);
    if (!cwd?.startsWith('/') || /\s/.test(query)) return [];
    if (callerSignal?.aborted) return [];
    this.suggestAbort?.abort();
    const ac = new AbortController();
    this.suggestAbort = ac;
    const onCallerAbort = () => ac.abort();
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
    try {
      return await findFiles(this.m, cwd, query, ac.signal);
    } finally {
      callerSignal?.removeEventListener('abort', onCallerAbort);
      if (this.suggestAbort === ac) this.suggestAbort = undefined;
    }
  }
}

const detachedCache = new DetachedSnapshots(DETACHED_MAX, DETACHED_MAX_BYTES);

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
  /** KEEP_MS elapsed while pending commands were still in flight; drop on drain. */
  expired: boolean;
  /** Unsubscribes from source.onCommandsIdle while in the idle pool. */
  offIdle?: () => void;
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
        if (!machineUp) continue;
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
  h.timer = undefined;
  h.offIdle?.();
  h.offIdle = undefined;
  held.delete(k);
  if (keepCache) detachedCache.save(k, h.source.snapshotForCache());
  h.source.stop();
  syncMachineWatch();
}

function armIdleTimer(k: string, h: Held, delayMs: number) {
  clearTimeout(h.timer);
  h.timer = setTimeout(
    () => {
      h.timer = undefined;
      if (held.get(k) !== h || h.refs > 0) return;
      if (h.source.hasPendingCommands) {
        h.expired = true;
        return;
      }
      drop(k);
    },
    Math.max(0, delayMs),
  );
}

/** Evicts excess idle sources past KEEP_IDLE: only unreferenced sources with
 * no pending commands are eligible (inactive first, oldest first). */
function reapIdle() {
  let totalIdle = 0;
  const evictable: Array<[string, Held]> = [];
  for (const [k, x] of held.entries()) {
    if (x.refs !== 0) continue;
    totalIdle++;
    if (!x.source.hasPendingCommands) evictable.push([k, x]);
  }
  const excess = totalIdle - KEEP_IDLE;
  if (excess <= 0 || evictable.length === 0) return;
  evictable.sort((a, b) => Number(a[1].source.active) - Number(b[1].source.active) || a[1].idleSince - b[1].idleSince);
  for (const [key] of evictable.slice(0, excess)) drop(key);
}

function onIdleCommandsDrained(k: string, h: Held) {
  if (held.get(k) !== h || h.refs > 0 || h.source.hasPendingCommands) return;
  const elapsed = Date.now() - h.idleSince;
  if (h.expired || elapsed >= KEEP_MS) {
    drop(k);
    return;
  }
  reapIdle();
  if (held.get(k) === h && h.refs === 0 && h.timer === undefined) {
    armIdleTimer(k, h, KEEP_MS - elapsed);
  }
}

/** Lets go of h: kept KEEP_MS, the sources kept longest going first past
 * KEEP_IDLE. Sources with pending commands are protected until their commands
 * settle, then reaped immediately if expired or over capacity; among evictable
 * idle sources, non-working ones go before actively working ones. */
function idle(k: string, h: Held) {
  h.idleSince = Date.now();
  h.expired = false;
  h.offIdle?.();
  h.offIdle = h.source.onCommandsIdle(() => onIdleCommandsDrained(k, h));
  armIdleTimer(k, h, KEEP_MS);
  reapIdle();
}

/** Stored user turns of a currently held chat source (empty when not attached). */
export function chatUserTurns(m: string, chat: string): Array<{ seq: number; text: string }> {
  return held.get(keyOf(m, chat))?.source.userTurns() ?? [];
}

/** Only the last release puts a source in the idle pool. A newly attached
 * source may not know its agent is working yet. */
export function holdSource(m: string, chat: string) {
  const k = keyOf(m, chat);
  let h = held.get(k);
  if (h) {
    h.refs++;
    clearTimeout(h.timer);
    h.timer = undefined;
    h.expired = false;
    h.offIdle?.();
    h.offIdle = undefined;
    h.source.wake();
  } else {
    h = { source: new ChatSourceImpl(m, chat, chatConnection(), detachedCache.take(k)), refs: 1, idleSince: 0, expired: false };
    held.set(k, h);
    syncMachineWatch();
  }
  let released = false;
  return {
    source: h.source,
    release() {
      if (released || held.get(k) !== h) return;
      released = true;
      if (--h.refs === 0) idle(k, h);
    },
  };
}

/** Start the subscription only once a pane has committed. */
export function useChatSource(m: string, chat: string): ChatSourceImpl | undefined {
  const [source, setSource] = useState<ChatSourceImpl>();
  useLayoutEffect(() => {
    const lease = holdSource(m, chat);
    setSource(lease.source);
    return lease.release;
  }, [m, chat]);
  return source?.m === m && source.chat === chat ? source : undefined;
}

/** Runs fn with a chat's source, attached, held meanwhile (a command from
 * a menu of a pane not shown). */
export async function withSource<T>(m: string, chat: string, fn: (s: ChatSourceImpl) => Promise<T>): Promise<T> {
  const { source, release } = holdSource(m, chat);
  try {
    return await fn(source);
  } finally {
    release();
  }
}

/** Ends every source and clears the detached cache (on plugin deactivation and in tests). */
export function dropSources() {
  for (const k of [...held.keys()]) drop(k, false);
  detachedCache.clear();
}

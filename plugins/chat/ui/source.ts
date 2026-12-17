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

export {
  ATTACH_WAIT_MS,
  INITIAL_TAIL_EVENTS,
  MAX_LIVE,
  MAX_STORED,
  PAGE_EVENTS,
  REPLAY_PROGRESS_MS,
  type ChatConn,
  type ChatSourceHost,
} from '@workspace/conversation/chatSourceCore';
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
      return ms && { status: ms.status, hcState: ms.hc?.state };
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
  if (keepCache) detachedCache.save(k, h.source.snapshotForCache());
  h.source.stop();
  syncMachineWatch();
}

/** Lets go of h: kept KEEP_MS, the sources kept longest going first past
 * KEEP_IDLE. Idle (non-working) unreferenced sources are always evicted
 * before actively working ones so an active agent's subscription is protected. */
function idle(k: string, h: Held) {
  h.idleSince = Date.now();
  h.timer = setTimeout(() => drop(k), KEEP_MS);
  const idleOnes = [...held.entries()]
    .filter(([, x]) => x.refs === 0)
    .sort((a, b) => Number(a[1].source.active) - Number(b[1].source.active) || a[1].idleSince - b[1].idleSince);
  for (const [key] of idleOnes.slice(0, Math.max(0, idleOnes.length - KEEP_IDLE))) drop(key);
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
    h.source.wake();
  } else {
    h = { source: new ChatSourceImpl(m, chat, chatConnection(), detachedCache.take(k)), refs: 1, idleSince: 0 };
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

// A chat's source on the phone: the shared chat source core
// (web/src/conversation/chatSourceCore.ts ChatSourceCore) on the phone's chat
// connection (connection.ts) and operations. It loads a chat as the desktop
// app does: cold, its last INITIAL_TAIL_EVENTS stored events, replayed into
// the view at once; older ones a page at a time as the user scrolls up
// (chat.read before the first it has); after the session came back only
// what came since (attach from its last sequence number).
//
// The phone shows one chat at a time: a source lives while its page is shown.
// The page left, the source ends its subscription and its events are kept,
// in the hub's scope (at most CACHE_MAX chats, CACHE_MAX_BYTES; a hub
// removed forgets its), so that coming back attaches after the last of them
// rather than loading the chat again.
import { useEffect, useState } from 'react';
import type { Event, EventsPage } from '../../../web/src/conversation/chatProtocol.ts';
import { ChatSourceCore, CommandError, type ChatSourceHost, type DetachedSnapshot } from '../../../web/src/conversation/chatSourceCore.ts';
import type { ChatSource, WindowState } from '../../../web/src/conversation/source.ts';
import type { SourceEvent } from '../../../web/src/conversation/model.ts';
import { inClientScope, onForgetClientScope, scopedKey } from '../../../web/src/lib/clientScope.ts';
import type { MobileOpsClient } from '../ops/index.ts';
import { observesOnly, sessionKey, useMobileStore } from '../state/mobileStore.ts';
import { MobileChatConnection } from './connection.ts';

/** Chats whose events are kept once their page is left, and their bytes. */
export const CACHE_MAX = 8;
export const CACHE_MAX_BYTES = 8 << 20;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const seq = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0);

const connections = new WeakMap<MobileOpsClient, MobileChatConnection>();

/** The chat connection of ops, made at its first use. */
export function chatConnectionOf(ops: MobileOpsClient): MobileChatConnection {
  let conn = connections.get(ops);
  if (!conn) connections.set(ops, (conn = new MobileChatConnection(ops)));
  return conn;
}

const cache = new Map<string, DetachedSnapshot>();
let cacheBytes = 0;

function dropCached(k: string): DetachedSnapshot | undefined {
  const snap = cache.get(k);
  if (!snap) return undefined;
  cache.delete(k);
  cacheBytes = Math.max(0, cacheBytes - snap.approxBytes);
  return snap;
}

function keepCached(k: string, snap: DetachedSnapshot | undefined): void {
  if (!snap || snap.approxBytes > CACHE_MAX_BYTES) return;
  dropCached(k);
  cache.set(k, snap);
  cacheBytes += snap.approxBytes;
  while (cache.size > CACHE_MAX || cacheBytes > CACHE_MAX_BYTES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    dropCached(oldest);
  }
}

/** Forgets every chat kept (tests). */
export function clearChatCache(): void {
  cache.clear();
  cacheBytes = 0;
}

// The chats kept of a hub removed go with it.
onForgetClientScope((scope) => {
  for (const k of [...cache.keys()]) if (inClientScope(k, scope)) dropCached(k);
});

/** The phone's answers to a chat source on ops. */
export function phoneSourceHost(ops: MobileOpsClient): ChatSourceHost {
  return {
    conn: chatConnectionOf(ops),
    async events(m, chat, q): Promise<EventsPage> {
      let promise;
      try {
        promise = ops.call('chat.read', {
          machineId: m,
          chatId: chat,
          ...(q.before !== undefined ? { before: q.before } : { after: q.after ?? 0 }),
          ...(q.limit !== undefined ? { limit: q.limit } : {}),
        }).promise;
      } catch (e) {
        throw new CommandError('busy', e instanceof Error ? e.message : String(e));
      }
      const reply = await promise;
      if (!reply.ok) throw new CommandError(reply.error ?? 'failed');
      const r = isObject(reply.result) ? reply.result : {};
      return {
        events: Array.isArray(r.events) ? r.events.filter((e): e is Event => isObject(e) && typeof e.t === 'string') : [],
        first: seq(r.first),
        last: seq(r.last),
        hasEarlier: r.hasEarlier === true,
        hasLater: r.hasLater === true,
      };
    },
    viewOnly: (m) => observesOnly(useMobileStore.getState().levels, m),
    knownSeq: (m, chat) => useMobileStore.getState().chatStates[m]?.[chat]?.seq ?? 0,
    machine: (m) => {
      const st = useMobileStore.getState().machines.find((x) => x.id === m);
      return st && { status: st.status };
    },
    // The page tells the hub's connection in its notices, not the chat's link.
    setLive: () => {},
    forget: (m, chat) => void dropCached(cacheKey(m, chat)),
  };
}

/** What the phone offers of a chat: the source's events, its windows and
 * the commands of the phone's operations. Rewinding, `@` files and folder
 * trust are the desktop app's. */
export interface PhoneChatSource extends ChatSource {
  /** Ends the source; its events are kept for a return. */
  close(): void;
  /** The highest stored sequence number given so far. */
  lastSeq(): number;
}

/** A chat's key in the cache: its machine's and own id in the hub's scope. */
const cacheKey = (m: string, chat: string) => scopedKey(sessionKey(m, chat));

export function openChatSource(ops: MobileOpsClient, m: string, chat: string): PhoneChatSource {
  const k = cacheKey(m, chat);
  const core = new ChatSourceCore(m, chat, phoneSourceHost(ops), dropCached(k));
  let last = 0;
  const offSeq = core.subscribe((ev: SourceEvent) => {
    const s = (ev as { seq?: unknown; live?: unknown }).seq;
    if (typeof s === 'number' && (ev as { live?: unknown }).live !== true && s > last) last = s;
  });
  return {
    // The composer's draft and input history, and the reading position, are
    // kept by it: in the hub's scope (state/mobileStore.ts).
    id: scopedKey(chat),
    get viewOnly() {
      return core.viewOnly;
    },
    subscribe: (fn) => core.subscribe(fn),
    loadEarlier: () => core.loadEarlier(),
    loadLater: () => core.loadLater(),
    jumpToLatest: () => core.jumpToLatest(),
    subscribeWindow: (fn: (w: WindowState) => void) => core.subscribeWindow(fn),
    send: (content, clientId, delivery) => core.send(content, clientId, delivery),
    cancel: () => core.cancel(),
    respond: (permission, reply) => core.respond(permission, reply),
    answer: (question, reply) => core.answer(question, reply),
    setConfig: (id, value) => core.setConfig(id, value),
    cancelQueued: (message) => core.cancelQueued(message),
    steerQueued: (message, delivery) => core.steerQueued(message, delivery),
    compact: (instructions) => core.compact(instructions),
    stopTask: (taskId) => core.stopTask(taskId),
    lastSeq: () => last,
    close() {
      offSeq();
      keepCached(k, core.snapshotForCache());
      core.stop();
    },
  };
}

/** The source of the chat a page shows, while it shows it (undefined until
 * it is opened). */
export function useChatSource(ops: MobileOpsClient, m: string, chat: string): PhoneChatSource | undefined {
  const k = sessionKey(m, chat);
  const [held, setHeld] = useState<{ k: string; ops: MobileOpsClient; source: PhoneChatSource }>();
  useEffect(() => {
    const source = openChatSource(ops, m, chat);
    setHeld({ k, ops, source });
    return () => source.close();
  }, [ops, m, chat, k]);
  return held && held.k === k && held.ops === ops ? held.source : undefined;
}

// GET /api/p/chat/hosts: every machine with its chat host, whether one runs
// and its agents' sessions, for the panel that shows them. It starts no
// host.
import * as chat from '#shared/proto/chatproto/index.ts';
import { CoalesceCache } from '#shared/lib/cache.ts';
import { asChatError } from './errors.ts';
import type { HostConn, Response } from './hostconn.ts';
import type { ChatSwitchboard } from './switchboard.ts';
import { NOT_RUNNING } from './protocol.ts';

/** How long a /hosts overview fan-out is cached on the hub (coalesces
 * multi-tab polling while staying fresh after host changes). */
export const OVERVIEW_CACHE_TTL_MS = 2_000;

const caches = new WeakMap<ChatSwitchboard, CoalesceCache<HostOverview[]>>();

function cacheOf(board: ChatSwitchboard): CoalesceCache<HostOverview[]> {
  let c = caches.get(board);
  if (!c) {
    c = new CoalesceCache<HostOverview[]>({ ttlMs: OVERVIEW_CACHE_TTL_MS, maxEntries: 1 });
    caches.set(board, c);
  }
  return c;
}

/** Drops any cached host overview for board (called after host lifecycle
 * changes or machine removals). */
export function invalidateOverviews(board: ChatSwitchboard): void {
  caches.get(board)?.clear();
}

/** One machine's chat host and its active sessions. */
export interface HostOverview {
  machine: string;
  label: string;
  machineStatus: string;
  running: boolean;
  /** running, stopped (no host serves), offline (the machine is not
   * connected) or error (error and message say why). */
  status: string;
  pid?: number;
  version?: string;
  proto?: number;
  terminalId?: string;
  startedAt?: string;
  socket?: string;
  base?: string;
  conns?: number;
  watchers?: number;
  liveAgents?: number;
  totalChats: number;
  totalBytes?: number;
  ending?: number;
  settings?: unknown;
  sessions: unknown[];
  error?: string;
  message?: string;
}

const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** o in its order, without its members that are empty (undefined, "" or
 * 0) but those every overview has. */
function overview(o: HostOverview): HostOverview {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    const always =
      k === 'machine' ||
      k === 'label' ||
      k === 'machineStatus' ||
      k === 'running' ||
      k === 'status' ||
      k === 'totalChats' ||
      k === 'sessions';
    if (always || (v !== undefined && v !== '' && v !== 0)) out[k] = v;
  }
  return out as unknown as HostOverview;
}

/** Every machine's chat host, as it is now; each asked within ms. Concurrent
 * callers share one fan-out and reuse the result for OVERVIEW_CACHE_TTL_MS
 * unless refresh is true. */
export async function overviews(
  board: ChatSwitchboard,
  signal: AbortSignal,
  ms: number,
  o: { refresh?: boolean } = {},
): Promise<HostOverview[]> {
  return cacheOf(board).get('hosts', { signal, refresh: o.refresh }, (shared) => fetchOverviews(board, shared, ms));
}

async function fetchOverviews(board: ChatSwitchboard, signal: AbortSignal, ms: number): Promise<HostOverview[]> {
  const states = board.o.machines.states();
  return Promise.all(
    states.map(async (st) => {
      const base: HostOverview = {
        machine: st.id,
        label: st.label,
        machineStatus: st.status,
        running: false,
        status: '',
        totalChats: board.watch.chatCount(st.id),
        sessions: [],
      };
      if (!board.isReady(st.id)) return overview({ ...base, status: 'offline' });
      return overview(await hostOverview(board, st.id, base, AbortSignal.any([signal, AbortSignal.timeout(ms)])));
    }),
  );
}

const failed = (base: HostOverview, e: unknown): HostOverview => {
  const pe = asChatError(e);
  if (pe.code === NOT_RUNNING) return { ...base, status: 'stopped' };
  return { ...base, status: 'error', error: pe.code, message: pe.message };
};

/** Asks one request of machine m's host without starting one. */
async function ask(board: ChatSwitchboard, m: string, req: chat.Request, signal: AbortSignal): Promise<Response> {
  const c: HostConn = await board.link.dial(m, { start: false, reserved: false, signal });
  try {
    return await c.send(req);
  } finally {
    c.close();
  }
}

async function hostOverview(board: ChatSwitchboard, m: string, base: HostOverview, signal: AbortSignal): Promise<HostOverview> {
  let hs: Record<string, unknown> | null | undefined;
  try {
    hs = (await ask(board, m, { op: chat.Op.HostStatus }, signal)).hostStatus;
  } catch (e) {
    return failed(base, e);
  }
  if (!hs) return failed(base, new chat.ChatProtoError({ code: chat.Code.Failed, message: 'no host status' }));
  return {
    ...base,
    running: true,
    status: 'running',
    pid: num(hs.pid),
    version: str(hs.version),
    proto: num(hs.proto),
    terminalId: str(hs.terminalId),
    startedAt: str(hs.startedAt),
    socket: str(hs.socket),
    base: str(hs.base),
    conns: num(hs.conns),
    watchers: num(hs.watchers),
    liveAgents: num(hs.liveAgents),
    totalChats: num(hs.totalChats),
    totalBytes: num(hs.totalBytes),
    ending: num(hs.ending),
    settings: hs.settings ?? {},
    sessions: Array.isArray(hs.sessions) ? hs.sessions : [],
  };
}

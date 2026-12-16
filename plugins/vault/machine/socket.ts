// The variable vault's machine side: the MCP servers of the vault connect
// to <run>/vault.sock (0600, in the 0700 run directory, and only this
// user's processes), and each request is asked of every hub of the
// agent's sessions over a stream with op vault, the process chain behind
// it in the header, as the kernel names it (the request's own claims about
// its client are not trusted). Values live in the hubs' vaults, and the
// user may answer on any of them.
import type { Socket } from 'node:net';
import { posix } from 'node:path';
import { Reader } from '../../../backend/shared/lib/streamio.ts';
import {
  MAX_VAULT_PROCESSES,
  Op,
  VaultTool,
  readLine,
  writeLine,
  type VaultProcess,
  type VaultRequest,
  type VaultResponse,
} from '../../../backend/shared/proto/agentproto/index.ts';
import { closeStream } from '../../../backend/shared/proto/yamux.ts';
import type { MachineSession } from '../../../backend/machine/feature.ts';
import { serveQueuedPeerSocket, type ServePeerSocketOptions } from '../../../backend/machine/sockets.ts';
import { parentOf } from '../../../backend/machine/sys/proc.ts';
import { VAULT_SOCKET } from '../protocol.ts';

/** Bounds the MCP server connections relayed at once; more wait up to MAX_WAITING. */
export const MAX_CONNS = 16;
/** Bounds the number of accepted connections queued behind MAX_CONNS. */
export const MAX_WAITING = 64;
/** How long a request waits for the MCP server's request, and each hub
 * for its reply to the stream. */
const ASK_MS = 30_000;

export interface VaultSocketOptions extends ServePeerSocketOptions {
  run: string;
  sessions: () => readonly Pick<MachineSession, 'ask'>[];
  /** Override max active concurrent relays (tests). */
  maxConns?: number;
  /** Override max queued connections behind maxConns (tests). */
  maxWaiting?: number;
  /** Override process-chain lookup (tests). */
  chainOf?: (pid: number) => VaultProcess[];
}

/** The process pid (connected to vault.sock) and its parents, up to
 * MAX_VAULT_PROCESSES, as the kernel names them; it stops at init and at a
 * process that is gone. */
export function processChain(pid: number): VaultProcess[] {
  const chain: VaultProcess[] = [];
  while (pid > 1 && chain.length < MAX_VAULT_PROCESSES) {
    const p = parentOf(pid);
    if (!p) break;
    chain.push({ pid, name: p.name });
    if (p.ppid === pid) break;
    pid = p.ppid;
  }
  return chain;
}

/** Serves vault.sock until signal ends; the newest agent of the instance
 * serves it (sockets.ts). */
export function serveVault(o: VaultSocketOptions): Promise<void> {
  const chainOf = o.chainOf ?? processChain;
  return serveQueuedPeerSocket(
    'vault',
    posix.join(o.run, VAULT_SOCKET),
    (c, cred) => {
      // The parent can exit and its PID can be reused while waiting.
      const chain = chainOf(cred.pid);
      return () => relayVault(o.sessions(), c, chain, o.signal);
    },
    {
      ...o,
      maxConns: Math.max(1, o.maxConns ?? MAX_CONNS),
      maxWaiting: Math.max(0, o.maxWaiting ?? MAX_WAITING),
      busy: (c) => {
        o.logger('vault: refused a connection: queue full');
        void writeLine(c, { ok: false, code: 'busy', error: 'too many vault requests queued' } satisfies VaultResponse)
          .catch(() => {})
          .finally(() => c.end());
      },
    },
  );
}

/** Asks every session's hub for one MCP server request (once it sent it,
 * within ASK_MS). The first hub that grants get or env answers, and the
 * other hubs' streams close, which withdraws their questions; list
 * answers with every hub's variables. The request fails only when every
 * hub refused it, with the most telling refusal. The MCP server going
 * away ends every question. */
export async function relayVault(
  sessions: readonly Pick<MachineSession, 'ask'>[],
  c: Socket,
  chain: VaultProcess[],
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    c.destroy();
    return;
  }
  const reader = new Reader(c);
  const answer = (r: VaultResponse) => writeLine(c, r).catch(() => {});
  try {
    const t = setTimeout(() => c.destroy(), ASK_MS);
    const abortRead = () => c.destroy();
    signal.addEventListener('abort', abortRead, { once: true });
    let line: string;
    try {
      line = await reader.line(1 << 20);
    } catch {
      return;
    } finally {
      clearTimeout(t);
      signal.removeEventListener('abort', abortRead);
    }
    if (signal.aborted) return;
    let raw: unknown;
    let req: VaultRequest;
    try {
      raw = JSON.parse(line);
      req = raw as VaultRequest;
      if (!req || typeof req !== 'object' || Array.isArray(req)) throw new Error('not an object');
    } catch {
      return void (await answer({ ok: false, code: 'bad_request', error: 'not a request' }));
    }
    if (sessions.length === 0) return void (await answer({ ok: false, code: 'unavailable', error: 'no hub is connected' }));
    const ac = new AbortController();
    const stop = () => ac.abort();
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    // The MCP server sends nothing more: its leaving is the end.
    const rest = reader.release();
    rest.on('end', stop).on('close', stop).on('error', stop);
    if (c.destroyed) stop();
    rest.resume();
    try {
      const refusals: VaultResponse[] = [];
      let list: VaultResponse | null = null;
      const pending = sessions.map((s) => askVault(s, chain, raw, ac.signal));
      const settled = new Set<number>();
      while (settled.size < pending.length) {
        const [i, resp] = await Promise.race(
          pending.map((p, i) => (settled.has(i) ? new Promise<never>(() => {}) : p.then((r) => [i, r] as const))),
        );
        settled.add(i);
        if (!resp.ok) refusals.push(resp);
        else if (req.tool === VaultTool.List) list = mergeLists(list, resp);
        else {
          ac.abort();
          return void (await answer(resp));
        }
      }
      await answer(list ?? vaultRefusal(refusals));
    } finally {
      ac.abort();
      signal.removeEventListener('abort', stop);
    }
  } finally {
    c.end();
  }
}

/** Asks the hub of session s for one request: a refusal when the hub does
 * not take the stream (its vault feature is off) or goes away. */
async function askVault(s: Pick<MachineSession, 'ask'>, chain: VaultProcess[], raw: unknown, signal: AbortSignal): Promise<VaultResponse> {
  const gone: VaultResponse = { ok: false, code: 'unavailable', error: 'the hub went away' };
  let conn;
  try {
    const r = await s.ask({ op: Op.Vault, process: chain }, ASK_MS, signal);
    conn = r.conn;
    if (!r.reply.ok) return { ok: false, code: r.reply.code || 'unavailable', error: r.reply.error };
  } catch {
    return gone;
  }
  const st = conn.stream;
  const end = () => st.destroy();
  signal.addEventListener('abort', end, { once: true });
  if (signal.aborted) end();
  try {
    await writeLine(st, raw);
    // The hub bounds the wait for the user's answer itself.
    return await readLine<VaultResponse>(conn.reader);
  } catch {
    return gone;
  } finally {
    signal.removeEventListener('abort', end);
    conn.reader.release();
    closeStream(st);
  }
}

/** list's variables with resp's: a name listed by several hubs is listed
 * once, as the first answer had it. */
export function mergeLists(list: VaultResponse | null, resp: VaultResponse): VaultResponse {
  if (!list) return { ...resp, variables: [...(resp.variables ?? [])] };
  const have = new Set((list.variables ?? []).map((v) => v.name));
  for (const v of resp.variables ?? [])
    if (!have.has(v.name)) {
      (list.variables ??= []).push(v);
      have.add(v.name);
    }
  return list;
}

/** Refusals ranked: the user's own answer first, then what the user can
 * change, then what the request got wrong, then a hub that could not
 * answer. */
const REFUSAL_ORDER = ['denied', 'vault_locked', 'inject_only', 'not_found', 'busy', 'bad_request'];

/** The refusal of a request every hub refused. */
export function vaultRefusal(refusals: VaultResponse[]): VaultResponse {
  const rank = (code?: string) => {
    const i = REFUSAL_ORDER.indexOf(code ?? '');
    return i >= 0 ? i : REFUSAL_ORDER.length;
  };
  let best: VaultResponse = { ok: false, code: 'unavailable', error: 'no hub answered' };
  refusals.forEach((r, i) => {
    if (i === 0 || rank(r.code) < rank(best.code)) best = r;
  });
  return best;
}

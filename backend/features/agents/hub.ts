// The agents feature's hub side: the sessions of the coding agents in the
// machines' terminals. While it is on, the terminals feature asks each
// machine's detect stream for the session each agent terminal runs
// (plugins.agents.enabled); this feature serves the page's questions:
//
//   - GET /api/m/:id/p/agents/resolve?kind=&session=&cwd=: whether a
//     session's transcript exists and ran in the directory cwd
//     ({ok, code?}); at most maxResolving run at once per machine (more:
//     429 busy), each a search of the machine's session directories for
//     an id it does not know.
//   - GET /api/m/:id/p/agents/tail?s=<kind>~<session>~<from>[~b]&wait=<ms>:
//     bounded transcript pages for up to maxTailRefs unambiguous sessions
//     (read-only, error codes only, no image bytes forwarded).
//   - GET /api/m/:id/p/agents/candidates?terminal=<address>: the sessions
//     the user may choose from for the agent in a terminal ({kind,
//     candidates, code?}: id, reason, directory with "~", times, title or
//     first prompt), shared with the resolves' limit.
//   - POST /api/m/:id/p/agents/choose {terminal, session}: the user's
//     choice of that agent's session ("" for none of the offered ones),
//     which the machine's detect streams take until the agent's process
//     ends or a session starts in its directory; operate, audited as
//     agents.choose.
//
// Everything a request names is checked here before the machine is asked
// (400 bad_request), and the machine checks it again. The request to the
// machine ends with the HTTP request. The reading routes are a viewer's
// and not audited.
import { byId, validSessionIdFor } from '#shared/agents/kinds.ts';
import { CoalesceCache } from '#shared/lib/cache.ts';
import { TranscriptLimits, type TranscriptRef } from '#shared/proto/agentproto/index.ts';
import { defineFeature } from '#kernel/feature.ts';
import { Fail } from '#kernel/fail.ts';
import { agentsProtocol, ERROR_CODES, terminalAddress } from './protocol.ts';

/** Resolves a machine serves at once; more are answered 429 busy. */
export const MAX_RESOLVING = 8;
/** Tail requests a machine serves at once; more are answered 429 busy. */
export const MAX_TAILING = 16;
/** Waiting (long-poll) tail requests a machine serves at once. */
export const MAX_TAIL_WAITING = 6;
/** Bounds the directory of a resolve, in bytes. */
export const MAX_CWD = 4096;
/** How long a resolve answer is cached on the hub, in ms. Coalesces
 * multi-tab layout restores asking for the same session. */
export const RESOLVE_CACHE_TTL_MS = 5_000;
const RESOLVE_CACHE_MAX = 256;

export interface AgentsOptions {
  /** Resolves at once per machine (MAX_RESOLVING). */
  maxResolving?: number;
  /** Concurrent tail calls per machine (MAX_TAILING). */
  maxTailing?: number;
  /** Concurrent long-poll tail calls per machine (MAX_TAIL_WAITING). */
  maxTailWaiting?: number;
  /** Clock function for the hub-side resolve cache (tests). */
  now?: () => number;
}

/** Whether s can name a session for any kind (the machine checks it
 * against the agent's): "" (none of them) or a session id. */
const choosable = (s: unknown): s is string => typeof s === 'string' && (s === '' || validSessionIdFor('opencode', s));

/** Whether kind is an agent whose transcripts are read. */
const transcriptKind = (kind: string): boolean => !!byId(kind)?.transcript;

/** Whether s can be the directory of a resolve: an absolute POSIX path of
 * at most MAX_CWD bytes without NUL. The machine only compares it with the
 * directory a transcript records. */
export const validCwd = (s: string): boolean => s.startsWith('/') && Buffer.byteLength(s) <= MAX_CWD && !s.includes('\0');

/** The parameters of a request's query; null when an escape in it is bad
 * or makes bytes that are not UTF-8 (which URLSearchParams would read as
 * U+FFFD: a directory compared with a transcript's must be the bytes the
 * page sent). */
export function queryOf(url: string): URLSearchParams | null {
  const u = new URL(url);
  try {
    decodeURIComponent(u.search);
  } catch {
    return null;
  }
  return u.searchParams;
}

/** Parses one `s=<kind>~<session>~<from>[~b]` ref for GET /tail; null if invalid. */
export function parseTailRef(raw: string): TranscriptRef | null {
  const parts = raw.split('~');
  if (parts.length !== 3 && parts.length !== 4) return null;
  const [kind, session, fromStr, dir] = parts as [string, string, string, string | undefined];
  if (!transcriptKind(kind) || !validSessionIdFor(kind, session)) return null;
  if (!/^\d+$/.test(fromStr)) return null;
  const from = Number(fromStr);
  if (!Number.isSafeInteger(from) || from < 0) return null;
  if (dir !== undefined && dir !== 'b') return null;
  return dir === 'b' ? { kind, session, from, back: true } : { kind, session, from };
}

export const agentsFeature = (o: AgentsOptions = {}) =>
  defineFeature({
    id: 'agents',
    operation: 'attention',
    errorCodes: ERROR_CODES,
    setup(ctx) {
      const limit = o.maxResolving ?? MAX_RESOLVING;
      const tailLimit = o.maxTailing ?? MAX_TAILING;
      const tailWaitLimit = o.maxTailWaiting ?? MAX_TAIL_WAITING;
      /** The resolves under way, by machine. */
      const resolving = new Map<string, number>();
      /** Concurrent tail calls and long-poll waiters, by machine. */
      const tailing = new Map<string, number>();
      const tailWaiting = new Map<string, number>();
      const resolveCache = new CoalesceCache<unknown>({
        ttlMs: RESOLVE_CACHE_TTL_MS,
        maxEntries: RESOLVE_CACHE_MAX,
        now: o.now,
      });
      ctx.onForget((m) => resolveCache.invalidatePrefix(`${m}\0`, { abort: true }));

      ctx.machineApi.get('/resolve', async (c) => {
        const q = queryOf(c.req.url);
        const [kind, session, cwd] = ['kind', 'session', 'cwd'].map((name) => q?.get(name) ?? '') as [string, string, string];
        if (!q || !transcriptKind(kind) || !validSessionIdFor(kind, session) || !validCwd(cwd))
          throw new Fail('bad_request', 400, 'kind: an agent with transcripts; session: its session id; cwd: an absolute directory');
        const m = c.var.machine;
        const key = `${m.id}\0${kind}\0${session}\0${cwd}`;
        const r = await resolveCache.get(key, { signal: c.req.raw.signal }, async (signal) => {
          const n = resolving.get(m.id) ?? 0;
          if (n >= limit) throw new Fail('busy', 429, "too many resolves of the machine's sessions at once");
          resolving.set(m.id, n + 1);
          try {
            // Only the answer's own members reach the page (resolveReply).
            return await ctx.call(m, agentsProtocol, 'resolve', { kind, session, cwd }, { signal });
          } finally {
            const left = (resolving.get(m.id) ?? 1) - 1;
            if (left > 0) resolving.set(m.id, left);
            else resolving.delete(m.id);
          }
        });
        // Do not cache transient misses (not_found / other_cwd) for 5 s so newly
        // created transcripts are found promptly (machine Resolver caches misses
        // for 1 s); keep coalescing concurrent callers and caching ok / compressed.
        const rep = r as { ok?: boolean; code?: string } | null;
        if (!rep || (rep.ok !== true && rep.code !== 'compressed')) {
          resolveCache.invalidate(key);
        }
        c.header('Cache-Control', 'no-store');
        return c.json(r as object);
      });

      /** Runs fn as one of the machine's resolves (MAX_RESOLVING). */
      const asResolve = async <T>(m: string, fn: () => Promise<T>): Promise<T> => {
        const n = resolving.get(m) ?? 0;
        if (n >= limit) throw new Fail('busy', 429, "too many resolves of the machine's sessions at once");
        resolving.set(m, n + 1);
        try {
          return await fn();
        } finally {
          const left = (resolving.get(m) ?? 1) - 1;
          if (left > 0) resolving.set(m, left);
          else resolving.delete(m);
        }
      };

      ctx.machineApi.get('/candidates', async (c) => {
        const terminal = queryOf(c.req.url)?.get('terminal') ?? '';
        if (!terminalAddress.safeParse(terminal).success) throw new Fail('bad_request', 400, "terminal: a terminal's address");
        const m = c.var.machine;
        const r = await asResolve(m.id, () => ctx.call(m, agentsProtocol, 'candidates', { terminal }, { signal: c.req.raw.signal }));
        c.header('Cache-Control', 'no-store');
        return c.json(r);
      });

      ctx.machineApi.post('/choose', ctx.mutating('choose'), async (c) => {
        let body: unknown;
        try {
          body = await c.req.json();
        } catch {
          body = null;
        }
        const b = (body && typeof body === 'object' ? body : {}) as { terminal?: unknown; session?: unknown };
        if (!terminalAddress.safeParse(b.terminal).success || !choosable(b.session))
          throw new Fail('bad_request', 400, "terminal: a terminal's address; session: a session id, or empty for none");
        const m = c.var.machine;
        const r = await ctx.call(
          m,
          agentsProtocol,
          'choose',
          { terminal: b.terminal as string, session: b.session },
          { signal: c.req.raw.signal },
        );
        c.header('Cache-Control', 'no-store');
        return c.json(r);
      });

      ctx.machineApi.get('/tail', async (c) => {
        const q = queryOf(c.req.url);
        if (!q) throw new Fail('bad_request', 400, 'the query: a bad escape, or one that is not UTF-8');
        const rawRefs = q.getAll('s');
        if (rawRefs.length === 0 || rawRefs.length > TranscriptLimits.maxTailRefs) {
          throw new Fail('bad_request', 400, 's: 1..8 transcript refs as <kind>~<session>~<from>[~b]');
        }
        const refs: TranscriptRef[] = [];
        for (const r of rawRefs) {
          const parsed = parseTailRef(r);
          if (!parsed) throw new Fail('bad_request', 400, 's: invalid transcript ref');
          refs.push(parsed);
        }
        let waitMs = 0;
        const w = q.get('wait');
        if (w !== null) {
          if (!/^\d+$/.test(w)) throw new Fail('bad_request', 400, 'wait: non-negative integer ms');
          waitMs = Math.min(Number(w), TranscriptLimits.maxTailWaitMs);
        }

        const m = c.var.machine;
        const active = tailing.get(m.id) ?? 0;
        if (active >= tailLimit) throw new Fail('busy', 429, 'too many transcript reads at once');
        const waiting = tailWaiting.get(m.id) ?? 0;
        const willWait = waitMs > 0 && !refs.some((x) => x.back);
        if (willWait && waiting >= tailWaitLimit) throw new Fail('busy', 429, 'too many waiting transcript polls at once');

        tailing.set(m.id, active + 1);
        if (willWait) tailWaiting.set(m.id, waiting + 1);
        try {
          const res = await ctx.call(m, agentsProtocol, 'tail', { refs, ...(willWait ? { waitMs } : {}) }, { signal: c.req.raw.signal });
          c.header('Cache-Control', 'no-store');
          return c.json(res as object);
        } finally {
          const left = (tailing.get(m.id) ?? 1) - 1;
          if (left > 0) tailing.set(m.id, left);
          else tailing.delete(m.id);
          if (willWait) {
            const wLeft = (tailWaiting.get(m.id) ?? 1) - 1;
            if (wLeft > 0) tailWaiting.set(m.id, wLeft);
            else tailWaiting.delete(m.id);
          }
        }
      });
    },
  });

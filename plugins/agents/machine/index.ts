// The agents feature's machine side (docs/features/25-agent-detection.md,
// 35-agent-native-view.md): which coding agents run in the instance's
// terminals and what they do (op detect, machine/detect.ts), and questions
// about the agents' sessions on this machine. A request names a session by
// its agent's kind and id, never by a path: the id is checked before it
// reaches one, and the transcript is found inside the kind's own session
// root (#machine/agents/sessions.ts).
//
// Replies carry codes, never an error's text: that would name a path of
// the machine.
import { byId, validSessionIdFor } from '../../../backend/shared/agents/kinds.ts';
import {
  ChoiceCode,
  Op,
  RESOLVE_OTHER_CWD,
  TranscriptCode,
  TranscriptLimits,
  type ResolveReply,
  type TailReply,
  type TranscriptRef,
} from '../../../backend/shared/proto/agentproto/index.ts';
import { sessionCandidates, offeredSessions } from './candidates.ts';
import { Resolver, SessionError, clean } from '../../../backend/machine/agents/sessions.ts';
import { tailTranscripts } from './transcript.ts';
import { defineMachine } from '../../../backend/machine/feature.ts';
import { SessionChoices } from './choices.ts';
import { serveDetect, type DetectOptions } from './detect.ts';
import { agentsProtocol, type CandidatesReply } from '../protocol.ts';

/** Bounds the directory a resolve compares, in bytes. */
export const MAX_CWD = 4096;

/** Concurrent transcript tail reads per machine so disk/SQLite reads stay bounded. */
export const MAX_TAIL_READS = 2;

export interface AgentsMachineOptions {
  detect?: DetectOptions;
}

/** A UTF-16 surrogate without its pair: no UTF-8 can hold it. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Whether s can be the directory of a resolve: an absolute POSIX path of
 * at most MAX_CWD bytes of UTF-8 without NUL. */
const validCwd = (s: string): boolean =>
  s.startsWith('/') && Buffer.byteLength(s) <= MAX_CWD && !s.includes('\0') && !LONE_SURROGATE.test(s);

/** Simple abort-aware counting semaphore to bound concurrent reads on a machine. */
class Semaphore {
  private readonly max: number;
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(max: number) {
    this.max = max;
  }

  async run<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    if (signal?.aborted) throw signal.reason ?? new DOMException('aborted', 'AbortError');
    if (this.active >= this.max) {
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = () => {
          const idx = this.waiters.indexOf(wake);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(signal!.reason ?? new DOMException('aborted', 'AbortError'));
        };
        this.waiters.push(wake);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      const next = this.waiters.shift();
      if (next) next();
    }
  }
}

/** Whether the session's transcript exists and records the directory. */
export async function resolveSession(r: Resolver, req: { kind: string; session: string; cwd: string }): Promise<ResolveReply> {
  if (!byId(req.kind)?.transcript || !validSessionIdFor(req.kind, req.session) || !validCwd(req.cwd))
    return { ok: false, code: TranscriptCode.BadRequest };
  let cwd: string;
  try {
    cwd = (await r.verifySession(req.kind, req.session)).cwd;
  } catch (e) {
    if (e instanceof SessionError && e.code === 'compressed') return { ok: false, code: TranscriptCode.Compressed };
    return { ok: false, code: TranscriptCode.NotFound };
  }
  if (cwd === '') return { ok: false, code: TranscriptCode.NotFound };
  if (clean(cwd) !== clean(req.cwd)) return { ok: false, code: RESOLVE_OTHER_CWD };
  return { ok: true };
}

/** Reads bounded transcript pages for the requested refs. */
export async function tailSessions(
  r: Resolver,
  req: { refs: readonly TranscriptRef[]; waitMs?: number },
  signal?: AbortSignal,
): Promise<TailReply> {
  const refs = req.refs.slice(0, TranscriptLimits.maxTailRefs);
  const tails = await tailTranscripts(r, refs, req.waitMs ?? 0, { signal });
  return { tails };
}

/** The sessions the user may choose from for the agent followed in a
 * terminal (./candidates.ts). */
export async function candidatesOf(
  r: Resolver,
  choices: SessionChoices,
  req: { terminal: string },
  signal?: AbortSignal,
): Promise<CandidatesReply> {
  const f = choices.following(req.terminal);
  if (!f) return { kind: '', candidates: [], code: ChoiceCode.Unknown };
  const start = await r.startOf(f.proc.pid);
  if (start === null) return { kind: f.kind, candidates: [], code: ChoiceCode.Gone };
  const candidates = await sessionCandidates(r, f.kind, f.proc, signal ?? new AbortController().signal, f.recommended);
  if (signal?.aborted || (await r.startOf(f.proc.pid)) !== start || choices.following(req.terminal) !== f)
    return { kind: f.kind, candidates: [], code: ChoiceCode.Gone };
  const generation = f.listing?.start === start ? f.listing.generation : crypto.randomUUID();
  f.listing = { generation, start, ids: new Set(candidates.map((c) => c.id)) };
  return { kind: f.kind, candidates, generation };
}

export async function recoveryCandidates(r: Resolver, req: { kind: string; cwd: string }, signal: AbortSignal): Promise<CandidatesReply> {
  if (!byId(req.kind)?.transcript || !validCwd(req.cwd)) return { kind: req.kind, candidates: [], code: TranscriptCode.BadRequest };
  const candidates = await sessionCandidates(r, req.kind, { pid: 0, argv: [], cwd: req.cwd }, signal);
  return { kind: req.kind, candidates };
}

/** Records the user's choice of the session of the agent followed in a
 * terminal: a session of its kind whose transcript exists, or "" for none
 * of the offered ones. */
export async function chooseSession(
  r: Resolver,
  choices: SessionChoices,
  req: { terminal: string; generation: string; session: string },
): Promise<{ ok: boolean; code?: string }> {
  const f = choices.following(req.terminal);
  if (!f) return { ok: false, code: ChoiceCode.Unknown };
  const listing = f.listing;
  if (!listing || listing.generation !== req.generation) return { ok: false, code: ChoiceCode.Gone };
  if (req.session !== '') {
    if (!validSessionIdFor(f.kind, req.session)) return { ok: false, code: TranscriptCode.BadRequest };
    if (!listing.ids.has(req.session)) return { ok: false, code: TranscriptCode.NotFound };
    const confirmed = await resolveSession(r, { kind: f.kind, cwd: f.proc.cwd, session: req.session });
    if (!confirmed.ok) return confirmed;
  }
  const start = await r.startOf(f.proc.pid);
  if (start !== listing.start || choices.following(req.terminal) !== f || f.listing?.generation !== req.generation)
    return { ok: false, code: ChoiceCode.Gone };
  choices.choose(req.terminal, { kind: f.kind, pid: f.proc.pid, start, session: req.session, at: r.now() });
  return { ok: true };
}

export function agentsMachine(o: AgentsMachineOptions = {}) {
  return defineMachine(agentsProtocol, (env) => {
    // One Resolver for every resolve and tail of the agent: it keeps where it
    // found transcripts, its misses, and its shared ReadOnlySQLiteWorker.
    const resolver = new Resolver({ home: env.home });
    const tailSem = new Semaphore(MAX_TAIL_READS);
    // Listings of candidates have reads of their own: a tail's long poll
    // does not hold them up.
    const candidateSem = new Semaphore(MAX_TAIL_READS);
    // The users' choices, shared by the actions and every detect stream.
    const choices = new SessionChoices();
    return {
      actions: {
        resolve: (p) => resolveSession(resolver, p),
        tail: (p, ctx) => tailSem.run(ctx.signal, () => tailSessions(resolver, p, ctx.signal)),
        candidates: (p, ctx) => candidateSem.run(ctx.signal, () => candidatesOf(resolver, choices, p, ctx.signal)),
        recover: (p, ctx) => candidateSem.run(ctx.signal, () => recoveryCandidates(resolver, p, ctx.signal)),
        choose: (p) => chooseSession(resolver, choices, p),
      },
      ops: {
        [Op.Detect]: serveDetect({
          ...o.detect,
          choices: o.detect?.choices ?? choices,
          roots: (kind, p, signal) =>
            candidateSem.run(signal, async () => {
              // Pi exposes only an explicit launch ID to a running picker, but a
              // new project transcript can still invalidate a previous choice.
              const scope = kind === 'pi' ? { ...p, pid: 0 } : p;
              return (await offeredSessions(resolver, kind, scope, signal)).map((c) => c.id);
            }),
          recommend: (matcher, kind, p, signal) => candidateSem.run(signal, () => matcher.recommend(resolver, kind, p, signal)),
        }),
      },
      close: () => resolver.close(),
    };
  });
}

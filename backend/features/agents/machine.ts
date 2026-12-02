// The agents feature's machine side (docs/features/25-agent-detection.md,
// 35-agent-native-view.md): which coding agents run in the instance's
// terminals and what they do (op detect, machine/detect.ts), and questions
// about the agents' sessions on this machine. A request names a session by
// its agent's kind and id, never by a path: the id is checked before it
// reaches one, and the transcript is found inside the kind's own session
// root (#machine/agents/sessions.ts). The actions only read:
//
//   - resolve {kind, session, cwd} → {ok, code?}: whether the session's
//     transcript exists and ran in cwd, which is only compared with the
//     directory the transcript records, never opened. A transcript that
//     records none yet is answered as not found: it holds no conversation
//     to resume.
//   - tail {refs, waitMs?} → {tails}: bounded forward/backward paging of
//     transcripts for all 6 supported agents (Claude, Codex, agy, Kimi,
//     Grok JSONL + OpenCode read-only SQLite via ReadOnlySQLiteWorker).
//   - candidates {terminal} → {kind, candidates, code?}: the sessions the
//     user may choose from for the agent a detect stream follows in the
//     terminal (#machine/agents/candidates.ts), ranked, at most
//     CandidateLimits.max, each with its title or first prompt.
//   - choose {terminal, session} → {ok, code?}: the user's choice of that
//     agent's session ("" for none of them), kept in the node's memory for
//     the agent's process (machine/choices.ts) and taken by the detect
//     streams; the session must exist (its transcript is located).
//
// Replies carry codes, never an error's text: that would name a path of
// the machine.
import { byId, validSessionIdFor } from '#shared/agents/kinds.ts';
import {
  ChoiceCode,
  Op,
  RESOLVE_OTHER_CWD,
  TranscriptCode,
  TranscriptLimits,
  type ResolveReply,
  type SessionCandidate,
  type TailReply,
  type TranscriptRef,
} from '#shared/proto/agentproto/index.ts';
import { sessionCandidates } from '#machine/agents/candidates.ts';
import { Resolver, SessionError, clean } from '#machine/agents/sessions.ts';
import { tailTranscripts } from '#machine/agents/transcript.ts';
import { defineMachine } from '#machine/feature.ts';
import { SessionChoices } from './machine/choices.ts';
import { serveDetect, type DetectOptions } from './machine/detect.ts';
import { agentsProtocol } from './protocol.ts';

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
    cwd = (await r.describe(req.kind, req.session)).cwd;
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
 * terminal (#machine/agents/candidates.ts). */
export async function candidatesOf(
  r: Resolver,
  choices: SessionChoices,
  req: { terminal: string },
  signal?: AbortSignal,
): Promise<{ kind: string; candidates: SessionCandidate[]; code?: string }> {
  const f = choices.following(req.terminal);
  if (!f) return { kind: '', candidates: [], code: ChoiceCode.Unknown };
  if ((await r.startOf(f.proc.pid)) === null) return { kind: f.kind, candidates: [], code: ChoiceCode.Gone };
  const candidates = await sessionCandidates(r, f.kind, f.proc, signal ?? new AbortController().signal);
  return { kind: f.kind, candidates };
}

/** Records the user's choice of the session of the agent followed in a
 * terminal: a session of its kind whose transcript exists, or "" for none
 * of the offered ones. */
export async function chooseSession(
  r: Resolver,
  choices: SessionChoices,
  req: { terminal: string; session: string },
): Promise<{ ok: boolean; code?: string }> {
  const f = choices.following(req.terminal);
  if (!f) return { ok: false, code: ChoiceCode.Unknown };
  if (req.session !== '') {
    if (!validSessionIdFor(f.kind, req.session)) return { ok: false, code: TranscriptCode.BadRequest };
    try {
      await r.locate(f.kind, req.session);
    } catch (e) {
      return {
        ok: false,
        code: e instanceof SessionError && e.code === 'compressed' ? TranscriptCode.Compressed : TranscriptCode.NotFound,
      };
    }
  }
  const start = await r.startOf(f.proc.pid);
  if (start === null) return { ok: false, code: ChoiceCode.Gone };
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
        choose: (p) => chooseSession(resolver, choices, p),
      },
      ops: { [Op.Detect]: serveDetect({ ...o.detect, choices: o.detect?.choices ?? choices }) },
      close: () => resolver.close(),
    };
  });
}

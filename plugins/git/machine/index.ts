// The Git feature's machine side (docs/features/31-git.md): the actions of
// protocol.ts, each run in a repository's top level (repo finds it from any
// directory) by running git with an argument vector of its own
// (machine/run.ts): no shell, no option or flag from the request, paths as
// literal pathspecs after "--", revisions and names checked before use
// (machine/check.ts). git never asks for credentials or an editor; a fetch,
// pull or push that would need a password fails with auth_required. Reads
// take 15 s at most, changes 120 s, after which git's process group is
// killed, as it is when the hub gives up on the action; at most MAX_RUNS
// run at once on the machine, another waits briefly and fails with busy.
// repos searches below a directory without running git; summaries counts
// the changes of several repositories within summariesMs (machine/repos.ts);
// raw sends a file's bytes of the index or a revision as git prints them,
// within rawMs.
import type { Socket } from 'node:net';
import { Fail } from '../../../backend/shared/lib/fail.ts';
import { MAX_HEADER_LINE } from '../../../backend/shared/proto/agentproto/index.ts';
import { BoundedEventQueue, MAX_WATCH_BACKLOG } from '../../../backend/shared/lib/bounded-event-queue.ts';
import { writeLine } from '../../../backend/shared/lib/streamio.ts';
import { untilClosed } from '../../../backend/machine/dispatch.ts';
import { defineMachine, type ActionContext, type ActionStream, type Handlers } from '../../../backend/machine/feature.ts';
import { DirWatches, type DirWatchesOptions } from '../../../backend/machine/dirwatch.ts';
import {
  READS,
  MAX_REMOTE_EVENT_LINE,
  WRITE_MS,
  WRITES,
  gitProtocol,
  gitWatchCommand,
  rawFollows,
  remoteCommand,
  type Params,
  type Read,
  type RemoteDoneEvent,
  type RemotePromptEvent,
  type RemoteRunParams,
  type Write,
} from '../protocol.ts';
import { isRemoteAction, requiresRemoteName } from '../shared/contract.ts';
import { GitAskpass, type GitAskpassDecision } from './askpass.ts';
import { badParams } from './check.ts';
import {
  branches,
  diffStat,
  log,
  rawObject,
  readBlob,
  repoInfo,
  sendBlob,
  show,
  stashes,
  status,
  tags,
  watch,
  type GitState,
} from './read.ts';
import { openRepo, type GitContext, type Repo } from './repo.ts';
import { reposBelow, summaries } from './repos.ts';
import { GIT_TIMING, MAX_RUNS, Slots, TimeoutGate, execGit, findGit, type GitTiming } from './run.ts';
import { GitWatchSession, MAX_GIT_WATCHED_DIRS, type RecursiveWatcherFactory } from './watchStream.ts';
import { change, writeIndex, type WriteIndexHooks } from './write.ts';

const MAX_QUEUED_PROMPTS = 32;

export interface GitAskpassTestOptions {
  command?: readonly string[];
  peerCred?: (s: Socket) => { pid: number; uid: number };
  expectedUid?: number;
  totalTimeoutMs?: number;
}

export interface GitMachineOptions {
  timing?: Partial<GitTiming>;
  /** The git executable; null when there is none (PATH's git). */
  git?: () => string | null;
  /** The environment git's runs start from (the agent's, ctx.environ). */
  environ?: () => Record<string, string>;
  /** The runs of git at once. */
  maxRuns?: number;
  /** Directory watch overrides (tests). */
  watch?: DirWatchesOptions;
  recursiveWatch?: RecursiveWatcherFactory;
  /** Hooks around writeIndex's index-lock commit and worktree sync (tests). */
  writeIndexHooks?: WriteIndexHooks;
  /** Overrides for the interactive SSH askpass bridge (tests). */
  askpass?: GitAskpassTestOptions;
}

// Keep the machine error code and the redacted conflict detail even when
// Git prints a line per file. Account for JSON escaping as well as UTF-8.
export function remoteFailure(f: Fail, code = f.code): RemoteDoneEvent {
  const event: RemoteDoneEvent = { t: 'done', ok: false, code, ...(f.detail ? { detail: f.detail } : {}) };
  const full = { ...event, message: f.message };
  if (f.message.length >= MAX_REMOTE_EVENT_LINE || Buffer.byteLength(JSON.stringify(full)) >= MAX_REMOTE_EVENT_LINE) {
    return { ...event, message: f.message.slice(0, 4000) + '…' };
  }
  return full;
}

export function gitMachine(o: GitMachineOptions = {}) {
  return defineMachine(gitProtocol, () => {
    const timing: GitTiming = { ...GIT_TIMING, ...o.timing };
    const slots = new Slots(o.maxRuns ?? MAX_RUNS);
    const state: GitState = { noIgnoredMode: false };
    const runner = { timing, slots, git: o.git ?? (() => findGit()) };
    const dirWatches = new DirWatches({ maxDirs: MAX_GIT_WATCHED_DIRS, ...o.watch });
    /** An action's git, its runs ended with signal (the action's). */
    const contextOf = (ctx: ActionContext, signal = ctx.signal): GitContext => {
      const environ = o.environ ?? ctx.environ;
      return {
        run: (dir, read, rn) => execGit(runner, environ(), dir, read, rn, signal),
        expand: (p) => ctx.expand(p),
      };
    };
    const reads: Record<Exclude<Read, 'repo' | 'repos'>, (r: Repo, p: Params) => unknown> = {
      status: (r) => status(r, state),
      log: (r, p) => log(r, p),
      show: (r, p) => show(r, p),
      blob: (r, p) => readBlob(r, p),
      branches: (r) => branches(r),
      tags: (r) => tags(r),
      stashes: (r) => stashes(r),
      diffStat: (r, p) => diffStat(r, p),
      watch: (r) => watch(r.root),
    };
    const actions: Record<string, (p: Params, ctx: ActionContext, s: ActionStream) => unknown> = {
      // The reply, then the file's bytes as git prints them, held back
      // while the hub has not taken what it was sent; its runs end with the
      // action and when the hub closes the stream (its client went away).
      raw: async (p, ctx, s) => {
        s.stream.on('error', () => {});
        const ac = untilClosed(s, ctx.signal);
        try {
          const r = await openRepo(contextOf(ctx, ac.signal), p.repo, true);
          const res = await rawObject(r, p);
          await s.reply(res);
          if (rawFollows(res, p.hash)) await sendBlob(r, res.oid!, res.size, s.stream, timing.rawMs);
        } finally {
          ac.abort();
        }
      },
      repo: (p, ctx) => repoInfo(contextOf(ctx), p.path),
      repos: (p, ctx) => reposBelow(contextOf(ctx), p),
      // Ends with the action or after summariesMs, whichever comes first.
      summaries: async (p, ctx) => {
        const ac = new AbortController();
        const stop = () => ac.abort();
        if (ctx.signal.aborted) stop();
        ctx.signal.addEventListener('abort', stop, { once: true });
        const timer = setTimeout(stop, timing.summariesMs);
        try {
          return await summaries(contextOf(ctx, ac.signal), p.repos, ac.signal);
        } finally {
          clearTimeout(timer);
          ctx.signal.removeEventListener('abort', stop);
        }
      },
      watchStream: async (_p, ctx, s) => {
        await s.reply({});
        const stop = () => {
          queue.close();
          s.stream.destroy();
        };
        const queue = new BoundedEventQueue<unknown>({
          maxSize: MAX_WATCH_BACKLOG,
          send: (ev) => writeLine(s.stream, ev),
          onOverflow: stop,
          onError: stop,
        });
        const session = new GitWatchSession({
          dirs: dirWatches,
          expand: (x) => ctx.expand(x),
          recursiveWatch: o.recursiveWatch,
          send: (ev) => void queue.enqueue(ev),
        });
        ctx.signal.addEventListener('abort', stop, { once: true });
        try {
          for (;;) {
            const raw = JSON.parse(await s.reader.line(MAX_HEADER_LINE)) as unknown;
            const cmd = gitWatchCommand.safeParse(raw);
            if (!cmd.success) break;
            for (const x of cmd.data.remove ?? []) session.remove(x);
            for (const x of cmd.data.add ?? []) void session.add(x);
          }
        } catch {
          // Stream ended.
        } finally {
          ctx.signal.removeEventListener('abort', stop);
          queue.close();
          session.close();
        }
      },
      remoteRun: async (rawParams, ctx, s) => {
        const p = rawParams as RemoteRunParams;
        const action = p.action;
        if (!isRemoteAction(action)) throw badParams(`unsupported remote action ${JSON.stringify(action)}`);
        if (requiresRemoteName(action) && !p.remote) {
          throw badParams(`${action} remoteRun requires a remote`);
        }
        s.stream.on('error', () => {});
        const ac = new AbortController();
        let totalTimedOut = false;
        let finished = false;

        const totalTimeoutMs = o.askpass?.totalTimeoutMs ?? WRITE_MS;
        const pauseGate = new TimeoutGate();

        type PendingPrompt = {
          id: string;
          resolve: (decision: GitAskpassDecision) => void;
        };
        type QueuedPrompt = {
          prompt: { id: string; kind: RemotePromptEvent['kind']; text: string; hostKey?: { host: string; fingerprint: string } };
          resolve: (decision: GitAskpassDecision) => void;
        };
        const pending: { current: PendingPrompt | null } = { current: null };
        const promptQueue: QueuedPrompt[] = [];

        const presentNextPrompt = () => {
          if (pending.current || ac.signal.aborted || finished) return;
          const next = promptQueue.shift();
          if (!next) return;
          const { prompt, resolve } = next;
          // The hub owns prompt expiry. The machine still bounds the whole run,
          // including a stalled owner, and releases every caller on disconnect.
          pending.current = { id: prompt.id, resolve };
          const ev: RemotePromptEvent = {
            t: 'prompt',
            id: prompt.id,
            kind: prompt.kind,
            text: prompt.text,
            ...(prompt.hostKey ? { host: prompt.hostKey.host, fingerprint: prompt.hostKey.fingerprint } : {}),
          };
          void writeLine(s.stream, ev).catch(() => {
            if (pending.current?.id === prompt.id) {
              pending.current = null;
              pauseGate.resume();
              resolve({ kind: 'decline', id: prompt.id });
              presentNextPrompt();
            }
          });
        };

        const resolvePending = (decision: GitAskpassDecision) => {
          const cur = pending.current;
          if (!cur) return;
          pending.current = null;
          pauseGate.resume();
          cur.resolve(decision);
          presentNextPrompt();
        };

        const declinePending = () => {
          while (promptQueue.length > 0) {
            const item = promptQueue.shift()!;
            pauseGate.resume();
            item.resolve({ kind: 'decline', id: item.prompt.id });
          }
          if (pending.current) {
            const cur = pending.current;
            pending.current = null;
            pauseGate.resume();
            cur.resolve({ kind: 'decline', id: cur.id });
          }
        };

        const stop = () => {
          declinePending();
          ac.abort();
        };
        if (ctx.signal.aborted) stop();
        ctx.signal.addEventListener('abort', stop, { once: true });
        s.stream.once('close', stop);

        let askpass: GitAskpass | undefined;
        let totalTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          const r = await openRepo(contextOf(ctx, ac.signal), p.repo, false);
          askpass = await GitAskpass.open({
            runDir: ctx.run,
            command: o.askpass?.command,
            peerCred: o.askpass?.peerCred,
            expectedUid: o.askpass?.expectedUid,
            ask: (prompt) => {
              if (ac.signal.aborted || finished) return Promise.resolve({ kind: 'decline', id: prompt.id });
              if (promptQueue.length >= MAX_QUEUED_PROMPTS) {
                return Promise.resolve({ kind: 'decline', id: prompt.id });
              }
              return new Promise<GitAskpassDecision>((resolve) => {
                pauseGate.pause();
                promptQueue.push({ prompt, resolve });
                presentNextPrompt();
              });
            },
          });

          totalTimer = setTimeout(() => {
            totalTimedOut = true;
            declinePending();
            ac.abort();
          }, totalTimeoutMs);

          await s.reply({ started: true });
          const readLoop = (async () => {
            try {
              for (;;) {
                const raw = JSON.parse(await s.reader.line(MAX_HEADER_LINE)) as unknown;
                const parsed = remoteCommand.safeParse(raw);
                if (!parsed.success) break;
                const cmd = parsed.data;
                if (!pending.current || pending.current.id !== cmd.id) continue;
                if (cmd.t === 'answer') resolvePending({ kind: 'answer', id: cmd.id, value: cmd.value });
                else if (cmd.t === 'acceptHostKey') resolvePending({ kind: 'acceptHostKey', id: cmd.id, fingerprint: cmd.fingerprint });
                else resolvePending({ kind: 'decline', id: cmd.id });
              }
            } catch {
              // Stream ended or closed by hub.
            } finally {
              declinePending();
              if (!finished) ac.abort();
            }
          })();
          void readLoop.catch(() => {});

          let doneEv: RemoteDoneEvent;
          try {
            const environ = (o.environ ?? ctx.environ)();
            const out = await change(r, action, p, timing.changeMs, {
              extraEnv: askpass.env(environ),
              pauseTimeout: pauseGate,
            });
            doneEv = { t: 'done', ok: true, ...(out.output ? { output: out.output } : {}) };
          } catch (e) {
            if (totalTimedOut) {
              doneEv = { t: 'done', ok: false, code: 'timeout', message: `git ${action} took too long` };
            } else if (ac.signal.aborted) {
              doneEv = { t: 'done', ok: false, code: 'cancelled', message: `git ${action}: cancelled` };
            } else {
              const f = e instanceof Fail ? e : new Fail('git_failed', 400, String((e as Error)?.message ?? e));
              const code = askpass.hostKeyRefused && f.code === 'git_failed' ? 'auth_required' : f.code;
              doneEv = remoteFailure(f, code);
            }
          }
          finished = true;
          await writeLine(s.stream, doneEv).catch(() => {});
        } finally {
          finished = true;
          if (totalTimer !== undefined) clearTimeout(totalTimer);
          declinePending();
          askpass?.close();
          ctx.signal.removeEventListener('abort', stop);
          s.stream.off('close', stop);
        }
      },
    };
    for (const action of READS)
      if (action !== 'repo' && action !== 'repos')
        actions[action] = async (p, ctx) => reads[action](await openRepo(contextOf(ctx), p.repo, true), p);
    for (const action of WRITES) {
      if (action === 'writeIndex') {
        actions[action] = async (p, ctx) =>
          writeIndex(await openRepo(contextOf(ctx), p.repo, false), p, timing.changeMs, o.writeIndexHooks);
      } else {
        actions[action] = async (p, ctx) => change(await openRepo(contextOf(ctx), p.repo, false), action as Write, p, timing.changeMs);
      }
    }
    actions.writeIndexChecked = actions.writeIndex!;
    return {
      actions: actions as unknown as Handlers<typeof gitProtocol>,
      close: () => dirWatches.close(),
    };
  });
}

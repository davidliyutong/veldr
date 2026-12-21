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
import { MAX_HEADER_LINE } from '../../../backend/shared/proto/agentproto/index.ts';
import { BoundedEventQueue, MAX_WATCH_BACKLOG } from '../../../backend/shared/lib/bounded-event-queue.ts';
import { writeLine } from '../../../backend/shared/lib/streamio.ts';
import { untilClosed } from '../../../backend/machine/dispatch.ts';
import { defineMachine, type ActionContext, type ActionStream, type Handlers } from '../../../backend/machine/feature.ts';
import { DirWatches, type DirWatchesOptions } from '../../../backend/machine/dirwatch.ts';
import { READS, WRITES, gitProtocol, gitWatchCommand, rawFollows, type Params, type Read, type Write } from '../protocol.ts';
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
import { GIT_TIMING, MAX_RUNS, Slots, execGit, findGit, type GitTiming } from './run.ts';
import { GitWatchSession, MAX_GIT_WATCHED_DIRS, type RecursiveWatcherFactory } from './watchStream.ts';
import { change, writeIndex, type WriteIndexHooks } from './write.ts';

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

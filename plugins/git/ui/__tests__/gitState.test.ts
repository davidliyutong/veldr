// @vitest-environment jsdom
//
// How the Git plugin follows repositories (plugins/git/state.ts,
// follow.ts) with the hub's routes stubbed and time faked: the watch's
// tokens move the status, the diffs' version and the history's refs
// version apart; the repository's info is read when its configuration
// moved; reads back off after timeouts; a change gets a read that starts
// after it; failures that say nothing about a directory are not
// remembered; turning the plugin off stops the explorer's and editors'
// watches.

import { gitManifest } from '../manifest';
import { gitIndexCopyUri } from '../indexCopy';
import { workingCopies } from '@host/documents';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));
vi.mock('../../../../renderer/src/editor/monaco', () => ({ createEditor: vi.fn(), createDiffEditor: vi.fn(), loadMonaco: vi.fn() }));

import { useSettings } from '@host/settings';
import { ApiError } from '@host/http';
import { t } from '@host/i18n';
import { emitAgentActivity } from '@host/machine';
import { unloadedPlugin, withPlugins, withService } from '@test/plugins';
import { fileDecorationsApi, useShownDirs } from '../../../files/ui/decorations';
import {
  type QuickDiffProvider,
  QuickDiffService,
  GitAiHooksService,
  serviceRegistry,
  pluginHost,
  FileDecorationsService,
} from '../../../../renderer/src/plugin-host/platform';
import { notifyFileActivity } from '../../../files/ui/gone';
import { gitPlugin } from '..';
import { lastShown, panelMemory } from '../memory';
import { useStore } from '../../../../renderer/src/state/store';
import { readyMachine } from '@test/hub';
import { errorText, GitError, limitGitRead, MAX_CONCURRENT_GIT_READS } from '../api';
import { leaseCount, repoOf } from '../follow';
import {
  ACTIVE_MS,
  ACTIVE_POLL_MS,
  ACTIVE_REFRESH_MS,
  applyOptimisticStatus,
  changed,
  forgetInput,
  forgetRepos,
  nudge,
  NUDGE_MS,
  POLL_MS,
  refresh,
  REFRESH_MS,
  repoKey,
  RETRY_MS,
  runGit,
  SLOW_FACTOR,
  useGit,
  useReposOf,
  watchRepo,
  getRepoBranch,
  watchRepoBranch,
  watchReposOf,
  getReposOf,
  gitWatchMessage,
  type RepoState,
} from '../state';
import { useTerms } from '../../../../renderer/src/state/terms';
import type { Status, StatusFile } from '../api';

withPlugins([gitPlugin]);
withService(FileDecorationsService, fileDecorationsApi);

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });

it('releases Git review actions and pending jumps with the activation that owns them', async () => {
  const hooks = serviceRegistry.peek(GitAiHooksService)!;
  const action = () => null;
  const release = hooks.register({ commitAction: action });
  hooks.register({ commitAction: action });
  const target = { machine: 'm', repo: '/r', path: 'a', mode: 'worktree' as const };
  hooks.requestDiffJump({ ...target, startLine: 2 });
  release();
  expect(hooks.useHooks.getState().commitAction).toBe(action);
  expect(hooks.consumeDiffJump(target)?.startLine).toBe(2);
  expect(hooks.consumeDiffJump(target)).toBeUndefined();
  hooks.requestDiffJump({ ...target, startLine: 7 });
  pluginHost.suspend('git');
  expect(serviceRegistry.peek(GitAiHooksService)).toBeUndefined();
  await pluginHost.resume('git');
  const next = serviceRegistry.peek(GitAiHooksService)!;
  next.register({ commitAction: action });
  hooks.requestDiffJump({ ...target, startLine: 9 });
  expect(hooks.useHooks.getState()).toEqual({});
  expect(next.useHooks.getState()).toEqual({ commitAction: action });
});

it('shows Git diagnostics with the localized failure and omits the hub message', () => {
  const failure = new GitError('git_failed', 'git push: fatal: bad', 'fatal: bad');
  expect(failure).toBeInstanceOf(ApiError);
  expect(failure.name).toBe('GitError');
  expect(errorText(failure)).toBe(`${t('git.error.git_failed')} — fatal: bad`);
  expect(errorText(new GitError('git_failed', failure.message))).toBe(t('git.error.git_failed'));
  const detail = 'CONFLICT (content): Merge conflict in a.txt';
  expect(errorText(new GitError('conflicts', 'out', detail))).toBe(`${t('git.error.conflicts')} — ${detail}`);
  expect(errorText(new GitError('no_such_code', ''))).toBe(t('failure.unexpected', { code: 'no_such_code' }));
});

it('checks staged and branch targets before loading Git', () => {
  const commands = unloadedPlugin(gitManifest).commands!;
  const change = { kind: 'gitChange' as const, m: 'a', repo: '/r', path: 'a.ts' };
  expect(commands['git.stage'].enabled?.([{ ...change, staged: false }])).toBe(true);
  expect(commands['git.stage'].enabled?.([{ ...change, staged: true }])).toBe(false);
  expect(commands['git.unstage'].enabled?.([{ ...change, staged: true }])).toBe(true);
  expect(commands['git.branch.create'].enabled?.([{ kind: 'commit', m: 'a', repo: '/r', hash: 'abc1234' }])).toBe(true);
  expect(commands['git.branch.create'].enabled?.([])).toBe(false);
});

describe('following a repository', () => {
  let root = '';
  let n = 0;
  let tokens = { token: 't1', refs: 'r1', config: 'c1' };
  let statusError: string | undefined;
  let repoError: string | undefined;
  let statusHold: Promise<void> | undefined;
  /** How long a status read takes (fake time), and its files. */
  let statusTakes = 0;
  let files: StatusFile[] = [];
  const calls: Array<{ action: string; q: URLSearchParams; body?: { repos?: string[] } }> = [];
  const count = (action: string, path = root) =>
    calls.filter((c) => c.action === action && (c.q.get('repo') ?? c.q.get('path'))?.startsWith(path)).length;
  const state = (): RepoState => useGit.getState().repos[repoKey('m', root)];
  const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

  beforeEach(() => {
    vi.useFakeTimers();
    root = `/repo${++n}`;
    tokens = { token: 't1', refs: 'r1', config: 'c1' };
    statusError = repoError = undefined;
    statusHold = undefined;
    statusTakes = 0;
    files = [];
    forgetInput();
    calls.length = 0;
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://x');
      const action = url.pathname.split('/').pop()!;
      calls.push({ action, q: url.searchParams, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      switch (action) {
        case 'watch':
          return json(tokens);
        case 'status':
          await statusHold;
          if (statusTakes) await new Promise((r) => setTimeout(r, statusTakes));
          if (statusError) return json({ error: statusError, message: statusError }, 504);
          return json({ branch: 'main', head: 'h1', ahead: 0, behind: 0, files });
        case 'repo': {
          if (repoError) return json({ error: repoError, message: repoError }, 502);
          const p = url.searchParams.get('path')!;
          if (p.startsWith('/plain')) return json({ error: 'not_a_repo', message: 'no' }, 404);
          const nested = p === root && p.endsWith('/with-nested') ? [`${root}/sub`] : undefined;
          if (root.endsWith('/with-nested') && p.startsWith(`${root}/sub`))
            return json({ root: `${root}/sub`, parents: [root], ahead: 0, behind: 0, remotes: [] });
          return json({ root: p.startsWith(root) ? root : p, ahead: 0, behind: 0, remotes: [], nested });
        }
      }
      return json({});
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('reads the status when the token moved, the log when the refs did, the info when the configuration did', async () => {
    const stop = watchRepo('m', root);
    await advance(0);
    expect([count('repo'), count('status')]).toEqual([1, 1]);
    // Quiet: nothing happened for a while (the first token is what the
    // first read saw).
    await advance(ACTIVE_MS);
    const s0 = state();
    const reads = count('status');
    await advance(POLL_MS);
    expect(count('status')).toBe(reads);
    // The index moved (staging in a terminal): the diffs, not the log,
    // within a poll.
    tokens = { ...tokens, token: 't2' };
    await advance(POLL_MS);
    expect([state().version - s0.version, state().refs - s0.refs, count('status') - reads, count('repo')]).toEqual([1, 0, 1, 1]);
    // A commit: the log too; active now, the token is asked more often.
    tokens = { ...tokens, token: 't3', refs: 'r2' };
    await advance(ACTIVE_POLL_MS);
    expect([state().version - s0.version, state().refs - s0.refs, count('repo')]).toEqual([2, 1, 1]);
    // A remote added: the info is read again.
    tokens = { ...tokens, token: 't4', config: 'c2' };
    await advance(ACTIVE_POLL_MS);
    expect([state().refs - s0.refs, count('repo')]).toEqual([1, 2]);
    stop();
  });

  // Changes of the working tree do not move the token: the status is read
  // every ACTIVE_REFRESH_MS while the repository is active, every
  // REFRESH_MS once it is quiet, never more than a fifth of the time.
  it('reads the status often while active, less once quiet', async () => {
    const stop = watchRepo('m', root);
    await advance(0);
    // Just shown: active.
    let at = count('status');
    await advance(10 * ACTIVE_REFRESH_MS);
    expect(count('status') - at).toBe(10);
    await advance(ACTIVE_MS);
    at = count('status');
    await advance(3 * REFRESH_MS);
    expect(count('status') - at).toBe(3);
    // A key pressed in the page: active again.
    await act(async () => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' })));
    at = count('status');
    await advance(5 * ACTIVE_REFRESH_MS);
    expect(count('status') - at).toBeGreaterThanOrEqual(4);
    // A status that changed keeps it active.
    await advance(ACTIVE_MS);
    files = [{ path: 'a.txt', x: '.', y: 'M', kind: 'changed' }];
    await advance(REFRESH_MS);
    at = count('status');
    await advance(5 * ACTIVE_REFRESH_MS);
    expect(count('status') - at).toBeGreaterThanOrEqual(4);
    stop();
  });

  it('keeps slow reads apart', async () => {
    const stop = watchRepo('m', root);
    await advance(0);
    statusTakes = 1000;
    await advance(ACTIVE_REFRESH_MS + 1000);
    const at = count('status');
    // A read of 1 s keeps the next one 5 s away, also when a terminal's
    // command ended.
    await act(async () => nudge('m', root));
    await advance(SLOW_FACTOR * 1000 - ACTIVE_REFRESH_MS);
    expect(count('status')).toBe(at);
    await advance(ACTIVE_REFRESH_MS + 1000);
    expect(count('status')).toBe(at + 1);
    stop();
  });

  // Looked at soon: a command or an agent's turn that ended in a terminal
  // in the repository, the page shown again or focused.
  it('reads the repository when a terminal’s command ended there and when the page comes back', async () => {
    const stop = watchRepo('m', root);
    await advance(ACTIVE_MS + POLL_MS);
    const term = (address: string, cwd: string, pid: number, name: string) => ({
      address,
      state: 'live',
      cwd,
      foreground: { pid, name, cwd },
    });
    const terminals = (...ts: ReturnType<typeof term>[]) =>
      act(async () => useTerms.setState({ machines: { m: { terminals: Object.fromEntries(ts.map((x) => [x.address, x])) } } }));
    await terminals(term('a', `${root}/src`, 1, 'zsh'), term('b', '/elsewhere', 5, 'zsh'));
    let at = [count('watch'), count('status')];
    // A command elsewhere: nothing.
    await terminals(term('a', `${root}/src`, 1, 'zsh'), term('b', '/elsewhere', 6, 'git'));
    await advance(NUDGE_MS);
    expect([count('watch'), count('status')]).toEqual(at);
    // git commit in the repository, then back at the prompt.
    await terminals(term('a', `${root}/src`, 2, 'git'), term('b', '/elsewhere', 6, 'git'));
    await terminals(term('a', `${root}/src`, 1, 'zsh'), term('b', '/elsewhere', 6, 'git'));
    await advance(NUDGE_MS);
    expect([count('watch') - at[0], count('status') - at[1]]).toEqual([1, 1]);
    // An agent's turn ended.
    await advance(ACTIVE_MS);
    at = [count('watch'), count('status')];
    await act(async () =>
      useTerms.setState((s) => ({
        machines: { m: { terminals: { ...s.machines.m.terminals, a: { ...s.machines.m.terminals.a, agent_status: 'done' } } } },
      })),
    );
    await advance(NUDGE_MS);
    expect(count('status') - at[1]).toBe(1);
    // The page focused again.
    await advance(ACTIVE_MS);
    at = [count('watch'), count('status')];
    await act(async () => void window.dispatchEvent(new Event('focus')));
    await advance(NUDGE_MS);
    expect(count('status') - at[1]).toBe(1);
    await act(async () => useTerms.setState({ machines: {} }));
    stop();
  });

  it('backs off after a read timed out', async () => {
    statusError = 'timeout';
    const stop = watchRepo('m', root);
    await advance(0);
    expect(count('status')).toBe(1);
    // Not again at REFRESH_MS: twice as long after the first timeout.
    await advance(REFRESH_MS + POLL_MS);
    expect(count('status')).toBe(1);
    await advance(REFRESH_MS);
    expect(count('status')).toBe(2);
    // Then four times as long (at 60 s).
    await advance(3 * REFRESH_MS);
    expect(count('status')).toBe(2);
    statusError = undefined;
    await advance(REFRESH_MS);
    expect(count('status')).toBe(3);
    expect(state().error).toBeUndefined();
    // A change still reads at once.
    await act(async () => void (await changed('m', root)));
    expect(count('status')).toBe(4);
    stop();
  });

  it('detaches just the missing repository’s index drafts, never on a timeout', async ({ onTestFinished }) => {
    onTestFinished(() => workingCopies.reset());
    function draft(repo: string) {
      const uri = gitIndexCopyUri('m', repo, 'file.txt');
      const { copy } = workingCopies.acquire({ uri, m: 'm', repo, path: 'file.txt', name: 'file.txt' }, 'view:' + repo);
      copy.updateContent({ dirty: true, hydrated: true });
      return copy;
    }
    const index = draft(root),
      nested = draft(root + '/sub');
    const uri = index.uri;
    statusError = 'timeout';
    await refresh('m', root);
    expect(workingCopies.get(uri)).toBe(index);
    statusError = 'not_a_repo';
    await refresh('m', root, { fresh: true });
    expect(workingCopies.get(uri)).toBeUndefined();
    expect(workingCopies.canSave(index)).toBe(false);
    expect(index.dirty && !index.disposed).toBe(true);
    expect(workingCopies.canSave(nested)).toBe(true);
  });

  it('gives a change a read that starts after it', async () => {
    let release!: () => void;
    statusHold = new Promise<void>((r) => (release = r));
    const a = refresh('m', root);
    const b = refresh('m', root);
    const c = refresh('m', root, { fresh: true });
    const d = refresh('m', root, { info: true });
    await advance(0);
    expect(b).toBe(a);
    expect(d).toBe(c);
    expect(count('status')).toBe(1);
    statusHold = undefined;
    release();
    await act(async () => void (await Promise.all([a, c])));
    expect([count('status'), count('repo')]).toEqual([2, 2]);
  });

  it('moves the log after a change only when the refs moved', async () => {
    const stop = watchRepo('m', root);
    await advance(POLL_MS);
    const s0 = state();
    tokens = { ...tokens, token: 't2' };
    await act(async () => void (await changed('m', root)));
    expect([state().version - s0.version, state().refs - s0.refs]).toEqual([1, 0]);
    tokens = { ...tokens, token: 't3', refs: 'r2' };
    await act(async () => void (await changed('m', root)));
    expect([state().version - s0.version, state().refs - s0.refs]).toEqual([2, 1]);
    // The polls do not count the change again.
    await advance(POLL_MS);
    expect([state().version - s0.version, state().refs - s0.refs]).toEqual([2, 1]);
    // Refresh reads everything again.
    const repos = count('repo');
    await act(async () => void (await changed('m', root, { all: true })));
    expect([state().refs - s0.refs, count('repo') - repos]).toEqual([2, 1]);
    stop();
  });

  // The panel's repository of a directory: a failure that says nothing
  // about it is shown and asked again, not remembered as "no repository".
  it('asks again for a directory whose repository could not be asked', async () => {
    repoError = 'offline';
    const host = document.createElement('div');
    const r = createRoot(host);
    const Probe = () => createElement('span', null, JSON.stringify(useReposOf('m', `${root}/sub`)));
    await act(async () => r.render(createElement(Probe)));
    await advance(0);
    expect(JSON.parse(host.textContent!)).toEqual({ roots: [], error: expect.any(String) });
    const dir = `${root}/sub`;
    const stop = watchReposOf('m', dir, () => {});
    await advance(RETRY_MS);
    expect(count('repo', dir)).toBe(2);
    await act(async () => r.unmount());
    repoError = undefined;
    await advance(RETRY_MS);
    expect(getReposOf('m', dir)).toEqual({ roots: [root] });
    stop();
    await expect(repoOf('m', dir)).resolves.toBe(root);
    expect(count('repo', dir)).toBe(3);
  });

  it('remembers no repository, not a failure, for a directory of the explorer', async () => {
    repoError = 'busy';
    await expect(repoOf('m', `${root}/a`)).rejects.toThrow();
    repoError = undefined;
    await expect(repoOf('m', `${root}/a`)).resolves.toBe(root);
    await expect(repoOf('m', '/plain/dir')).resolves.toBeUndefined();
    await expect(repoOf('m', '/plain/dir')).resolves.toBeUndefined();
    expect(count('repo', '/plain')).toBe(1);
  });

  it('releases editor leases on suspension and ignores the previous provider after resume', async () => {
    let provider: QuickDiffProvider | undefined;
    const quickDiff = () => provider;
    const service = serviceRegistry.provide(QuickDiffService, {
      registerProvider(p) {
        provider = p;
        return () => {
          if (provider === p) provider = undefined;
        };
      },
    });
    try {
      const first = quickDiff()!;
      const path = root + '/file';
      const stop = first.follow('m', path);
      await advance(0);
      expect(leaseCount()).toEqual({ held: 1, watching: 1 });
      let finish!: () => void;
      statusHold = new Promise<void>((r) => (finish = r));
      const pending = refresh('m', root);
      await advance(0);
      pluginHost.suspend('git');
      statusHold = undefined;
      expect(quickDiff()).toBeUndefined();
      expect(leaseCount()).toEqual({ held: 0, watching: 0 });
      await pluginHost.resume('git');
      const second = quickDiff()!;
      expect(second).not.toBe(first);
      const release = second.follow('m', path);
      await advance(0);
      const current = state();
      expect(current.status).toBeDefined();
      finish();
      await pending;
      await advance(0);
      expect(state()).toBe(current);
      stop();
      first.follow('m', path)();
      expect(await first.original('m', path)).toBeUndefined();
      expect(leaseCount()).toEqual({ held: 1, watching: 1 });
      service.dispose();
      expect(leaseCount()).toEqual({ held: 0, watching: 0 });
      release();
    } finally {
      service.dispose();
    }
  });

  it('stops the explorer’s watches while the plugin is off', async () => {
    const set = (on: boolean) =>
      act(async () => useSettings.setState((s) => ({ values: { ...s.values, 'plugins.git.enabled': { value: on, source: 'global' } } })));
    await act(async () => useShownDirs.setState({ m: 'm', dirs: [`${root}/src`] }));
    await advance(0);
    expect(leaseCount()).toEqual({ held: 1, watching: 1 });
    await set(false);
    expect(leaseCount()).toEqual({ held: 0, watching: 0 });
    const watches = count('watch');
    await advance(3 * POLL_MS);
    expect(count('watch')).toBe(watches);
    await set(true);
    await advance(POLL_MS);
    expect(leaseCount()).toEqual({ held: 1, watching: 1 });
    expect(count('watch')).toBeGreaterThan(watches);
    // A directory that could not be asked is asked again while shown.
    repoError = 'offline';
    await act(async () => useShownDirs.setState({ m: 'm', dirs: [`${root}/src`, `${root}/other`] }));
    await advance(0);
    expect(leaseCount()).toEqual({ held: 2, watching: 1 });
    repoError = undefined;
    await advance(RETRY_MS);
    expect(leaseCount()).toEqual({ held: 2, watching: 2 });
    await act(async () => useShownDirs.setState({ m: undefined, dirs: [] }));
    expect(leaseCount()).toEqual({ held: 0, watching: 0 });
  });

  it('includes nested repositories in useReposOf; the explorer counts the changes of one it shows collapsed', async () => {
    root = `${root}/with-nested`;
    const host = document.createElement('div');
    const r = createRoot(host);
    const Probe = () => createElement('span', null, JSON.stringify(useReposOf('m', root)));
    await act(async () => r.render(createElement(Probe)));
    await advance(0);
    expect(JSON.parse(host.textContent!)).toEqual({ roots: [root, `${root}/sub`] });
    await act(async () => r.unmount());

    await act(async () => useShownDirs.setState({ m: 'm', dirs: [root] }));
    await advance(100);
    expect(leaseCount()).toEqual({ held: 1, watching: 1 });
    expect(count('status', `${root}/sub`)).toBe(0);
    expect(calls.filter((c) => c.action === 'summaries').map((c) => c.body)).toEqual([{ repos: [`${root}/sub`] }]);
    // Shown expanded, it is watched.
    await act(async () => useShownDirs.setState({ m: 'm', dirs: [root, `${root}/sub`] }));
    await advance(100);
    expect(count('status', `${root}/sub`)).toBeGreaterThanOrEqual(1);
    await act(async () => useShownDirs.setState({ m: undefined, dirs: [] }));
    expect(leaseCount()).toEqual({ held: 0, watching: 0 });
  });

  it('discards an earlier in-flight status read that races with an optimistic stage', async () => {
    files = [{ path: 'a.txt', x: '.', y: 'M', kind: 'changed' }];
    await act(async () => void (await refresh('m', root)));
    expect(state().status!.files).toEqual([{ path: 'a.txt', x: '.', y: 'M', kind: 'changed' }]);

    // Start a slow background status read that still returns pre-stage files.
    let releaseStale!: () => void;
    statusHold = new Promise<void>((r) => (releaseStale = r));
    const staleRead = refresh('m', root);

    // Stage a.txt optimistically while the stale read is still in flight.
    files = [{ path: 'a.txt', x: 'M', y: '.', kind: 'changed' }];
    const stageDone = runGit('m', root, 'stage', { paths: ['a.txt'] });
    expect(state().status!.files).toEqual([{ path: 'a.txt', x: 'M', y: '.', kind: 'changed' }]);

    // Stale read finishes first -> must NOT revert a.txt back to unstaged.
    statusHold = undefined;
    releaseStale();
    await act(async () => void (await staleRead));
    expect(state().status!.files).toEqual([{ path: 'a.txt', x: 'M', y: '.', kind: 'changed' }]);

    await act(async () => void (await stageDone));
    expect(state().status!.files).toEqual([{ path: 'a.txt', x: 'M', y: '.', kind: 'changed' }]);
  });

  it('computes optimistic status transitions for stage, unstage and discard', () => {
    const base: Status = {
      branch: 'main',
      head: 'h1',
      ahead: 0,
      behind: 0,
      files: [
        { path: 'mod.ts', x: '.', y: 'M', kind: 'changed', mtime: 10, size: 5 },
        { path: 'both.ts', x: 'M', y: 'M', kind: 'changed', mtime: 10, size: 5 },
        { path: 'new.ts', x: '?', y: '?', kind: 'untracked' },
        { path: 'added.ts', x: 'A', y: '.', kind: 'changed' },
        { path: 'ren.ts', orig: 'old.ts', x: 'R', y: '.', kind: 'renamed' },
        { path: 'ign.log', x: '!', y: '!', kind: 'ignored' },
      ],
    };
    const staged = applyOptimisticStatus(base, 'stage', { paths: ['mod.ts', 'new.ts'] });
    expect(staged.files.find((f) => f.path === 'mod.ts')).toEqual({ path: 'mod.ts', x: 'M', y: '.', kind: 'changed' });
    expect(staged.files.find((f) => f.path === 'new.ts')).toEqual({ path: 'new.ts', x: 'A', y: '.', kind: 'changed' });
    expect(staged.files.find((f) => f.path === 'ign.log')).toEqual({ path: 'ign.log', x: '!', y: '!', kind: 'ignored' });

    const stagedTracked = applyOptimisticStatus(base, 'stage', { all: true, tracked: true });
    expect(stagedTracked.files.find((f) => f.path === 'mod.ts')).toEqual({ path: 'mod.ts', x: 'M', y: '.', kind: 'changed' });
    expect(stagedTracked.files.find((f) => f.path === 'new.ts')).toEqual({ path: 'new.ts', x: '?', y: '?', kind: 'untracked' });

    const unstaged = applyOptimisticStatus(base, 'unstage', { paths: ['added.ts', 'ren.ts', 'old.ts', 'both.ts'] });
    expect(unstaged.files.find((f) => f.path === 'added.ts')).toEqual({ path: 'added.ts', x: '?', y: '?', kind: 'untracked' });
    expect(unstaged.files.find((f) => f.path === 'ren.ts')).toEqual({ path: 'ren.ts', x: '?', y: '?', kind: 'untracked' });
    expect(unstaged.files.find((f) => f.path === 'old.ts')).toEqual({ path: 'old.ts', x: '.', y: 'D', kind: 'changed' });
    expect(unstaged.files.find((f) => f.path === 'both.ts')).toEqual({
      path: 'both.ts',
      x: '.',
      y: 'M',
      kind: 'changed',
      mtime: 10,
      size: 5,
    });

    const discarded = applyOptimisticStatus(base, 'discard', { paths: ['mod.ts', 'both.ts'], untracked: ['new.ts'] });
    expect(discarded.files.find((f) => f.path === 'mod.ts')).toBeUndefined();
    expect(discarded.files.find((f) => f.path === 'new.ts')).toBeUndefined();
    expect(discarded.files.find((f) => f.path === 'both.ts')).toEqual({ path: 'both.ts', x: 'M', y: '.', kind: 'changed' });
  });

  it('caps concurrent background git reads per machine and cancels queued waits on abort', async () => {
    let active = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    const run = (signal?: AbortSignal) =>
      limitGitRead(
        'm-cap',
        async () => {
          active++;
          peak = Math.max(peak, active);
          await new Promise<void>((r) => releases.push(r));
          active--;
        },
        signal,
      );
    const queuedAc = new AbortController();
    const tasks = Array.from({ length: 10 }, (_, i) => run(i === 8 ? queuedAc.signal : undefined));
    expect(peak).toBe(MAX_CONCURRENT_GIT_READS);
    expect(releases).toHaveLength(MAX_CONCURRENT_GIT_READS);
    // Aborting a queued task removes it before it ever starts.
    const abortedWait = expect(tasks[8]).rejects.toThrow();
    queuedAc.abort();
    await abortedWait;
    while (releases.length > 0) {
      releases.shift()!();
      await Promise.resolve();
      await Promise.resolve();
    }
    await Promise.all(tasks.filter((_, i) => i !== 8));
    expect(peak).toBe(MAX_CONCURRENT_GIT_READS);
    expect(active).toBe(0);
  });

  it('hands off semaphore slots synchronously without exceeding MAX_CONCURRENT_GIT_READS when new callers arrive during completions', async () => {
    let active = 0;
    let peak = 0;
    let finished = 0;
    const releases: Array<() => void> = [];
    const run = () =>
      limitGitRead('m-handoff', async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise<void>((r) => releases.push(r));
        active--;
        finished++;
      });
    const first = Array.from({ length: MAX_CONCURRENT_GIT_READS + 2 }, () => run());
    expect(active).toBe(MAX_CONCURRENT_GIT_READS);
    // Release all active tasks in the same turn and immediately enqueue MAX_CONCURRENT_GIT_READS newcomers before microtasks drain.
    for (let i = 0; i < MAX_CONCURRENT_GIT_READS; i++) releases.shift()!();
    const newcomers = Array.from({ length: MAX_CONCURRENT_GIT_READS }, () => run());
    const total = first.length + newcomers.length;
    while (finished < total) {
      while (releases.length > 0) releases.shift()!();
      await Promise.resolve();
    }
    await Promise.all([...first, ...newcomers]);
    expect(peak).toBe(MAX_CONCURRENT_GIT_READS);
    expect(active).toBe(0);
  });

  it('keeps shared repoOf alive for signal-less callers when a signalled caller aborts', async () => {
    let releaseRepo!: () => void;
    let fetchSignal: AbortSignal | undefined;
    const origFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      if (String(input).includes('/repo')) {
        fetchSignal = init?.signal ?? undefined;
        await new Promise<void>((r) => (releaseRepo = r));
      }
      return origFetch(input, init);
    });
    const ac = new AbortController();
    const p1 = repoOf('m', `${root}/shared`, ac.signal);
    const p2 = repoOf('m', `${root}/shared`);
    const p1Rej = expect(p1).rejects.toThrow();
    ac.abort();
    await p1Rej;
    expect(fetchSignal?.aborted).toBe(false);
    releaseRepo();
    await expect(p2).resolves.toBe(root);
  });

  it('recovers follow leases after forgetRepos aborts an in-flight repoOf and ignores stale repoOf completions', async () => {
    // 1. Active lease recovers after forgetRepos aborts its in-flight repoOf.
    let firstHeld = true;
    const origFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      if (String(input).includes('/repo') && firstHeld) {
        firstHeld = false;
        return new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')), { once: true });
        });
      }
      return origFetch(input, init);
    });
    await act(async () => useShownDirs.setState({ m: 'm', dirs: [`${root}/lease`] }));
    await advance(0);
    expect(leaseCount()).toEqual({ held: 1, watching: 0 });
    forgetRepos();
    await advance(0);
    await advance(RETRY_MS);
    expect(leaseCount()).toEqual({ held: 1, watching: 1 });
    await act(async () => useShownDirs.setState({ m: undefined, dirs: [] }));
    expect(leaseCount()).toEqual({ held: 0, watching: 0 });

    // 2. Stale repoOf resolution after forgetRepos does not poison known or clobber a newer pending lookup.
    let resolveStale!: (r: Response) => void;
    let resolveFresh!: (r: Response) => void;
    let nCall = 0;
    vi.stubGlobal('fetch', async (input: string) => {
      if (String(input).includes('/repo')) {
        nCall++;
        return new Promise<Response>((r) => {
          if (nCall === 1) resolveStale = r;
          else resolveFresh = r;
        });
      }
      return origFetch(input);
    });
    const stale = repoOf('m', `${root}/race`);
    forgetRepos();
    const fresh = repoOf('m', `${root}/race`);
    resolveStale(json({ root: '/stale-root', ahead: 0, behind: 0, remotes: [] }));
    await advance(0);
    expect(getReposOf('m', `${root}/race`)).toEqual({});
    resolveFresh(json({ root, ahead: 0, behind: 0, remotes: [] }));
    await expect(Promise.all([stale, fresh])).resolves.toEqual([root, root]);
    expect(nCall).toBe(2);
  });

  it('ignores stale read failures racing with runGit and runs full changed when inline follows non-inline action', async () => {
    files = [{ path: 'a.txt', x: '.', y: 'M', kind: 'changed' }];
    await act(async () => void (await refresh('m', root)));
    expect(state().error).toBeUndefined();

    // 1. Stale read fails while runGit is active -> must not set error on repo state.
    let releaseStale!: () => void;
    let failFirstStatus = true;
    const origFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      if (String(input).includes('/status') && failFirstStatus) {
        failFirstStatus = false;
        await new Promise<void>((r) => (releaseStale = r));
        return json({ error: 'timeout', message: 'timeout' }, 504);
      }
      return origFetch(input, init);
    });
    const stale = refresh('m', root);
    const stageDone = runGit('m', root, 'stage', { paths: ['a.txt'] });
    releaseStale();
    await act(async () => void (await stale));
    expect(state().error).toBeUndefined();
    await act(async () => void (await stageDone));
    expect(state().error).toBeUndefined();

    // 2. Non-inline commit followed immediately by inline stage on a repo without prior watch tokens:
    // even if the trailing stage's watch resolves before the commit's watch, full changed runs (refs bumped & repo info read).
    const freshRoot = `${root}-full`;
    let watchCalls = 0;
    let releaseFirstWatch!: () => void;
    const baseFetch = origFetch;
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      if (String(input).includes('/watch') && String(input).includes(encodeURIComponent(freshRoot))) {
        watchCalls++;
        if (watchCalls === 1) await new Promise<void>((r) => (releaseFirstWatch = r));
      }
      return baseFetch(input, init);
    });
    const c1 = runGit('m', freshRoot, 'commit', { message: 'm' });
    const c2 = runGit('m', freshRoot, 'stage', { paths: ['a.txt'] });
    await act(async () => void (await c2));
    releaseFirstWatch();
    await act(async () => void (await c1));
    expect(useGit.getState().repos[repoKey('m', freshRoot)].refs).toBeGreaterThan(0);
    expect(count('repo', freshRoot)).toBeGreaterThan(0);
  });

  it('cancels watch timers completely when document is hidden and resumes with an immediate nudge when visible', async () => {
    const setVis = (hidden: boolean) => {
      Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
      Object.defineProperty(document, 'visibilityState', { value: hidden ? 'hidden' : 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    const stop = watchRepo('m', root);
    try {
      await advance(0);
      expect(vi.getTimerCount()).toBe(1);
      const watchesBefore = count('watch');
      const statusesBefore = count('status');

      // Hide page -> watch timer cleared immediately, zero wakeups for minutes.
      setVis(true);
      expect(vi.getTimerCount()).toBe(0);
      await advance(5 * 60_000);
      expect(count('watch')).toBe(watchesBefore);
      expect(count('status')).toBe(statusesBefore);
      expect(vi.getTimerCount()).toBe(0);

      // Return to visible -> immediately nudges (NUDGE_MS) and resumes watch polling.
      setVis(false);
      expect(vi.getTimerCount()).toBe(1);
      await advance(NUDGE_MS);
      expect(count('watch')).toBe(watchesBefore + 1);
      expect(count('status')).toBe(statusesBefore + 1);
    } finally {
      setVis(false);
      stop();
    }
  });

  it('halts periodic watch/status polling when push-watched and refreshes immediately on push events and Chat turns', async () => {
    const stop = watchRepo('m', root);
    try {
      await advance(0);
      expect([count('repo'), count('status')]).toEqual([1, 1]);

      // Hub confirms event-driven watch + initial token snapshot.
      gitWatchMessage('m', { t: 'watch', repo: root, state: 'watching' });
      gitWatchMessage('m', { t: 'change', repo: root, token: 't1', refs: 'r1', config: 'c1', worktreeRev: 0 });
      expect(vi.getTimerCount()).toBe(0);

      const watchesBefore = count('watch');
      const statusesBefore = count('status');

      // Zero periodic polling and zero keydown timer wakeups across several minutes.
      await act(async () => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'x' })));
      await advance(5 * 60_000);
      expect(count('watch')).toBe(watchesBefore);
      expect(count('status')).toBe(statusesBefore);

      // Working-tree push event refreshes status without calling HTTP /git/watch or bumping index version.
      const v0 = state().version;
      const r0 = state().refs;
      files = [{ path: 'edit.ts', x: '.', y: 'M', kind: 'changed' }];
      gitWatchMessage('m', { t: 'change', repo: root, token: 't1', refs: 'r1', config: 'c1', worktreeRev: 1 });
      await advance(NUDGE_MS);
      expect(count('watch')).toBe(watchesBefore);
      expect(count('status')).toBe(statusesBefore + 1);
      expect([state().version, state().refs, state().status?.files.length]).toEqual([v0, r0, 1]);

      // Ref + config push event bumps version & refs and reloads repo info + status.
      const reposBefore = count('repo');
      gitWatchMessage('m', { t: 'change', repo: root, token: 't2', refs: 'r2', config: 'c2', worktreeRev: 1 });
      await advance(NUDGE_MS);
      expect([state().version, state().refs, count('repo') - reposBefore, count('status') - statusesBefore]).toEqual([
        v0 + 1,
        r0 + 1,
        1,
        2,
      ]);

      // Chat agent turn finishing nudges watched repos on that machine.
      emitAgentActivity('m', { terminal: '', agent_status: 'done', chat: 'chat-1', agent: 'codex' });
      await advance(NUDGE_MS);
      expect(count('status')).toBe(statusesBefore + 3);
    } finally {
      stop();
    }
  });

  it('watchRepoBranch fetches only lightweight repo info without full working-tree status scans', async () => {
    let branchName = 'main';
    const baseFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://x');
      if (url.pathname.endsWith('/repo') && url.searchParams.get('path') === root) {
        calls.push({ action: 'repo', q: url.searchParams });
        return json({ root, branch: branchName, head: 'abcdef123456', ahead: 0, behind: 0, remotes: [] });
      }
      return baseFetch(input, init);
    });

    const changes: Array<string | undefined> = [];
    const stop = watchRepoBranch('m', root, () => changes.push(getRepoBranch('m', root)));
    try {
      await advance(0);
      expect(count('repo')).toBe(1);
      expect(count('status')).toBe(0);

      gitWatchMessage('m', { t: 'watch', repo: root, state: 'watching' });
      gitWatchMessage('m', { t: 'change', repo: root, token: 't1', refs: 'r1', config: 'c1', worktreeRev: 0 });
      await advance(5 * 60_000);
      expect(count('status')).toBe(0);
      expect(count('watch')).toBe(0);

      const key = repoKey('m', root);
      useGit.setState(({ repos }) => ({ repos: { ...repos, [key]: { ...repos[key], readAt: Date.now() } } }));
      expect(changes).toEqual(['main']);

      branchName = 'feat/branch-only';
      gitWatchMessage('m', { t: 'change', repo: root, token: 't2', refs: 'r2', config: 'c1', worktreeRev: 0 });
      await advance(NUDGE_MS);
      expect(count('repo')).toBe(2);
      expect(count('status')).toBe(0);
      expect(changes).toEqual(['main', 'feat/branch-only']);
      const closePanel = watchRepo('m', root);
      await advance(0);
      expect(count('status')).toBe(1);
      closePanel();
      branchName = 'after-close';
      gitWatchMessage('m', { t: 'change', repo: root, token: 't3', refs: 'r3' });
      await advance(NUDGE_MS);
      expect(getRepoBranch('m', root)).toBe(branchName);
      expect(count('status')).toBe(1);
    } finally {
      stop();
    }
  });

  it('invalidates non-repo directory caches immediately on file activity (external git init)', async () => {
    let initialized = false;
    const baseFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://x');
      if (url.pathname.endsWith('/repo') && url.searchParams.get('path') === '/plain/newrepo') {
        calls.push({ action: 'repo', q: url.searchParams });
        return initialized
          ? json({ root: '/plain/newrepo', branch: 'main', head: '1234567', ahead: 0, behind: 0, remotes: [] })
          : json({ error: 'not_a_repo', message: 'no' }, 404);
      }
      return baseFetch(input, init);
    });

    await expect(repoOf('m', '/plain/newrepo')).resolves.toBeUndefined();
    expect(count('repo', '/plain/newrepo')).toBe(1);

    // External `git init` emits file activity inside /plain/newrepo; next lookup sees the repo without waiting 60s.
    initialized = true;
    notifyFileActivity('m', '/plain/newrepo/.git', true);
    await expect(repoOf('m', '/plain/newrepo')).resolves.toBe('/plain/newrepo');
    expect(count('repo', '/plain/newrepo')).toBe(2);
  });

  it('releases panel memory on plugin deactivation and drops lastShown entries when a machine is removed', () => {
    useStore.getState().setMachines([readyMachine('m'), readyMachine('other')]);
    panelMemory('m', root).scroll = 42;
    lastShown.set('m\0w1', [root]);
    lastShown.set('other\0w1', ['/other']);

    useStore.getState().setMachines([readyMachine('other')]);
    expect(lastShown.has('m\0w1')).toBe(false);
    expect(lastShown.get('other\0w1')).toEqual(['/other']);

    pluginHost.deactivate('git');
    expect(lastShown.size).toBe(0);
    expect(panelMemory('m', root).scroll).toBe(0);
  });
});

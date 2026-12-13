// @vitest-environment jsdom
//
// The Git panel (plugins/git/GitPanel.tsx) with the hub's routes stubbed:
// VS Code's groups, their rows and actions, the commit box, the file
// explorer's decorations, the list of repositories, and view only.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));
vi.mock('../plugins/monaco', () => ({ createEditor: vi.fn(), createDiffEditor: vi.fn(), loadMonaco: vi.fn() }));

import { useStore } from '../state/store';
import type { MachineState } from '../lib/machine';
import { useDialog } from '../dialog';
import { t } from '../i18n';
import { GIT_TAB_KEY, GitPanel, groupFiles, groupRows, rowId } from '../plugins/git/GitPanel';
import { writePersistent } from '../lib/persistentState';
import { HISTORY_REMOTES_KEY, HISTORY_SCOPE_KEY } from '../plugins/git/History';
import { useMenu, isItem, type MenuEntry, type MenuItem } from '../contextMenu';
import { fileDecorationsApi } from '../plugins/files/decorations';
import { fileOpenerApi } from '../plugins/files/opener';
import { fileExplorerApi, fileMenuEntries } from '../plugins/files/ops';
import { FileDecorationsService, FileExplorerService, FileOpenerService } from '../plugins/platform';
import { withPlugins, withService } from './fixtures';
import { gitPlugin } from '../plugins/git';
import { useSettings } from '../settings';
import { isMac } from '../commands/keys';
import { decorate, gitDecorations, IGNORED_COLOR, markOf } from '../plugins/git/decorations';
import { forgetRepos, repoKey, useGit } from '../plugins/git/state';
import { useTree } from '../plugins/files/tree';
import { forgetPanels } from '../plugins/git/memory';
import { registerGitAiHooks } from '../plugins/git/aiHooks';
import { ago } from '../plugins/git/shared';
import { kindOfInfo, repoItems } from '../plugins/git/pickers';
import { remoteWebUrl } from '../plugins/git/Remotes';
import { dropdownRows, PANEL_VIEWS_KEY } from '../ui';
import { storage } from '../brand';
import { resetOverlays } from '../ui/overlay';
import { createTag } from '../plugins/git/ops';
import type { StatusFile } from '../plugins/git/api';
import { settle } from './fakeTerms';
import { inPanel } from './inPanel';
import { Palette } from '../components/Palette';
import { commandDisabledReason, commandEnabled, commandLabel, runCommand } from '../commands/keymap';
import { commandsFor } from '../commands/commandItem';
import type { GitChangeRef } from '../objects';
import { dirtyDiffs } from '../plugins/git/ops';
import { gitIndexCopyUri, workingCopies } from '../editor/workingCopy';
import { setTermModel, terms, useTerms } from '../state/terms';
import { FakeHub } from './fakeTerms';

// Its commands (create a branch, stash…) are the plugin's.
withPlugins([gitPlugin]);
withService(FileDecorationsService, fileDecorationsApi);
withService(FileExplorerService, fileExplorerApi);
withService(FileOpenerService, fileOpenerApi);

/** The repository the panel shows (its name, which the picker shows when
 * there are several). */
const shownRepo = (host: HTMLElement) => host.querySelector<HTMLElement>('.git-branch')?.dataset.repo?.split('/').pop();

const ROOT = '/home/u/repo';
const STASH = 'a'.repeat(40);
const commit = (hash: string, ...parents: string[]) => ({ hash, parents, author: 'A', email: 'a@x', date: 1, subject: `commit ${hash}` });
const files: StatusFile[] = [
  { path: 'src/a.ts', x: 'M', y: 'M', kind: 'changed' },
  { path: 'src/new.ts', x: 'A', y: '.', kind: 'changed' },
  { path: 'old.txt', x: '.', y: 'D', kind: 'changed' },
  { path: 'notes/todo.md', x: '?', y: '?', kind: 'untracked' },
  { path: 'conflict.c', x: 'U', y: 'U', kind: 'unmerged' },
  { path: 'renamed.txt', orig: 'before.txt', x: 'R', y: '.', kind: 'renamed' },
];

describe('a remote’s web page', () => {
  it('is its host’s page for https, scp-like and ssh URLs, none for a path or with a credential', () => {
    expect(remoteWebUrl('https://github.com/o/r.git')).toBe('https://github.com/o/r');
    expect(remoteWebUrl('https://user:secret@gitlab.com/g/s/r.git')).toBe('https://gitlab.com/g/s/r');
    expect(remoteWebUrl('git@github.com:o/r.git')).toBe('https://github.com/o/r');
    expect(remoteWebUrl('ssh://git@example.com:2222/o/r.git')).toBe('https://example.com/o/r');
    expect(remoteWebUrl('/srv/git/r.git')).toBeUndefined();
    expect(remoteWebUrl('file:///srv/git/r.git')).toBeUndefined();
    expect(remoteWebUrl(undefined)).toBeUndefined();
  });

  it('says how long ago a commit was', () => {
    const now = 1_000_000;
    expect(ago(now - 30, now)).toBe('1m');
    expect(ago(now - 3 * 3600, now)).toBe('3h');
    expect(ago(now - 2 * 86400, now)).toBe('2d');
    expect(ago(now - 30 * 86400, now)).toBe('4w');
    expect(ago(now - 800 * 86400, now)).toBe('2y');
  });
});

describe('grouping', () => {
  it('puts files in the groups VS Code shows, with the side’s letter', () => {
    const g = groupFiles(files);
    expect(g.merge.map((f) => `${f.letter} ${f.file.path}`)).toEqual(['! conflict.c']);
    expect(g.staged.map((f) => `${f.letter} ${f.file.path}`)).toEqual(['R renamed.txt', 'M src/a.ts', 'A src/new.ts']);
    expect(g.changes.map((f) => `${f.letter} ${f.file.path}`)).toEqual(['U notes/todo.md', 'D old.txt', 'M src/a.ts']);
  });

  it('builds a tree with folders before files, single folders joined', () => {
    const g = groupFiles([
      { path: 'a/b/c/x.ts', x: '.', y: 'M', kind: 'changed' },
      { path: 'a/b/c/y.ts', x: '.', y: 'M', kind: 'changed' },
      { path: 'a/z.ts', x: '.', y: 'M', kind: 'changed' },
      { path: 'top.ts', x: '.', y: 'M', kind: 'changed' },
    ]);
    const show = (rows: ReturnType<typeof groupRows>) =>
      rows.map((r) => (r.kind === 'dir' ? `${r.depth}:${r.label}/` : `${r.depth}:${r.g.file.path}`));
    expect(show(groupRows('changes', g.changes, true))).toEqual(['0:a/', '1:b/c/', '2:a/b/c/x.ts', '2:a/b/c/y.ts', '1:a/z.ts', '0:top.ts']);
    // A collapsed folder hides what is inside; its row stands for its files.
    const rows = groupRows('changes', g.changes, true, new Set([rowId('changes', 'a/b/c', true)]));
    expect(show(rows)).toEqual(['0:a/', '1:b/c/', '1:a/z.ts', '0:top.ts']);
    const bc = rows[1];
    expect(bc.kind === 'dir' && bc.files.map((f) => f.file.path)).toEqual(['a/b/c/x.ts', 'a/b/c/y.ts']);
    expect(show(groupRows('changes', g.changes, false))).toEqual(['0:a/b/c/x.ts', '0:a/b/c/y.ts', '0:a/z.ts', '0:top.ts']);
  });

  it('puts untracked files in a group of their own when asked', () => {
    const g = groupFiles(files, true);
    expect(g.changes.map((f) => f.file.path)).toEqual(['old.txt', 'src/a.ts']);
    expect(g.untracked.map((f) => f.file.path)).toEqual(['notes/todo.md']);
  });

  it('decorates the explorer’s entries and their folders', () => {
    expect(markOf(files[0])).toBe('modified');
    expect(markOf(files[3])).toBe('untracked');
    const d = decorate([{ root: ROOT, files }], ROOT);
    expect(d['conflict.c'].badge).toBe('!');
    expect(d['old.txt'].badge).toBe('D');
    expect(d['src'].badge).toBe('•');
    expect(d['src'].color).toBe('var(--ds-git-modified)');
    expect(d['notes'].color).toBe('var(--ds-git-untracked)');
    // Inside a folder, and from above the repository.
    expect(Object.keys(decorate([{ root: ROOT, files }], `${ROOT}/src`)).sort()).toEqual(['a.ts', 'new.ts']);
    expect(decorate([{ root: ROOT, files }], '/home/u')).toEqual({ repo: expect.objectContaining({ color: 'var(--ds-git-conflict)' }) });
    expect(decorate([{ root: ROOT, files }], '/elsewhere')).toEqual({});
    // A tracked submodule entry is decorated as a folder ('•'), not a file letter.
    const subDec = decorate(
      [{ root: ROOT, files: [{ path: 'libs/sub', x: '.', y: 'M', kind: 'changed', submodule: true }] }],
      `${ROOT}/libs`,
    );
    expect(subDec['sub']).toEqual({ color: 'var(--ds-git-modified)', badge: '•', tooltip: t('git.mark.modified') });
  });

  // What git ignores is muted, without a letter: the paths the status
  // lists and everything inside an ignored folder (git lists the folder
  // alone: the explorer's entries are). The git directory has no color.
  it('mutes what git ignores, not the git directory', () => {
    const dim = { color: IGNORED_COLOR, tooltip: t('git.mark.ignored') };
    const repo = { root: ROOT, files, ignored: ['node_modules/', 'src/debug.log', 'logs/'] };
    const top = decorate([repo], ROOT, () => ['node_modules', 'logs', '.git', 'src', 'README.md']);
    expect([top['node_modules'], top['logs']]).toEqual([dim, dim]);
    expect(top['.git']).toBeUndefined();
    expect(top['README.md']).toBeUndefined();
    // A change marks its folder whatever is ignored in it.
    expect(top['src'].color).toBe('var(--ds-git-modified)');
    expect(decorate([repo], `${ROOT}/src`)['debug.log']).toEqual(dim);
    expect(decorate([repo], `${ROOT}/node_modules/pkg/lib`, () => ['index.js', 'util'])).toEqual({ 'index.js': dim, util: dim });
    expect(decorate([repo], `${ROOT}/.git/refs`, () => ['heads', 'tags'])).toEqual({});
    // A repository inside another rules its own files.
    const dep = { root: `${ROOT}/node_modules/dep`, files: [{ path: 'x.js', x: '.', y: 'M', kind: 'changed' } as StatusFile] };
    expect(decorate([repo, dep], dep.root, () => ['x.js', 'y.js'])).toEqual({
      'x.js': { color: 'var(--ds-git-modified)', badge: 'M', tooltip: t('git.mark.modified') },
    });
    // The provider takes the entries the explorer listed.
    useGit.setState({
      repos: { [repoKey('m', ROOT)]: { status: { ahead: 0, behind: 0, files: [], ignored: ['out/'] }, version: 0, refs: 0, readAt: 0 } },
    });
    useTree.setState({ m: 'm', dirs: { [`${ROOT}/out`]: { entries: [{ name: 'app.js', size: 1, mode: 0, mtime: 0, is_dir: false }] } } });
    expect(gitDecorations('m', `${ROOT}/out`)).toEqual({ 'app.js': dim });
    expect(gitDecorations('other', `${ROOT}/out`)).toBeUndefined();
    useTree.setState({ m: undefined, dirs: {} });
    useGit.setState({ repos: {} });
  });
});

// A workspace of many worktrees and nested repositories: each row names
// its folder beside its path from the outermost repository (cut at its
// start when long), grouped by what its .git is; the search matches both.
describe('the list of repositories', () => {
  const top = '/home-ldap/u/Projects/shake';
  const at = (p: string) => `${top}/${p}`;
  const roots = [top, at('.worktrees/speedup'), at('.worktrees/d'), at('mvtrack'), at('mvtrack/third_party/pym'), at('writing/latex')];
  const kinds = {
    [at('.worktrees/speedup')]: 'worktree',
    [at('.worktrees/d')]: 'worktree',
    [at('mvtrack')]: 'repo',
    [at('mvtrack/third_party/pym')]: 'submodule',
  } as const;

  it('names each by its folder beside its path from the outermost, grouped by kind', () => {
    const items = repoItems(roots, {
      kinds,
      home: '/home-ldap/u',
      info: (r) => (r === top ? { branch: 'main', gitDir: `${top}/.git`, commonDir: `${top}/.git` } : undefined) as never,
    });
    expect(items.map((i) => [i.label, i.description, i.group])).toEqual([
      ['shake', '~/Projects/shake · main', undefined],
      ['speedup', '.worktrees/speedup', t('git.repos.worktrees')],
      ['d', '.worktrees/d', t('git.repos.worktrees')],
      ['mvtrack', 'mvtrack', t('git.repos.nested')],
      ['pym', 'mvtrack/third_party/pym', t('git.repos.submodules')],
      // A kind no reading told: with the outermost, no group.
      ['latex', 'writing/latex', undefined],
    ]);
    expect(items.every((i) => i.clipStart && i.title?.startsWith(i.value))).toBe(true);
    // Listed under their groups; the search matches a path and the absolute one.
    expect(
      dropdownRows(items, '', { keepOrder: true }).map((r) =>
        r.kind === 'group' ? `[${r.label}]` : r.kind === 'item' ? r.item.label : '',
      ),
    ).toEqual([
      'shake',
      'latex',
      `[${t('git.repos.worktrees')}]`,
      'speedup',
      'd',
      `[${t('git.repos.nested')}]`,
      'mvtrack',
      `[${t('git.repos.submodules')}]`,
      'pym',
    ]);
    const found = (q: string) => dropdownRows(items, q, { keepOrder: true }).flatMap((r) => (r.kind === 'item' ? [r.item.label] : []));
    expect(found('third')).toEqual(['pym']);
    expect(found('home-ldap/u/Projects/shake/writing')).toEqual(['latex']);
  });

  it('puts the outermost first when the panel follows a nested one, and reads a kind from a repository’s own reading', () => {
    const items = repoItems([at('mvtrack'), top, at('.worktrees/d')], {
      info: (r) => (r === at('.worktrees/d') ? ({ gitDir: `${top}/.git/worktrees/d`, commonDir: `${top}/.git` } as never) : undefined),
    });
    expect(items.map((i) => [i.label, i.description])).toEqual([
      ['shake', top],
      ['mvtrack', 'mvtrack'],
      ['d', '.worktrees/d'],
    ]);
    expect(items[2].group).toBe(t('git.repos.worktrees'));
    expect(kindOfInfo({ gitDir: `${top}/.git/modules/pym`, commonDir: `${top}/.git/modules/pym` })).toBe('submodule');
    expect(kindOfInfo({ gitDir: `${top}/.git`, commonDir: `${top}/.git` })).toBe('repo');
  });

  it('surfaces external sibling worktrees with branch labels and places main worktree first', () => {
    const sib = '/home-ldap/u/Projects/shake-feat';
    const det = '/home-ldap/u/Projects/shake-det';
    const wts = {
      [top]: { path: top, branch: 'main', head: '1111111', main: true },
      [sib]: { path: sib, branch: 'feat', head: '2222222' },
      [det]: { path: det, head: 'abcdef1234567890' },
    };
    const items = repoItems([sib, top, det], { worktrees: wts, home: '/home-ldap/u' });
    expect(items.map((i) => [i.label, i.description, i.group])).toEqual([
      ['shake', `~/Projects/shake · main · ${t('git.repos.mainWorktree')}`, undefined],
      ['shake-feat', '~/Projects/shake-feat · feat', t('git.repos.worktrees')],
      ['shake-det', `~/Projects/shake-det · ${t('git.worktree.detached')} abcdef1`, t('git.repos.worktrees')],
    ]);
  });
});

describe('GitPanel', () => {
  let host: HTMLDivElement;
  let root: Root;
  const posts: Array<{ action: string; body: Record<string, unknown> }> = [];
  let status: StatusFile[];
  let parents: string[] | undefined;
  let nested: string[] | undefined;
  let nestedTruncated: boolean | undefined;
  let worktrees: Array<{ path: string; branch?: string; head?: string; bare?: boolean; main?: boolean }> | undefined;
  /** The repository's remotes and the branch's upstream. */
  let remotes: string[];
  let upstream: string | undefined;
  /** Answers log, show or POST requests instead of the defaults, when set. */
  let logImpl: ((q: URLSearchParams) => Promise<Response>) | undefined;
  let showImpl: ((q: URLSearchParams, signal?: AbortSignal) => Promise<Response>) | undefined;
  let postImpl: ((action: string, body: Record<string, unknown>) => Promise<Response>) | undefined;
  let head: string | undefined;
  const logs: URLSearchParams[] = [];
  const shows: URLSearchParams[] = [];
  const flush = async () => {
    for (let i = 0; i < 4; i++) await act(async () => settle());
  };
  /** A button by its name (an icon button's, from its tooltip) or text. */
  const button = (label: string, within: ParentNode = host) =>
    [...within.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.getAttribute('aria-label') === label || b.textContent?.trim() === label,
    );
  const section = (title: string) => host.querySelector<HTMLElement>(`section[aria-label="${title}"]`)!;
  /** Shows one of the panel's tabs (its header's second row). */
  const showTab = (tab: 'changes' | 'history' | 'stashes' | 'remotes') =>
    act(async () => host.querySelector<HTMLButtonElement>(`[role="tab"][data-value="${tab}"]`)!.click());
  /** The History tab's commits' rows (the kit's Table), and its files'. */
  const history = () => host.querySelector<HTMLElement>('.git-history')!;
  const commitRows = () => [...history().querySelectorAll('[data-history="commit"]')].map((e) => e.closest<HTMLElement>('[role="row"]')!);
  const fileRows = () => [...history().querySelectorAll('[data-history="file"]')].map((e) => e.closest<HTMLElement>('[role="row"]')!);
  const remotesSwitch = () => history().querySelector<HTMLElement>('.git-history-remotes [role="switch"]')!;
  /** The repository's scope selector, in the header's scope row. */
  const repoPick = () => host.querySelector<HTMLButtonElement>(`[data-panel-header] button[aria-label="${t('git.repository')}"]`)!;
  /** Runs an item of the panel's "⋯". */
  const more = async (label: string) => {
    await act(async () => host.querySelector<HTMLButtonElement>('[data-panel-header] [data-action-more]')!.click());
    await act(async () => menuItemOf(label)!.run!());
  };
  const menuItemOf = (label: string) => useMenu.getState().menu?.entries.find((e): e is MenuItem => isItem(e) && e.label === label);

  beforeEach(async () => {
    posts.length = 0;
    logs.length = 0;
    shows.length = 0;
    status = files.slice(0, 4);
    parents = undefined;
    nested = undefined;
    nestedTruncated = undefined;
    worktrees = undefined;
    remotes = ['origin'];
    upstream = 'origin/main';
    head = 'h1';
    logImpl = undefined;
    showImpl = undefined;
    postImpl = undefined;
    forgetRepos();
    forgetPanels();
    useStore.setState({ panelScopes: {} });
    writePersistent(GIT_TAB_KEY, undefined);
    storage.remove(PANEL_VIEWS_KEY);
    localStorage.removeItem(HISTORY_SCOPE_KEY);
    localStorage.removeItem(HISTORY_REMOTES_KEY);
    useGit.setState({ repos: {} });
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://x');
      const action = url.pathname.split('/').pop()!;
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        posts.push({ action, body });
        if (postImpl) return postImpl(action, body);
        return new Response('{}');
      }
      switch (action) {
        case 'repo':
          return new Response(
            JSON.stringify({
              root: ROOT,
              gitDir: ROOT + '/.git',
              commonDir: ROOT + '/.git',
              branch: 'main',
              head,
              ahead: 1,
              behind: 0,
              upstream,
              remotes,
              remoteUrls: Object.fromEntries(remotes.map((r) => [r, `https://example.com/${r}.git`])),
              parents,
              nested,
              nestedTruncated,
              worktrees,
            }),
          );
        case 'status': {
          const repo = url.searchParams.get('repo');
          return new Response(
            JSON.stringify({
              branch: repo === ROOT ? 'main' : 'sub-branch',
              head,
              upstream,
              ahead: 1,
              behind: 0,
              files: repo === ROOT ? status : [{ path: 'sub.txt', x: '.', y: 'M', kind: 'changed' }],
            }),
          );
        }
        case 'log': {
          if (logImpl) return logImpl(url.searchParams);
          logs.push(url.searchParams);
          // Two pages: h1 (more), then h0.
          const second = url.searchParams.get('skip') === '1';
          return new Response(
            JSON.stringify({
              commits: second
                ? [{ hash: 'h0', parents: [], author: 'A', email: 'a@x', date: 1, subject: 'older commit' }]
                : [{ hash: 'h1', parents: ['h0'], author: 'A', email: 'a@x', date: 1, subject: 'first commit' }],
              more: !second,
              refs: second ? undefined : [{ name: 'refs/heads/main', hash: 'h1' }],
            }),
          );
        }
        case 'show':
          shows.push(url.searchParams);
          if (showImpl) return showImpl(url.searchParams, init?.signal ?? undefined);
          return new Response(
            JSON.stringify({ base: 'h0', target: 'h1', files: [{ path: 'src/a.ts', status: 'M', added: 3, deleted: 1 }] }),
          );
        case 'stashes':
          return new Response(JSON.stringify([{ index: 0, hash: STASH, base: 'h1', date: 1, message: 'WIP on main' }]));
        case 'watch':
          return new Response(JSON.stringify({ token: 't' }));
        case 'branches':
          return new Response(
            JSON.stringify([
              {
                name: 'main',
                full: 'refs/heads/main',
                hash: 'h1',
                current: true,
                upstream: 'origin/main',
                ahead: 1,
                date: 1,
                subject: 's',
              },
              { name: 'topic', full: 'refs/heads/topic', hash: 'h0', date: 1, subject: 'older commit' },
              { name: 'origin/main', full: 'refs/remotes/origin/main', hash: 'h1', remote: true, date: 1, subject: 's' },
              { name: 'origin/feature', full: 'refs/remotes/origin/feature', hash: 'h0', remote: true, date: 1, subject: 's' },
            ]),
          );
        case 'tags':
          return new Response(JSON.stringify([{ name: 'v1', hash: 'h0', date: 1 }]));
      }
      return new Response('{}');
    });
    const s = useStore.getState();
    s.setViewOnly(false);
    s.setMachines([{ id: 'm', label: 'm', kind: 'ssh', status: 'ready', info: { home: ROOT } } as unknown as MachineState]);
    s.selectMachine('m');
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(inPanel(GitPanel)));
    await flush();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    storage.remove(PANEL_VIEWS_KEY);
    localStorage.removeItem(HISTORY_SCOPE_KEY);
    localStorage.removeItem(HISTORY_REMOTES_KEY);
    useMenu.setState({ menu: undefined });
    useSettings.setState((st) => {
      const values = { ...st.values };
      delete values['git.changesView'];
      delete values['git.untrackedChanges'];
      return { values };
    });
  });

  const rowOf = (group: string, text: string) =>
    [...section(group).querySelectorAll<HTMLElement>('.git-row')].find((r) => r.textContent?.includes(text))!;
  /** A click that adds a row to the selection (⌘ on macOS, else Ctrl). */
  const toggleClick = (el: HTMLElement) =>
    act(async () => el.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: isMac, ctrlKey: !isMac })));
  const key = (el: HTMLElement, k: string, mod = false) =>
    act(async () =>
      el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, metaKey: mod && isMac, ctrlKey: mod && !isMac })),
    );
  const menuItem = (label: string) => useMenu.getState().menu?.entries.find((e): e is MenuItem => isItem(e) && e.label === label);

  it('shows the branch, ahead and behind, and the groups', async () => {
    expect(host.querySelector('.git-branch')!.textContent).toContain('main');
    expect(host.querySelector('.git-sync')!.textContent).toContain('0↓ 1↑');
    expect(section(t('git.group.staged')).querySelectorAll('.git-row')).toHaveLength(2);
    expect(section(t('git.group.changes')).querySelectorAll('.git-row')).toHaveLength(3);
    expect(host.querySelector(`section[aria-label="${t('git.group.merge')}"]`)).toBeNull();
    // Four tabs, each named, with what they count.
    expect([...host.querySelectorAll('[role="tab"]')].map((x) => x.textContent)).toEqual([
      `${t('git.tab.changes')}5`,
      t('git.tab.history'),
      `${t('git.tab.stashes')}1`,
      `${t('git.tab.remotes')}1`,
    ]);
    await showTab('history');
    expect(history().textContent).toContain('first commit');
  });

  // Its tabs are views (the kit's PanelViews): History shown in a section of
  // its own below the tabs, both at once, each with its own Select; and back.
  it('shows History below Changes, and back in the tabs', async () => {
    const menuOf = (el: Element) =>
      act(async () => void el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 1, clientY: 1 })));
    const runItem = (label: string) =>
      act(async () => {
        const item = menuItem(label)!;
        useMenu.setState({ menu: undefined });
        item.run!();
      });
    await menuOf(host.querySelector('[role="tab"][data-value="history"]')!);
    await runItem(t('ui.views.separate'));
    await flush();
    expect(JSON.parse(storage.get(PANEL_VIEWS_KEY)!)).toEqual({ git: ['*', 'history'] });
    expect([...host.querySelectorAll('[role="tab"]')].map((x) => x.getAttribute('data-value'))).toEqual(['changes', 'stashes', 'remotes']);
    const historySection = host.querySelector<HTMLElement>('section[data-view-block="history"]')!;
    expect(section(t('git.group.changes')).querySelectorAll('.git-row')).toHaveLength(3);
    expect(historySection.querySelector('.git-history')!.textContent).toContain('first commit');
    // Each list's Select: Changes' in the header's first row, History's in its section's header.
    expect(button(t('ui.selection.select'), host.querySelector('.ui-panel-header-row')!)).toBeTruthy();
    expect(button(t('ui.selection.select'), historySection.querySelector('.ui-panel-views-head')!)).toBeTruthy();
    await menuOf(historySection.querySelector('.ui-panel-views-head')!);
    await runItem(t('ui.views.toTabs'));
    await flush();
    expect(storage.get(PANEL_VIEWS_KEY)).toBeNull();
    expect(host.querySelector('[role="tab"][data-value="history"]')!.getAttribute('aria-selected')).toBe('true');
    expect(history().textContent).toContain('first commit');
  });

  it('stages, unstages and stages all', async () => {
    const changes = section(t('git.group.changes'));
    const row = [...changes.querySelectorAll('.git-row')].find((r) => r.textContent?.includes('a.ts'))!;
    await act(async () => button(t('git.stage'), row)!.click());
    await flush();
    expect(posts[0]).toEqual({ action: 'stage', body: { paths: ['src/a.ts'], repo: ROOT } });
    const staged = section(t('git.group.staged'));
    const srow = [...staged.querySelectorAll('.git-row')].find((r) => r.textContent?.includes('new.ts'))!;
    await act(async () => button(t('git.unstage'), srow)!.click());
    await flush();
    expect(posts[1]).toEqual({ action: 'unstage', body: { paths: ['src/new.ts'], repo: ROOT } });
    // The groups' actions name no paths when they act on everything: no
    // limit of paths or of a command line's length.
    await act(async () => button(t('git.stageAll'), changes)!.click());
    await flush();
    expect(posts[2]).toEqual({ action: 'stage', body: { all: true, repo: ROOT } });
    await act(async () => button(t('git.unstageAll'), section(t('git.group.staged')))!.click());
    await flush();
    expect(posts[3]).toEqual({ action: 'unstage', body: { all: true, repo: ROOT } });
  });

  it('stages all changes but the conflicts by their paths', async () => {
    status = [...files.slice(0, 1), files[4]];
    await act(async () => button(t('git.refresh'))!.click());
    await flush();
    await act(async () => button(t('git.stageAll'), section(t('git.group.changes')))!.click());
    await flush();
    expect(posts[0]).toEqual({ action: 'stage', body: { paths: ['src/a.ts'], repo: ROOT } });
  });

  it('unstages a rename with its old path', async () => {
    status = [files[5]];
    await act(async () => button(t('git.refresh'))!.click());
    await flush();
    const row = section(t('git.group.staged')).querySelector('.git-row')!;
    await act(async () => button(t('git.unstage'), row)!.click());
    await flush();
    expect(posts[0]).toEqual({ action: 'unstage', body: { paths: ['renamed.txt', 'before.txt'], repo: ROOT } });
  });

  it('acts on a stash by its index and commit', async () => {
    await showTab('stashes');
    const stashes = host.querySelector<HTMLElement>('#git-panel-stashes')!;
    await act(async () => button(t('git.stash.pop'), stashes)!.click());
    await flush();
    expect(posts[0]).toEqual({ action: 'stashPop', body: { index: 0, hash: STASH, repo: ROOT } });
  });

  it('discards after asking, removing untracked files', async () => {
    const changes = section(t('git.group.changes'));
    const row = [...changes.querySelectorAll('.git-row')].find((r) => r.textContent?.includes('todo.md'))!;
    await act(async () => button(t('git.discard'), row)!.click());
    const req = useDialog.getState().current;
    expect(req?.kind).toBe('confirm');
    await act(async () => (req as { resolve(ok: boolean): void }).resolve(true));
    await flush();
    expect(posts[0]).toEqual({ action: 'discard', body: { paths: [], untracked: ['notes/todo.md'], repo: ROOT } });
  });

  it('commits with Cmd/Ctrl+Enter', async () => {
    const box = host.querySelector<HTMLTextAreaElement>('.git-message')!;
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      set.call(box, 'Fix the thing');
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true })));
    await flush();
    expect(posts[0]).toEqual({ action: 'commit', body: { message: 'Fix the thing', amend: false, repo: ROOT } });
    expect(box.value).toBe('');
  });

  it('asks to stage everything when nothing is staged', async () => {
    status = [{ path: 'x', x: '.', y: 'M', kind: 'changed' }];
    await act(async () => button(t('git.refresh'))!.click());
    await flush();
    const box = host.querySelector<HTMLTextAreaElement>('.git-message')!;
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      set.call(box, 'All');
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => button(t('git.commit.button'))!.click());
    const req = useDialog.getState().current as { check?: string; resolve(ok: boolean, checked?: boolean): void };
    expect(req.check).toBe(t('dialog.dontAsk'));
    // Not to be asked again: the setting goes off, and the next commit stages at once.
    useDialog.setState({ current: undefined });
    await act(async () => req.resolve(true, true));
    await flush();
    expect(posts.map((p) => p.action)).toEqual(['stage', 'commit']);
    expect(posts[0].body).toEqual({ all: true, repo: ROOT });
    expect(useSettings.getState().values['git.confirmCommitAll']?.value).toBe(false);
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      set.call(box, 'Again');
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => button(t('git.commit.button'))!.click());
    await flush();
    expect(useDialog.getState().current).toBeUndefined();
    expect(posts.map((p) => p.action)).toEqual(['stage', 'commit', 'stage', 'commit']);
    useSettings.setState((st) => {
      const values = { ...st.values };
      delete values['git.confirmCommitAll'];
      return { values };
    });
  });

  it('hides changes when view only', async () => {
    await act(async () => useStore.getState().setViewOnly(true));
    expect(host.querySelector('.git-message')).toBeNull();
    expect(button(t('git.stage'))).toBeUndefined();
    expect(button(t('git.openFile'))).toBeDefined();
  });

  // The history is docked at the bottom: every commit, a page at a time as
  // it scrolls, the branch at its commit, a commit's files under it.
  it("shows the history, page after page, and a commit's files", async () => {
    await showTab('history');
    expect(commitRows()[0]?.textContent).toContain('first commit');
    expect(history().querySelector('.git-ref.current')?.textContent).toBe('main');
    // The list is short: the next page loads at once, after the first.
    await flush();
    expect(logs.map((q) => q.get('skip'))).toContain('1');
    // Passes remotes=1 by default on both initial load and pagination.
    expect(logs.every((q) => q.get('remotes') === '1')).toBe(true);
    expect(commitRows().map((r) => r.textContent)).toEqual([
      expect.stringContaining('first commit'),
      expect.stringContaining('older commit'),
    ]);
    await act(async () => commitRows()[0].click());
    await flush();
    expect(fileRows()[0]?.textContent).toContain('a.ts');
  });

  it('filters Recent Commits by All branches vs Current branch and Remotes toggle, persisted cleanly', async () => {
    logImpl = async (q) => {
      logs.push(q);
      const skip = Number(q.get('skip') ?? 0);
      const branches = q.getAll('branch');
      const withRemotes = q.get('remotes') === '1';
      const refs = [
        { name: 'refs/heads/main', hash: 'h1' },
        { name: 'refs/remotes/origin/feature', hash: 'h2' },
      ];
      if (branches.includes('HEAD')) {
        if (!head) return new Response(JSON.stringify({ error: 'bad_ref', message: 'HEAD is not a commit' }), { status: 400 });
        return new Response(
          JSON.stringify({
            commits: skip === 0 ? [commit('h1', 'h0')] : [commit('h0')],
            more: skip === 0,
            refs: skip === 0 ? refs : undefined,
          }),
        );
      }
      if (withRemotes) {
        return new Response(
          JSON.stringify({
            commits: skip === 0 ? [commit('h2', 'h1'), commit('h1', 'h0')] : [commit('h0')],
            more: skip === 0,
            refs: skip === 0 ? refs : undefined,
          }),
        );
      }
      return new Response(
        JSON.stringify({
          commits: skip === 0 ? [commit('h1', 'h0')] : [],
          more: false,
          refs: skip === 0 ? refs : undefined,
        }),
      );
    };

    // Remount to observe fresh filter responses from custom logImpl.
    logs.length = 0;
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(inPanel(GitPanel)));
    await flush();
    await flush();

    await showTab('history');
    await flush();
    const hSec = history;
    expect(button(t('git.history.allBranches'), hSec())!.getAttribute('aria-checked')).toBe('true');
    expect(remotesSwitch().getAttribute('aria-checked')).toBe('true');
    // All branches + Remotes includes origin/feature commit and remote badge across pages.
    expect(logs.every((q) => q.get('remotes') === '1' && q.getAll('branch').length === 0)).toBe(true);
    expect(commitRows().map((r) => r.textContent)).toEqual([
      expect.stringContaining('origin/feature'),
      expect.stringContaining('commit h1'),
      expect.stringContaining('commit h0'),
    ]);

    // Unchecking Remotes omits remotes param, hides remote badges, and persists to localStorage.
    logs.length = 0;
    await act(async () => remotesSwitch().click());
    await flush();
    expect(localStorage.getItem(HISTORY_REMOTES_KEY)).toBe('false');
    expect(logs.every((q) => q.get('remotes') === null && q.getAll('branch').length === 0)).toBe(true);
    expect(hSec().querySelector('.git-ref.remote')).toBeNull();
    expect(commitRows()).toHaveLength(1);

    // Switching to Current branch passes branch=HEAD on both first page and pagination, and persists.
    logs.length = 0;
    await act(async () => button(t('git.history.currentBranch'), hSec())!.click());
    await flush();
    await flush();
    expect(localStorage.getItem(HISTORY_SCOPE_KEY)).toBe('"current"');
    expect(button(t('git.history.currentBranch'), hSec())!.getAttribute('aria-checked')).toBe('true');
    expect(logs.length).toBeGreaterThanOrEqual(2);
    expect(logs.every((q) => q.getAll('branch').join(',') === 'HEAD' && q.get('remotes') === null)).toBe(true);
    expect(logs.map((q) => q.get('skip'))).toContain('1');
    expect(commitRows().map((r) => r.textContent)).toEqual([expect.stringContaining('commit h1'), expect.stringContaining('commit h0')]);

    // Refresh (refs version bump) preserves Current branch filter.
    logs.length = 0;
    const k = Object.keys(useGit.getState().repos).find((x) => x.endsWith(ROOT))!;
    await act(async () => useGit.setState((s) => ({ repos: { ...s.repos, [k]: { ...s.repos[k], refs: s.repos[k].refs + 1 } } })));
    await flush();
    expect(logs.length).toBeGreaterThanOrEqual(1);
    expect(logs[0].getAll('branch')).toEqual(['HEAD']);

    // Unborn repository on Current branch shows empty state cleanly without an error banner.
    head = undefined;
    await act(async () => useGit.setState((s) => ({ repos: { ...s.repos, [k]: { ...s.repos[k], refs: s.repos[k].refs + 1 } } })));
    await flush();
    expect(hSec().querySelector('.callout.error')).toBeNull();
    expect(hSec().textContent).toContain(t('git.noCommits'));

    // Persistence survives remount.
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(inPanel(GitPanel)));
    await flush();
    expect(button(t('git.history.currentBranch'), history())!.getAttribute('aria-checked')).toBe('true');
    expect(remotesSwitch().getAttribute('aria-checked')).toBe('false');
  });

  // A page asked before the list was read again (new commits) belongs to
  // the old list: it is dropped, not appended after a gap; pages go on
  // from where the machine's pages ended, and stop at the end.
  it("drops a page of the history's earlier list", async () => {
    let server = [commit('h1', 'h0'), commit('h0')];
    let release: (() => void) | undefined;
    logImpl = async (q) => {
      logs.push(q);
      const skip = Number(q.get('skip') ?? 0);
      const page = server.slice(skip, skip + 1);
      const body = JSON.stringify({ commits: page, more: skip + 1 < server.length, refs: [] });
      if (skip === 1 && !release) await new Promise<void>((r) => (release = r));
      return new Response(body);
    };
    await act(async () => root.unmount());
    useGit.setState({ repos: {} });
    writePersistent(GIT_TAB_KEY, 'history');
    root = createRoot(host);
    await act(async () => root.render(inPanel(GitPanel)));
    await flush();
    // The second page of [h1, h0] is on its way; a commit arrives and the
    // list is read again.
    expect(release).toBeDefined();
    server = [commit('h2', 'h1'), ...server];
    const k = Object.keys(useGit.getState().repos).find((x) => x.endsWith(ROOT))!;
    await act(async () => useGit.setState((s) => ({ repos: { ...s.repos, [k]: { ...s.repos[k], refs: s.repos[k].refs + 1 } } })));
    await flush();
    await act(async () => release!());
    await flush();
    await flush();
    expect(commitRows().map((r) => r.textContent?.match(/commit (h\d)/)?.[1])).toEqual(['h2', 'h1', 'h0']);
    expect(logs.length).toBeLessThan(8);
  });

  it('keeps the amend box per repository', async () => {
    parents = ['/home/u'];
    await act(async () => button(t('git.refresh'))!.click());
    await flush();
    const amend = () => host.querySelector<HTMLInputElement>('.git-amend input')!;
    await act(async () => amend().click());
    expect(amend().checked).toBe(true);
    await act(async () => repoPick().click());
    const row = [...document.querySelectorAll<HTMLElement>('.picker-row')].find((r) => r.textContent?.startsWith('u'))!;
    await act(async () => row.click());
    await flush();
    expect(shownRepo(host)).toBe('u');
    expect(amend().checked).toBe(false);
  });

  // The rows behave as the file explorer's: several selected with ⌘/Ctrl
  // and Shift clicks or the keys, every action on the selection.
  it('acts on the selected rows of a group', async () => {
    const changes = t('git.group.changes');
    await toggleClick(rowOf(changes, 'old.txt'));
    await toggleClick(rowOf(changes, 'a.ts'));
    expect(rowOf(changes, 'a.ts').classList.contains('selected')).toBe(true);
    await act(async () => button(t('git.stage'), rowOf(changes, 'a.ts'))!.click());
    await flush();
    expect(posts[0]).toEqual({ action: 'stage', body: { paths: ['src/a.ts', 'old.txt'], repo: ROOT } });
    // Every row (⌘/Ctrl+A), and the context menu of one of them: the
    // explorer's file entries and Git's, on the group's selected files.
    const list = host.querySelector<HTMLElement>('.git-groups')!;
    list.focus();
    await key(list, 'a', true);
    expect(section(changes).querySelectorAll('.git-row.selected')).toHaveLength(3);
    await act(async () => rowOf(changes, 'todo.md').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    for (const label of [t('git.openDiff'), t('files.open'), t('files.openToSide'), t('files.copyPath'), t('files.copyRelativePath')])
      expect(menuItem(label)).toBeDefined();
    // One target of several: nothing that opens a single file.
    expect(menuItem(t('files.quickLook'))).toBeUndefined();
    // The explorer's entries, in its order, for the files that are there
    // (old.txt is deleted).
    const labels = (entries: MenuEntry[]) => entries.map((e) => (isItem(e) ? e.label : '-'));
    const entries = useMenu.getState().menu!.entries;
    const shared = fileMenuEntries('m', [`${ROOT}/notes/todo.md`, `${ROOT}/src/a.ts`], { root: ROOT });
    expect(labels(entries.slice(entries.indexOf('sep') + 1))).toEqual(labels(shared));
    await act(async () => menuItem(t('git.stage'))!.run!());
    await flush();
    expect(posts[1]).toEqual({ action: 'stage', body: { paths: ['notes/todo.md', 'old.txt', 'src/a.ts'], repo: ROOT } });
  });

  it('moves through the rows with the keys', async () => {
    const list = host.querySelector<HTMLElement>('.git-groups')!;
    list.focus();
    await key(list, 'ArrowDown');
    await key(list, 'ArrowDown');
    expect(host.querySelector('.git-row.cursor')?.textContent).toContain('new.ts');
    await key(list, 'End');
    expect(host.querySelector('.git-row.cursor')?.textContent).toContain('a.ts');
    await act(async () => list.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', shiftKey: true, bubbles: true })));
    expect(host.querySelectorAll('.git-row.selected')).toHaveLength(2);
  });

  /** Lays the list out as a browser would: 300×box px, each group's rows
   * below a 30 px head; their rows' height. */
  const layOut = (box: number) => {
    const list = host.querySelector<HTMLElement>('.git-groups')!;
    Object.defineProperty(list, 'clientWidth', { value: 300, configurable: true });
    Object.defineProperty(list, 'clientHeight', { value: box, configurable: true });
    list.getBoundingClientRect = () => ({ top: 0, left: 0, right: 300, bottom: box, width: 300, height: box, x: 0, y: 0, toJSON() {} });
    const rowH = parseFloat(list.querySelector<HTMLElement>('.git-row')!.style.height);
    const tops: number[] = [];
    let at = 0;
    for (const rows of list.querySelectorAll<HTMLElement>('.git-rows')) {
      at += 30;
      tops.push(at);
      Object.defineProperty(rows, 'offsetTop', { value: at, configurable: true });
      at += rows.querySelectorAll('.git-row').length * rowH;
    }
    return { list, rowH, tops };
  };

  it('selects the rows a band covers, across groups, and Escape puts the selection back', async () => {
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    try {
      const { list, rowH, tops } = layOut(600);
      expect(list.classList.contains('ui-marquee-host')).toBe(true);
      const groups = [...list.querySelectorAll<HTMLElement>('.git-rows')].map((g) =>
        [...g.querySelectorAll('.git-row')].map((r) => r.textContent),
      );
      const pointer = (el: EventTarget, type: string, y: number) =>
        act(
          async () => void el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: 5, clientY: y })),
        );
      // From inside the first group's last row to inside the second's first.
      const from = tops[1] - 30 - rowH + 2;
      await pointer(list, 'pointerdown', from);
      await pointer(window, 'pointermove', from + 10);
      await pointer(window, 'pointermove', tops[1] + 2);
      const picked = () => [...list.querySelectorAll('.git-row.selected')].map((r) => r.textContent);
      expect(picked()).toEqual([groups[0].at(-1), groups[1][0]]);
      await act(async () => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
      await pointer(window, 'pointerup', tops[1] + 2);
      expect(picked()).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('scrolls to a row out of view, which has no element', async () => {
    const { list, rowH, tops } = layOut(rowH0());
    list.focus();
    await key(list, 'End');
    // Where the row at the keyboard ends, in the list's content.
    const cursor = list.querySelector<HTMLElement>('.git-row.cursor')!;
    const group = cursor.closest<HTMLElement>('.git-rows')!;
    const bottom = group.offsetTop + ([...group.querySelectorAll('.git-row')].indexOf(cursor) + 1) * rowH;
    expect(list.scrollTop).toBe(bottom - list.clientHeight);
    await key(list, 'Home');
    expect(list.scrollTop).toBe(tops[0]);
  });
  const rowH0 = () => parseFloat(host.querySelector<HTMLElement>('.git-row')!.style.height) * 2;

  it('shows the changes as a tree of folders, collapsed together', async () => {
    await act(async () => button(t('git.viewTree'))!.click());
    expect(useSettings.getState().values['git.changesView']?.value).toBe('tree');
    const changes = section(t('git.group.changes'));
    expect([...changes.querySelectorAll('.git-dir-row')].map((r) => r.textContent)).toEqual(['notes', 'src']);
    expect(changes.querySelectorAll('.git-row:not(.git-dir-row)')).toHaveLength(3);
    // A folder stands for its files.
    await act(async () => button(t('git.stage'), rowOf(t('git.group.changes'), 'src'))!.click());
    await flush();
    expect(posts[0]).toEqual({ action: 'stage', body: { paths: ['src/a.ts'], repo: ROOT } });
    await act(async () => button(t('git.collapseAll'))!.click());
    expect(section(t('git.group.changes')).querySelectorAll('.git-row:not(.git-dir-row)')).toHaveLength(1);
  });

  it('stages the tracked changes apart from untracked files', async () => {
    await act(async () =>
      useSettings.setState((st) => ({ values: { ...st.values, 'git.untrackedChanges': { value: 'separate', source: 'global' } } })),
    );
    const untracked = section(t('git.group.untracked'));
    expect(untracked.querySelectorAll('.git-row')).toHaveLength(1);
    await act(async () => button(t('git.stageAll'), section(t('git.group.changes')))!.click());
    await flush();
    expect(posts[0]).toEqual({ action: 'stage', body: { all: true, tracked: true, repo: ROOT } });
    await act(async () => button(t('git.stageAll'), untracked)!.click());
    await flush();
    expect(posts[1]).toEqual({ action: 'stage', body: { paths: ['notes/todo.md'], repo: ROOT } });
  });

  // The branch opens a searchable list of branches, remote branches and
  // tags: one checks out, a name typed creates a branch.
  it('checks out branches from the branch picker', async () => {
    const rows = () => [...document.querySelectorAll<HTMLElement>('.picker-row')];
    const open = async () => {
      await act(async () => host.querySelector<HTMLButtonElement>('.git-branch-pick')!.click());
      await flush();
    };
    await open();
    expect([...document.querySelectorAll('.picker-group')].map((g) => g.textContent)).toEqual([
      t('git.pick.branches'),
      t('git.pick.remote', { remote: 'origin' }),
      t('git.pick.tags'),
    ]);
    expect(rows().find((r) => r.textContent?.startsWith('main'))?.textContent).toContain('origin/main ↑1');
    await act(async () =>
      rows()
        .find((r) => r.textContent?.startsWith('topic'))!
        .click(),
    );
    await flush();
    expect(posts[0]).toEqual({ action: 'checkout', body: { name: 'topic', repo: ROOT } });
    // A remote branch without a local one: a new branch that tracks it.
    await open();
    await act(async () =>
      rows()
        .find((r) => r.textContent?.startsWith('origin/feature'))!
        .click(),
    );
    await flush();
    expect(posts[1]).toEqual({ action: 'branchCreate', body: { name: 'feature', at: 'origin/feature', checkout: true, repo: ROOT } });
    // A tag: detached.
    await open();
    await act(async () =>
      rows()
        .find((r) => r.textContent?.startsWith('v1'))!
        .click(),
    );
    await flush();
    expect(posts[2]).toEqual({ action: 'checkout', body: { rev: 'v1', repo: ROOT } });
    // What is typed names a new branch.
    await open();
    const search = document.querySelector<HTMLInputElement>('.picker-search')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'new-thing');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () =>
      rows()
        .find((r) => r.textContent === t('git.pick.createNamed', { name: 'new-thing' }))!
        .click(),
    );
    await flush();
    expect(posts[3]).toEqual({ action: 'branchCreate', body: { name: 'new-thing', checkout: true, repo: ROOT } });
    // Delete Branch…: a branch other than the current one, after asking.
    await open();
    await act(async () =>
      rows()
        .find((r) => r.textContent === t('git.branch.deleteItem'))!
        .click(),
    );
    await flush();
    expect(rows().map((r) => r.textContent?.split(/\s|origin\/main/)[0])).not.toContain('main');
    await act(async () =>
      rows()
        .find((r) => r.textContent?.startsWith('topic'))!
        .click(),
    );
    await flush();
    await act(async () => (useDialog.getState().current as { resolve(ok: boolean): void }).resolve(true));
    await flush();
    expect(posts[4]).toEqual({ action: 'branchDelete', body: { name: 'topic', repo: ROOT } });
  });

  // Several remotes: the one to push to, fetch from or pull from is asked
  // (with its URL); with one, nothing is asked.
  describe('remotes', () => {
    const rows = () => [...document.querySelectorAll<HTMLElement>('.picker-row')];
    const choose = async (text: string) => {
      await flush();
      await act(async () =>
        rows()
          .find((r) => r.textContent?.startsWith(text))!
          .click(),
      );
      await flush();
    };
    beforeEach(async () => {
      remotes = ['origin', 'upstream'];
      await act(async () => button(t('git.refresh'))!.click());
      await flush();
    });

    it('asks which remote publishes a branch without an upstream', async () => {
      upstream = undefined;
      await act(async () => button(t('git.refresh'))!.click());
      await flush();
      await act(async () => button(t('git.publish'))!.click());
      await flush();
      expect(rows().map((r) => r.textContent)).toEqual([
        'originhttps://example.com/origin.git',
        'upstreamhttps://example.com/upstream.git',
      ]);
      await choose('upstream');
      expect(posts[0]).toEqual({ action: 'push', body: { remote: 'upstream', branch: 'main', setUpstream: true, repo: ROOT } });
    });

    it('fetches from and pulls from a remote chosen', async () => {
      await more(t('git.fetchFrom'));
      await choose('upstream');
      expect(posts[0]).toEqual({ action: 'fetch', body: { remote: 'upstream', prune: true, repo: ROOT } });
      await more(t('git.pullFrom'));
      await choose('origin');
      // The remote's branches, by their names there.
      expect(rows().map((r) => r.textContent?.split(/s|older/)[0])).toEqual(['main', 'feature']);
      await choose('feature');
      expect(posts[1]).toEqual({ action: 'pull', body: { remote: 'origin', branch: 'feature', repo: ROOT } });
    });

    it('lists the remotes with their URLs', async () => {
      await showTab('remotes');
      const list = host.querySelector<HTMLElement>('#git-panel-remotes')!;
      expect([...list.querySelectorAll('.git-remote')].map((r) => r.textContent)).toEqual([
        'originmainhttps://example.com/origin.git',
        'upstreamhttps://example.com/upstream.git',
      ]);
      await act(async () => button(t('git.graph.fetchRemote', { remote: 'upstream' }), list)!.click());
      await flush();
      expect(posts[0]).toEqual({ action: 'fetch', body: { remote: 'upstream', prune: true, repo: ROOT } });
    });
  });

  it('asks before a pull when told to', async () => {
    await act(async () =>
      useSettings.setState((st) => ({ values: { ...st.values, 'git.confirmSync': { value: true, source: 'global' } } })),
    );
    await more(t('git.pull'));
    const req = useDialog.getState().current as { kind: string; message: string; resolve(ok: boolean): void };
    expect(req.message).toBe(t('git.confirm.pull', { target: 'origin/main' }));
    await act(async () => req.resolve(true));
    await flush();
    expect(posts[0]).toEqual({ action: 'pull', body: { repo: ROOT } });
    useSettings.setState((st) => ({ values: { ...st.values, 'git.confirmSync': { value: false, source: 'global' } } }));
  });

  it('always asks before a force push, naming the remote branch, with Cancel first', async () => {
    await more(t('git.forcePush'));
    const req = useDialog.getState().current as { kind: string; title: string; danger?: boolean; resolve(ok: boolean): void };
    expect(req.title).toBe(t('git.confirm.forcePushTitle', { target: 'origin/main' }));
    expect(req.danger).toBe(true);
    await act(async () => req.resolve(false));
    await flush();
    expect(posts).toEqual([]);
    await more(t('git.forcePush'));
    await act(async () => (useDialog.getState().current as { resolve(ok: boolean): void }).resolve(true));
    await flush();
    expect(posts[0]).toEqual({ action: 'push', body: { forceWithLease: true, repo: ROOT } });
  });

  it('offers the graph’s commit menu on a commit of the history, and its files’ menu', async () => {
    await showTab('history');
    await flush();
    const commit = commitRows()[0];
    await act(async () => commit.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 1, clientY: 1 })));
    for (const l of [
      t('git.graph.checkout'),
      t('git.graph.cherryPick'),
      t('git.graph.revert'),
      t('git.graph.copyHash'),
      t('git.graph.showInGraph'),
    ])
      expect(menuItem(l)).toBeDefined();
    useMenu.setState({ menu: undefined });
    await act(async () => commit.click());
    await flush();
    const file = fileRows()[0];
    await act(async () => file.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 1, clientY: 1 })));
    expect(menuItem(t('git.openDiff'))).toBeDefined();
  });

  it('asks before aborting a merge, naming what is lost', async () => {
    // Through the hub's answer: a repository in the middle of a merge.
    await act(async () =>
      useGit.setState((s) => {
        const k = Object.keys(s.repos)[0];
        const r = s.repos[k];
        return { repos: { ...s.repos, [k]: { ...r, status: { ...r.status!, state: 'merge' } } } };
      }),
    );
    await flush();
    await act(async () => button(t('git.abort'))!.click());
    const req = useDialog.getState().current as { message: string; danger?: boolean; resolve(ok: boolean): void };
    expect(req.message).toBe(t('git.abort.merge'));
    expect(req.danger).toBe(true);
    await act(async () => req.resolve(false));
    await flush();
    expect(posts.filter((p) => p.action === 'abort')).toEqual([]);
    await act(async () => button(t('git.abort'))!.click());
    await act(async () => (useDialog.getState().current as { resolve(ok: boolean): void }).resolve(true));
    await flush();
    expect(posts.find((p) => p.action === 'abort')).toEqual({ action: 'abort', body: { op: 'merge', repo: ROOT } });
  });

  it('fetches every remote now and then when told to, pausing while hidden and resuming when visible', async () => {
    await act(async () => root.unmount());
    useSettings.setState((st) => ({ values: { ...st.values, 'git.autoFetch': { value: 1, source: 'global' } } }));
    const setVis = (hidden: boolean) =>
      act(async () => {
        Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
        Object.defineProperty(document, 'visibilityState', { value: hidden ? 'hidden' : 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
    vi.useFakeTimers();
    try {
      root = createRoot(host);
      await act(async () => root.render(inPanel(GitPanel)));
      await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
      expect(posts).toEqual([]);
      await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
      expect(posts).toEqual([{ action: 'fetch', body: { all: true, prune: true, repo: ROOT } }]);

      // Hide page: pauses autoFetch (and watch timers) cleanly -> zero fetches while hidden.
      await setVis(true);
      expect(vi.getTimerCount()).toBe(0);
      await act(async () => void (await vi.advanceTimersByTimeAsync(5 * 60_000)));
      expect(posts).toHaveLength(1);

      // Show page: resumes autoFetch cleanly on its 1-minute cadence.
      await setVis(false);
      await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
      expect(posts).toHaveLength(2);
    } finally {
      await setVis(false);
      vi.useRealTimers();
      await act(async () => useSettings.setState((st) => ({ values: { ...st.values, 'git.autoFetch': { value: 0, source: 'global' } } })));
    }
  });

  it('shows nested repositories in the picker and switches from submodule rows', async () => {
    const SUB = `${ROOT}/libs/sub`;
    nested = [SUB];
    status = [...files.slice(0, 1), { path: 'libs/sub', x: '.', y: 'M', kind: 'changed', submodule: true }];
    await act(async () => button(t('git.refresh'))!.click());
    await flush();
    expect(repoPick()).not.toBeNull();
    // Submodule row offers Open Repository instead of Open File.
    const subRow = rowOf(t('git.group.changes'), 'sub');
    expect(button(t('git.openFile'), subRow)).toBeUndefined();
    expect(button(t('git.openRepo'), subRow)).toBeDefined();
    await act(async () => button(t('git.openRepo'), subRow)!.click());
    await flush();
    expect(shownRepo(host)).toBe('sub');
    expect(host.querySelector('.git-branch')!.textContent).toContain('sub-branch');
    // Staging acts against the selected nested repository.
    await act(async () => button(t('git.stage'), rowOf(t('git.group.changes'), 'sub.txt'))!.click());
    await flush();
    expect(posts[0]).toEqual({ action: 'stage', body: { paths: ['sub.txt'], repo: SUB } });
    // Picker switches back to parent repository.
    await act(async () => repoPick().click());
    const parentRow = [...document.querySelectorAll<HTMLElement>('.picker-row')].find((r) => r.textContent?.startsWith('repo'))!;
    await act(async () => parentRow.click());
    await flush();
    expect(shownRepo(host)).toBe('repo');
    // Keyboard Space on submodule row does not open a diff; Enter opens the submodule repository.
    const list = host.querySelector<HTMLElement>('.git-groups')!;
    await act(async () => rowOf(t('git.group.changes'), 'sub').click());
    await key(list, ' ');
    await flush();
    expect(shownRepo(host)).toBe('repo');
    await key(list, 'Enter');
    await flush();
    expect(shownRepo(host)).toBe('sub');
  });

  it('says the search for nested repositories stopped early, without a count when it found none', async () => {
    nestedTruncated = true;
    await act(async () => button(t('git.refresh'))!.click());
    await flush();
    expect(host.querySelector('.git-cut')!.textContent).toBe(t('git.reposTruncatedNone'));
    nested = [`${ROOT}/libs/sub`];
    await act(async () => button(t('git.refresh'))!.click());
    await flush();
    expect(host.querySelector('.git-cut')!.textContent).toBe(t('git.reposTruncated', { n: 1 }));
  });

  it("puts an AI commit action's button in the one-line commit row and its notes below it", async () => {
    let off = () => {};
    await act(async () => {
      off = registerGitAiHooks({
        commitAction: ({ layout }) =>
          layout!(
            createElement('button', { type: 'button', className: 'fake-ai' }, 'AI'),
            createElement('div', { className: 'fake-note' }, 'note'),
          ),
      });
    });
    try {
      await flush();
      const row = host.querySelector<HTMLElement>('.git-commit-row')!;
      expect(row.querySelector('.fake-ai')).not.toBeNull();
      expect(row.querySelector('.fake-note')).toBeNull();
      // The note follows the row in the commit box, the commit button last in the row.
      expect(row.nextElementSibling?.className).toBe('fake-note');
      expect(row.lastElementChild?.className).toBe('primary');
    } finally {
      await act(async () => off());
    }
  });

  describe('amend commit message prefill', () => {
    const box = () => host.querySelector<HTMLTextAreaElement>('.git-message')!;
    const amend = () => host.querySelector<HTMLInputElement>('.git-amend input')!;
    const type = (text: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(), text);
        box().dispatchEvent(new Event('input', { bubbles: true }));
      });
    const commitResp = (hash: string, message: string) =>
      new Response(
        JSON.stringify({
          base: '',
          target: hash,
          files: [],
          commit: {
            hash,
            parents: [],
            author: 'A',
            email: 'a@x',
            date: 1,
            committer: 'A',
            committerEmail: 'a@x',
            commitDate: 1,
            subject: message.split('\n')[0],
            message,
          },
        }),
      );

    it('prefills HEAD’s full message when empty and restores the prior draft when unchecked untouched', async () => {
      const full = 'Fix parser\n\nHandle empty lines cleanly.';
      showImpl = async (q) => {
        expect(q.get('rev')).toBe('h1');
        expect(q.get('noFiles')).toBe('1');
        return commitResp('h1', full);
      };
      await act(async () => amend().click());
      await flush();
      expect(amend().checked).toBe(true);
      expect(box().value).toBe(full);
      // Unchecking without editing restores the empty box.
      await act(async () => amend().click());
      expect(amend().checked).toBe(false);
      expect(box().value).toBe('');
    });

    it('preserves user edits when unchecking Amend after prefill', async () => {
      showImpl = async () => commitResp('h1', 'Original subject\n\nBody');
      await act(async () => amend().click());
      await flush();
      expect(box().value).toBe('Original subject\n\nBody');
      await type('Edited subject\n\nBody');
      await act(async () => amend().click());
      expect(amend().checked).toBe(false);
      expect(box().value).toBe('Edited subject\n\nBody');
    });

    it('does not clobber already-typed text when checking Amend', async () => {
      showImpl = async () => commitResp('h1', 'HEAD message');
      await type('My unsaved draft');
      await act(async () => amend().click());
      await flush();
      expect(box().value).toBe('My unsaved draft');
      expect(shows).toHaveLength(0);
      await act(async () => amend().click());
      expect(box().value).toBe('My unsaved draft');
    });

    it('ignores a late prefill if the user starts typing or unchecks Amend first', async () => {
      let resolveShow!: (r: Response) => void;
      showImpl = () => new Promise<Response>((r) => (resolveShow = r));
      await act(async () => amend().click());
      await type('Typed while loading');
      await act(async () => resolveShow(commitResp('h1', 'Late HEAD message')));
      await flush();
      expect(box().value).toBe('Typed while loading');

      // Also when Amend is unchecked before the fetch resolves.
      await act(async () => amend().click());
      await type('');
      let resolveShow2!: (r: Response) => void;
      showImpl = () => new Promise<Response>((r) => (resolveShow2 = r));
      await act(async () => amend().click());
      await act(async () => amend().click());
      await act(async () => resolveShow2(commitResp('h1', 'Late HEAD message')));
      await flush();
      expect(amend().checked).toBe(false);
      expect(box().value).toBe('');
    });

    it('skips prefill on an unborn repository without HEAD', async () => {
      head = undefined;
      await act(async () => button(t('git.refresh'))!.click());
      await flush();
      shows.length = 0;
      await act(async () => amend().click());
      await flush();
      expect(amend().checked).toBe(true);
      expect(box().value).toBe('');
      expect(shows).toHaveLength(0);
    });

    it('refreshes untouched prefill when HEAD moves, and restores across remounts', async () => {
      showImpl = async (q) => commitResp(q.get('rev')!, q.get('rev') === 'h2' ? 'Second commit' : 'First commit');
      await act(async () => amend().click());
      await flush();
      expect(box().value).toBe('First commit');

      // HEAD moves while Amend is checked and untouched -> refreshes to h2.
      head = 'h2';
      await act(async () => button(t('git.refresh'))!.click());
      await flush();
      expect(box().value).toBe('Second commit');

      // Remount keeps both the prefill and the ability to restore when unchecked.
      await act(async () => root.unmount());
      root = createRoot(host);
      await act(async () => root.render(inPanel(GitPanel)));
      await flush();
      expect(amend().checked).toBe(true);
      expect(box().value).toBe('Second commit');
      await act(async () => amend().click());
      expect(box().value).toBe('');
    });

    it('aborts in-flight amend prefill on uncheck/unmount, retries after remount, and avoids spurious show after commit', async () => {
      const signals: Array<AbortSignal | undefined> = [];
      showImpl = (_q, signal) => {
        signals.push(signal);
        return new Promise<Response>((_res, rej) => {
          signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')), { once: true });
        });
      };
      // Unchecking Amend aborts the in-flight show fetch.
      await act(async () => amend().click());
      expect(signals).toHaveLength(1);
      expect(signals[0]?.aborted).toBe(false);
      await act(async () => amend().click());
      expect(signals[0]?.aborted).toBe(true);

      // Unmounting mid-flight aborts the fetch, and remounting retries prefill automatically.
      await act(async () => amend().click());
      expect(signals).toHaveLength(2);
      expect(signals[1]?.aborted).toBe(false);
      await act(async () => root.unmount());
      expect(signals[1]?.aborted).toBe(true);

      showImpl = async (q) => commitResp(q.get('rev')!, 'Recovered amend message');
      root = createRoot(host);
      await act(async () => root.render(inPanel(GitPanel)));
      await flush();
      expect(amend().checked).toBe(true);
      expect(box().value).toBe('Recovered amend message');

      // Committing the unchanged amend clears amendPrefill before POST so new HEAD does not fire a spurious show.
      shows.length = 0;
      postImpl = async (action) => {
        if (action === 'commit') head = 'h2';
        return new Response('{}');
      };
      await act(async () => host.querySelector<HTMLButtonElement>('.git-commit button.primary')!.click());
      await flush();
      expect(amend().checked).toBe(false);
      expect(shows).toHaveLength(0);
    });
  });

  describe('smooth staging, unstaging and discarding without view jumps', () => {
    it('updates rows optimistically on stage, unstage and discard without busy banner or button flash', async () => {
      let releasePost!: () => void;
      postImpl = async () => {
        await new Promise<void>((r) => (releasePost = r));
        return new Response('{}');
      };
      const logsBefore = logs.length;

      // Stage old.txt: immediately moves to Staged Changes before POST finishes.
      const oldRow = rowOf(t('git.group.changes'), 'old.txt');
      await act(async () => button(t('git.stage'), oldRow)!.click());
      expect(section(t('git.group.staged')).textContent).toContain('old.txt');
      expect(section(t('git.group.changes')).textContent).not.toContain('old.txt');
      // No layout-shifting busy banner and no disabled flash on Commit / Sync.
      expect(host.querySelector('.git-busy')).toBeNull();
      expect(button(t('git.commit.button'))!.disabled).toBe(false);
      expect(host.querySelector<HTMLButtonElement>('.git-sync')!.disabled).toBe(false);
      status = [files[0], files[1], { path: 'old.txt', x: 'D', y: '.', kind: 'changed' }, files[3]];
      await act(async () => releasePost());
      await flush();
      expect(section(t('git.group.staged')).textContent).toContain('old.txt');
      // Staging must not trigger unnecessary history reloads.
      expect(logs.length).toBe(logsBefore);

      // Unstage src/new.ts: immediately moves to Changes before POST finishes.
      const newRow = rowOf(t('git.group.staged'), 'new.ts');
      await act(async () => button(t('git.unstage'), newRow)!.click());
      expect(section(t('git.group.staged')).textContent).not.toContain('new.ts');
      expect(section(t('git.group.changes')).textContent).toContain('new.ts');
      expect(host.querySelector('.git-busy')).toBeNull();
      status = [
        files[0],
        { path: 'src/new.ts', x: '?', y: '?', kind: 'untracked' },
        { path: 'old.txt', x: 'D', y: '.', kind: 'changed' },
        files[3],
      ];
      await act(async () => releasePost());
      await flush();
      expect(section(t('git.group.changes')).textContent).toContain('new.ts');

      // Discard notes/todo.md: immediately removed after confirm, before POST finishes.
      const todoRow = rowOf(t('git.group.changes'), 'todo.md');
      await act(async () => button(t('git.discard'), todoRow)!.click());
      const req = useDialog.getState().current as { resolve(ok: boolean): void };
      await act(async () => req.resolve(true));
      expect(section(t('git.group.changes')).textContent).not.toContain('todo.md');
      expect(host.querySelector('.git-busy')).toBeNull();
      status = status.filter((f) => f.path !== 'notes/todo.md');
      await act(async () => releasePost());
      await flush();
      expect(section(t('git.group.changes')).textContent).not.toContain('todo.md');
    });

    it('reconciles back cleanly if stage fails on the machine', async () => {
      postImpl = async () => new Response(JSON.stringify({ error: 'git_failed', message: 'git_failed: locked' }), { status: 400 });
      await act(async () => button(t('git.stage'), rowOf(t('git.group.changes'), 'old.txt'))!.click());
      await flush();
      // Server status still has old.txt unstaged, so the optimistic move rolled back.
      expect(section(t('git.group.changes')).textContent).toContain('old.txt');
      expect(section(t('git.group.staged')).textContent).not.toContain('old.txt');
    });

    it('serializes rapid consecutive stage clicks and reconciles once', async () => {
      const resolvers: Array<() => void> = [];
      const order: string[] = [];
      postImpl = async (_action, body) => {
        order.push(`start:${String((body.paths as string[])[0])}`);
        await new Promise<void>((r) => resolvers.push(r));
        order.push(`end:${String((body.paths as string[])[0])}`);
        return new Response('{}');
      };
      await act(async () => button(t('git.stage'), rowOf(t('git.group.changes'), 'old.txt'))!.click());
      await act(async () => button(t('git.stage'), rowOf(t('git.group.changes'), 'todo.md'))!.click());
      // Both rows moved optimistically right away, while only the first POST started.
      expect(section(t('git.group.staged')).textContent).toContain('old.txt');
      expect(section(t('git.group.staged')).textContent).toContain('todo.md');
      expect(order).toEqual(['start:old.txt']);
      status = [
        files[0],
        files[1],
        { path: 'old.txt', x: 'D', y: '.', kind: 'changed' },
        { path: 'notes/todo.md', x: 'A', y: '.', kind: 'changed' },
      ];
      await act(async () => resolvers.shift()!());
      await flush();
      expect(order).toEqual(['start:old.txt', 'end:old.txt', 'start:notes/todo.md']);
      await act(async () => resolvers.shift()!());
      await flush();
      expect(order).toEqual(['start:old.txt', 'end:old.txt', 'start:notes/todo.md', 'end:notes/todo.md']);
      expect(section(t('git.group.staged')).textContent).toContain('old.txt');
      expect(section(t('git.group.staged')).textContent).toContain('todo.md');
    });

    it('anchors scroll position and preserves list focus when staging grows Staged Changes above a scrolled Changes section', async () => {
      // Simulate realistic section geometry: Staged grows from 72px to 96px when old.txt is staged.
      const groupsEl = host.querySelector<HTMLElement>('.git-groups')!;
      let stagedHeight = 72;
      const attachGeometry = () => {
        const stagedSec = host.querySelector<HTMLElement>('.git-section-staged');
        const changesSec = host.querySelector<HTMLElement>('.git-section-changes');
        if (stagedSec) {
          Object.defineProperty(stagedSec, 'offsetTop', { configurable: true, get: () => 0 });
          Object.defineProperty(stagedSec, 'offsetHeight', { configurable: true, get: () => stagedHeight });
        }
        if (changesSec) {
          Object.defineProperty(changesSec, 'offsetTop', { configurable: true, get: () => stagedHeight });
          Object.defineProperty(changesSec, 'offsetHeight', { configurable: true, get: () => 240 });
        }
      };
      attachGeometry();
      // Trigger a layout measurement pass at scrollTop = 120.
      groupsEl.scrollTop = 120;
      await act(async () => void groupsEl.dispatchEvent(new Event('scroll')));

      let releasePost!: () => void;
      postImpl = async () => {
        await new Promise<void>((r) => (releasePost = r));
        return new Response('{}');
      };

      const stageBtn = button(t('git.stage'), rowOf(t('git.group.changes'), 'old.txt'))!;
      // Focus shows its tooltip (the kit's): inside act.
      act(() => stageBtn.focus());
      expect(document.activeElement).toBe(stageBtn);
      // Staged Changes grows by +24px as old.txt moves into it.
      stagedHeight = 96;
      await act(async () => stageBtn.click());
      // scrollTop shifted by +24px (120 -> 144) so Changes stays visually stationary.
      expect(groupsEl.scrollTop).toBe(144);
      // Focus was preserved on the list rather than dropping to document.body.
      expect(document.activeElement).toBe(groupsEl);

      status = [files[0], files[1], { path: 'old.txt', x: 'D', y: '.', kind: 'changed' }, files[3]];
      await act(async () => releasePost());
      await flush();
      expect(groupsEl.scrollTop).toBe(144);
    });

    it('shows that a non-inline action runs in the panel header, beside its actions', async () => {
      let releasePost!: () => void;
      postImpl = async () => {
        await new Promise<void>((r) => (releasePost = r));
        return new Response('{}');
      };
      await more(t('git.pull'));
      const busyEl = host.querySelector('.git-busy');
      expect(busyEl).not.toBeNull();
      expect(busyEl!.closest('[data-panel-header]')).not.toBeNull();
      expect(busyEl!.getAttribute('aria-label')).toMatch(/…$/);
      await act(async () => releasePost());
      await flush();
      expect(host.querySelector('.git-busy')).toBeNull();
    });

    it('sets scroll anchor only after discard confirmation so background status updates during the dialog do not consume it', async () => {
      const groupsEl = host.querySelector<HTMLElement>('.git-groups')!;
      let stagedHeight = 72;
      const attachGeometry = () => {
        const stagedSec = host.querySelector<HTMLElement>('.git-section-staged');
        const changesSec = host.querySelector<HTMLElement>('.git-section-changes');
        if (stagedSec) {
          Object.defineProperty(stagedSec, 'offsetTop', { configurable: true, get: () => 0 });
          Object.defineProperty(stagedSec, 'offsetHeight', { configurable: true, get: () => stagedHeight });
        }
        if (changesSec) {
          Object.defineProperty(changesSec, 'offsetTop', { configurable: true, get: () => stagedHeight });
          Object.defineProperty(changesSec, 'offsetHeight', { configurable: true, get: () => 240 });
        }
      };
      attachGeometry();
      groupsEl.scrollTop = 120;
      await act(async () => void groupsEl.dispatchEvent(new Event('scroll')));

      const todoRow = rowOf(t('git.group.changes'), 'todo.md');
      await act(async () => button(t('git.discard'), todoRow)!.click());
      const req = useDialog.getState().current as { resolve(ok: boolean): void };
      expect(req).toBeDefined();
      // Background refresh arrives while confirmation dialog is open: must NOT consume anchor.
      await act(async () => button(t('git.refresh'))!.click());
      await flush();
      expect(groupsEl.scrollTop).toBe(120);
      // Confirming discard now anchors scroll when geometry shifts.
      stagedHeight = 96;
      status = status.filter((f) => f.path !== 'notes/todo.md');
      await act(async () => req.resolve(true));
      await flush();
      expect(groupsEl.scrollTop).toBe(144);
    });
  });

  it('opens an interactive +N ref-badge overflow menu in History to act on crowded commit refs', async () => {
    logImpl = async () =>
      new Response(
        JSON.stringify({
          commits: [commit('h1')],
          more: false,
          refs: [
            { name: 'refs/heads/main', hash: 'h1' },
            { name: 'refs/heads/release', hash: 'h1' },
            { name: 'refs/heads/hotfix', hash: 'h1' },
            { name: 'refs/tags/v2.0', hash: 'h1' },
          ],
        }),
      );
    await act(async () => root.unmount());
    writePersistent(GIT_TAB_KEY, 'history');
    root = createRoot(host);
    await act(async () => root.render(inPanel(GitPanel)));
    await flush();

    const moreBtn = history().querySelector<HTMLButtonElement>('.git-ref-more')!;
    expect(moreBtn).not.toBeNull();
    expect(moreBtn.textContent).toBe('+2');

    await act(async () => moreBtn.click());
    const entries = (useMenu.getState().menu?.entries ?? []).filter(isItem);
    expect(entries.map((e) => e.label)).toEqual(['main', 'release', 'hotfix', 'v2.0']);
    // Check out an overflowed local branch directly from its submenu.
    const hotfixActions = (entries[2].submenu ?? []).filter(isItem);
    await act(async () => hotfixActions.find((a) => a.label === t('git.graph.checkoutBranch', { branch: 'hotfix' }))!.run!());
    await flush();
    expect(posts[0]).toEqual({ action: 'checkout', body: { name: 'hotfix', repo: ROOT } });
  });

  it('surfaces external sibling worktrees in the repo picker and displays the worktree badge when switched', async () => {
    const SIB = '/home/u/repo-side';
    worktrees = [
      { path: ROOT, branch: 'main', head: 'h1', main: true },
      { path: SIB, branch: 'side', head: 'h1' },
    ];
    await act(async () => button(t('git.refresh'))!.click());
    await flush();

    // Repo picker is visible with the external sibling worktree grouped under Worktrees.
    const pickerBtn = repoPick();
    expect(pickerBtn).not.toBeNull();
    expect(host.querySelector('[data-worktree]')).toBeNull();

    await act(async () => pickerBtn.click());
    expect([...document.querySelectorAll('.picker-group')].map((g) => g.textContent)).toContain(t('git.repos.worktrees'));
    const sibRow = [...document.querySelectorAll<HTMLElement>('.picker-row')].find((r) => r.textContent?.includes('repo-side'))!;
    expect(sibRow.textContent).toContain('side');
    await act(async () => sibRow.click());
    await flush();

    expect(shownRepo(host)).toBe('repo-side');
    expect(host.querySelector('[data-worktree]')!.textContent).toBe(t('git.worktree.badge'));
  });

  it('discards selected unstaged changes on Delete key after confirming, but ignores staged rows', async () => {
    const groupsEl = host.querySelector<HTMLElement>('.git-groups')!;
    const unstagedRow = section(t('git.group.changes')).querySelector<HTMLElement>('.git-row')!;
    await act(async () => unstagedRow.click());
    await act(async () => groupsEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true })));
    const req = useDialog.getState().current as { title: string; resolve(ok: boolean): void } | undefined;
    expect(req?.title).toBe(t('git.discard.title'));
    await act(async () => req!.resolve(true));
    useDialog.setState({ current: undefined });
    await flush();
    expect(posts.some((p) => p.action === 'discard')).toBe(true);

    // Staged rows are not discarded by Delete key.
    posts.length = 0;
    const stagedRow = section(t('git.group.staged')).querySelector<HTMLElement>('.git-row')!;
    await act(async () => stagedRow.click());
    await act(async () => groupsEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true })));
    expect(useDialog.getState().current).toBeUndefined();
    expect(posts).toEqual([]);
  });

  // The kit's parts (docs/features/31-git.md): names asked in a quick
  // input, not a dialog; the selection mode; the scope row's pin.
  describe('on the kit', () => {
    const field = () => document.querySelector<HTMLInputElement>('.ui-quick-input-field');
    const typeIn = async (text: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field()!, text);
        field()!.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    const enter = () =>
      act(async () => void field()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    afterEach(async () => {
      if (field()) await act(async () => void field()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
      await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
      resetOverlays();
    });

    it('asks a new branch’s name in a quick input, checked as typed, and creates it checked out', async () => {
      await act(async () => button(t('git.branch.create'), host.querySelector('[data-panel-header]')!)!.click());
      expect(field()).not.toBeNull();
      expect(document.querySelector('.ui-quick-input')!.getAttribute('aria-label')).toBe(t('git.quick.branch'));
      await typeIn('bad name');
      expect(field()!.getAttribute('aria-invalid')).toBe('true');
      await enter();
      expect(posts).toEqual([]);
      await typeIn('feature/x');
      await enter();
      await flush();
      expect(posts[0]).toEqual({ action: 'branchCreate', body: { name: 'feature/x', checkout: true, repo: ROOT } });
      expect(useDialog.getState().current).toBeUndefined();
    });

    it('creates a branch without checking it out from the menu', async () => {
      await more(t('git.branch.createStay'));
      expect(document.querySelector('.ui-quick-input')!.getAttribute('aria-label')).toBe(t('git.quick.branchStay'));
      await typeIn('later');
      await enter();
      await flush();
      expect(posts[0]).toEqual({ action: 'branchCreate', body: { name: 'later', checkout: false, repo: ROOT } });
    });

    it('renames, tags (with an optional message) and stashes through quick inputs', async () => {
      await more(t('git.branch.rename'));
      expect(field()!.value).toBe('main');
      await typeIn('trunk');
      await enter();
      await flush();
      expect(posts[0]).toEqual({ action: 'branchRename', body: { name: 'main', to: 'trunk', repo: ROOT } });

      await act(async () => void createTag('m', ROOT, 'h1'));
      await typeIn('v2');
      await enter();
      await flush();
      // An empty message: a lightweight tag.
      expect(document.querySelector('.ui-quick-input')!.getAttribute('aria-label')).toBe(t('git.quick.tagMessage', { tag: 'v2' }));
      await enter();
      await flush();
      expect(posts[1]).toEqual({ action: 'tagCreate', body: { name: 'v2', at: 'h1', message: '', repo: ROOT } });

      await more(t('git.stash.pushTracked'));
      await typeIn('wip');
      await enter();
      await flush();
      expect(posts[2]).toEqual({ action: 'stashPush', body: { message: 'wip', includeUntracked: false, repo: ROOT } });
      // On the Stashes tab, "+" stashes, untracked files too.
      await showTab('stashes');
      await act(async () => button(t('git.stash.push'), host.querySelector('[data-panel-header]')!)!.click());
      await enter();
      await flush();
      expect(posts[3]).toEqual({ action: 'stashPush', body: { message: '', includeUntracked: true, repo: ROOT } });
    });

    // The names asked are the Git commands' (commands.ts): the panel's
    // menu offers them on its repository, the palette and keys run them on
    // the panel's, else the focused pane's, asking at the top of the window.
    it('offers the Git commands in its menu, named for the panel, with their reasons', async () => {
      await act(async () => host.querySelector<HTMLButtonElement>('[data-panel-header] [data-action-more]')!.click());
      for (const label of ['git.branch.create', 'git.branch.createStay', 'git.branch.rename', 'git.tag.create', 'git.stash.push'] as const)
        expect(menuItemOf(t(label))?.disabled, label).toBe(false);
      await act(async () => useMenu.setState({ menu: undefined }));
      // A detached HEAD has no branch to rename: its item says so.
      act(() =>
        useGit.setState((g) => {
          const k = repoKey('m', ROOT);
          return { repos: { ...g.repos, [k]: { ...g.repos[k], status: { ...g.repos[k]!.status!, branch: undefined } } } };
        }),
      );
      const repo = [{ kind: 'repo' as const, m: 'm', repo: ROOT }];
      expect(commandEnabled('git.branch.rename', repo)).toBe(false);
      expect(commandDisabledReason('git.branch.rename', repo)).toEqual({ text: t('git.reason.noBranch') });
      // View only: none runs, and each says why.
      act(() => useStore.getState().setViewOnly(true));
      expect(commandEnabled('git.branch.create', repo)).toBe(false);
      expect(commandDisabledReason('git.stash.push', repo)).toBe('viewOnly');
      expect(commandEnabled('git.tag.create')).toBe(false);
    });

    it('runs them from the palette on the panel’s repository, asking in the palette’s place', async () => {
      const at = document.createElement('div');
      document.body.append(at);
      const palette = createRoot(at);
      await act(async () => palette.render(createElement(Palette)));
      try {
        await act(async () => useStore.getState().setPalette('commands'));
        await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
        const input = at.querySelector<HTMLInputElement>('.palette input')!;
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, commandLabel('git.tag.create'));
          input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        expect(at.querySelector('.palette-item.sel')?.textContent).toContain(t('command.git.tag.create'));
        await act(async () => void input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
        await flush();
        // The palette gone, the quick input where it was, with the keyboard.
        expect(at.querySelector('.palette')).toBeNull();
        expect(document.querySelector('.ui-quick-input')!.hasAttribute('data-centered')).toBe(true);
        expect(document.querySelector('.ui-quick-input')!.getAttribute('aria-label')).toBe(t('git.quick.tag', { commit: 'HEAD' }));
        expect(document.activeElement).toBe(field());
        await typeIn('v3');
        await enter();
        await flush();
        await enter();
        await flush();
        expect(posts).toEqual([{ action: 'tagCreate', body: { name: 'v3', message: '', repo: ROOT } }]);
      } finally {
        await act(async () => palette.unmount());
        at.remove();
      }
    });

    it('runs them on the focused pane’s repository when no panel shows one', async () => {
      await act(async () => root.render(null));
      await act(async () => runCommand('git.stash.pushTracked'));
      await flush();
      expect(document.querySelector('.ui-quick-input')!.getAttribute('aria-label')).toBe(t('git.quick.stashTracked'));
      await enter();
      await flush();
      expect(posts).toEqual([{ action: 'stashPush', body: { message: '', includeUntracked: false, repo: ROOT } }]);
    });

    it('checks changes in the selection mode without opening them, its bar acting on each group’s own', async () => {
      const select = () => host.querySelector<HTMLButtonElement>('[data-panel-header] [data-select-toggle]')!;
      await act(async () => select().click());
      expect(select().getAttribute('aria-pressed')).toBe('true');
      // The tabs' row gives way to the selection bar.
      expect(host.querySelector('[role="tablist"]')).toBeNull();
      await act(async () => rowOf(t('git.group.staged'), 'new.ts').click());
      await act(async () => rowOf(t('git.group.changes'), 'old.txt').click());
      await act(async () => rowOf(t('git.group.changes'), 'todo.md').click());
      await flush();
      expect(useMenu.getState().menu).toBeUndefined();
      expect(rowOf(t('git.group.changes'), 'old.txt').querySelector('.tree-check')!.getAttribute('data-check')).toBe('on');
      const bar = host.querySelector<HTMLElement>('.git-panel .ui-selection-bar')!;
      expect(bar.textContent).toContain(t('ui.selection.count', { n: 3 }));
      await act(async () => button(t('git.batch.stage', { n: 2 }), bar)!.click());
      await flush();
      expect(posts[0]).toEqual({ action: 'stage', body: { paths: ['notes/todo.md', 'old.txt'], repo: ROOT } });
      // Discard asks once, for the rows it applies to.
      await act(async () => select().click());
      await act(async () => select().click());
      await act(async () => rowOf(t('git.group.changes'), 'a.ts').click());
      await act(async () => button(t('git.batch.discard', { n: 1 }), host.querySelector('.git-panel .ui-selection-bar')!)!.click());
      expect(useDialog.getState().current?.kind).toBe('confirm');
      await act(async () => (useDialog.getState().current as { resolve(ok: boolean): void }).resolve(false));
      // Escape ends the mode, nothing checked.
      const list = host.querySelector<HTMLElement>('.git-groups')!;
      await key(list, 'Escape');
      expect(select().getAttribute('aria-pressed')).toBe('false');
      expect(host.querySelectorAll('.git-row.selected')).toHaveLength(0);
    });

    it('keeps the commit box on one line, pull and push beside the branch and in its "⋯", the scope row pinning a repository', async () => {
      expect(host.querySelector('.git-commit-row')!.getAttribute('style')).toBeNull();
      const branchRow = host.querySelector<HTMLElement>('.git-branch')!;
      await act(async () => button(t('git.pull'), branchRow)!.click());
      await flush();
      expect(posts[0]).toEqual({ action: 'pull', body: { repo: ROOT } });
      await act(async () => button(t('git.push'), branchRow)!.click());
      await flush();
      expect(posts[1]).toEqual({ action: 'push', body: { repo: ROOT } });
      await more(t('git.push'));
      await flush();
      expect(posts[2]).toEqual({ action: 'push', body: { repo: ROOT } });
      // The empty space's menu is the panel's.
      await act(async () =>
        host.querySelector<HTMLElement>('.git-groups')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })),
      );
      expect(menuItemOf(t('git.fetch'))).toBeDefined();
      useMenu.setState({ menu: undefined });
      // Following, then pinned to the repository chosen, then following again.
      expect(repoPick().textContent).toBe('repo');
      await act(async () => repoPick().click());
      await act(async () => document.querySelector<HTMLElement>(`.picker-row[data-value="${ROOT}"]`)!.click());
      expect(useStore.getState().panelScopes['git#sidebar']).toEqual({ m: 'm', repo: ROOT });
      await act(async () => repoPick().click());
      await act(async () => document.querySelector<HTMLElement>('.picker-row[data-value=":follow"]')!.click());
      expect(useStore.getState().panelScopes['git#sidebar']).toBeUndefined();
    });

    it('selects commits of the history and copies their hashes', async () => {
      const clipboard = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: clipboard }, configurable: true });
      await showTab('history');
      await flush();
      const select = () => host.querySelector<HTMLButtonElement>('[data-panel-header] [data-select-toggle]')!;
      await act(async () => select().click());
      for (const r of commitRows()) await act(async () => r.click());
      const bar = history().querySelector<HTMLElement>('.ui-selection-bar')!;
      expect(bar.textContent).toContain(t('ui.selection.count', { n: 2 }));
      await act(async () => button(t('git.history.copyHashes', { n: 2 }), bar)!.click());
      expect(clipboard).toHaveBeenCalledWith('h1\nh0');
      // No commit opened meanwhile.
      expect(fileRows()).toHaveLength(0);
      // The empty space's menu: the graph and what the list shows.
      await act(async () =>
        history()
          .querySelector('[data-collection-rows]')!
          .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 1, clientY: 1 })),
      );
      expect(menuItemOf(t('git.openGraph'))).toBeDefined();
      await act(async () => menuItemOf(t('git.history.remotesTitle'))!.run!());
      expect(localStorage.getItem(HISTORY_REMOTES_KEY)).toBe('false');
    });

    it('offers git.stage and git.unstage as commands on gitChange targets and on the focused diff pane', async () => {
      const unstaged: GitChangeRef[] = [
        { kind: 'gitChange', m: 'm', repo: ROOT, path: 'src/a.ts', staged: false },
        { kind: 'gitChange', m: 'm', repo: ROOT, path: 'old.txt', staged: false },
      ];
      const staged: GitChangeRef[] = [{ kind: 'gitChange', m: 'm', repo: ROOT, path: 'renamed.txt', staged: true }];
      expect(commandsFor(unstaged)).toEqual(expect.arrayContaining(['git.stage', 'git.unstage']));
      expect(commandLabel('git.stage', unstaged)).toBe(t('git.stageMany', { n: 2 }));
      expect(commandLabel('git.unstage', staged)).toBe(t('command.git.unstage'));
      expect(commandEnabled('git.stage', unstaged)).toBe(true);
      expect(commandEnabled('git.unstage', unstaged)).toBe(false);
      expect(commandDisabledReason('git.unstage', unstaged)).toEqual({ text: t('git.reason.notStaged') });
      expect(commandEnabled('git.unstage', staged)).toBe(true);
      expect(commandEnabled('git.stage', staged)).toBe(false);
      expect(commandDisabledReason('git.stage', staged)).toEqual({ text: t('git.reason.alreadyStaged') });

      await act(async () => runCommand('git.stage', unstaged));
      await flush();
      expect(posts[0]).toEqual({ action: 'stage', body: { paths: ['src/a.ts', 'old.txt'], repo: ROOT } });

      // Unstaging a rename carries its original path from status.
      act(() =>
        useGit.setState((g) => {
          const k = repoKey('m', ROOT);
          const prev = g.repos[k]!;
          return { repos: { ...g.repos, [k]: { ...prev, status: { ...prev.status!, files } } } };
        }),
      );
      await act(async () => runCommand('git.unstage', staged));
      await flush();
      expect(posts[1]).toEqual({ action: 'unstage', body: { paths: ['renamed.txt', 'before.txt'], repo: ROOT } });

      // View only refuses both with 'viewOnly'.
      act(() => useStore.getState().setViewOnly(true));
      expect(commandEnabled('git.stage', unstaged)).toBe(false);
      expect(commandDisabledReason('git.stage', unstaged)).toBe('viewOnly');
      expect(commandEnabled('git.unstage', staged)).toBe(false);
      expect(commandDisabledReason('git.unstage', staged)).toBe('viewOnly');
      act(() => useStore.getState().setViewOnly(false));

      // Without targets: acts on the focused Git diff pane (worktree or staged), refusing unsaved edits.
      await act(async () => root.render(null));
      const prevTerms = terms;
      const hub = new FakeHub();
      hub.machine('m-diff', [], {
        version: 2,
        workspaces: [
          {
            id: 'w1w1w1w1',
            name: 'one',
            cwd: ROOT,
            tabs: [
              {
                root: { view: { id: 'd1', plugin: 'git', kind: 'diff', repo: ROOT, path: 'src/a.ts', mode: 'worktree' } },
                focused: 'view:d1',
              },
            ],
            selected: 0,
          },
        ],
        selected: 0,
      });
      try {
        act(() => {
          useStore.setState((s) => ({
            machines: {
              ...s.machines,
              'm-diff': { id: 'm-diff', label: 'm-diff', kind: 'ssh', status: 'ready', info: { home: ROOT } } as unknown as MachineState,
            },
          }));
          useStore.getState().selectMachine('m-diff');
          hub.install();
          hub.model.subscribe('m-diff');
        });
        await flush();
        expect(commandEnabled('git.stage')).toBe(true);
        expect(commandEnabled('git.unstage')).toBe(false);
        dirtyDiffs.add('view:d1');
        try {
          await act(async () => runCommand('git.stage'));
          await flush();
          expect(posts).toHaveLength(2);
          expect(useStore.getState().toasts.at(-1)?.msg).toBe(t('git.diff.saveFirst'));
        } finally {
          dirtyDiffs.delete('view:d1');
        }
        await act(async () => runCommand('git.stage'));
        await flush();
        expect(posts[2]).toEqual({ action: 'stage', body: { paths: ['src/a.ts'], repo: ROOT } });
      } finally {
        act(() => {
          setTermModel(prevTerms);
          useTerms.setState({ connected: false, machines: {} });
          useStore.getState().selectMachine('m');
        });
      }
    });

    it('prompts to save dirty staged WorkingCopy buffers before committing and refuses git.unstage on dirty staged copies', async () => {
      const uri = gitIndexCopyUri('m', ROOT, 'src/a.ts');
      const copy = workingCopies.acquire({ uri, kind: 'git-index', m: 'm', repo: ROOT, path: 'src/a.ts', name: 'a.ts' }, 'view:s1');
      let ver = 1;
      let onChange: (() => void) | undefined;
      copy.attachModel({
        getValue: () => 'edited\n',
        getAlternativeVersionId: () => ver,
        onDidChangeContent: (fn) => {
          onChange = fn;
          return { dispose() {} };
        },
        dispose() {},
      });
      // Mark the staged WorkingCopy dirty.
      ver = 2;
      onChange?.();
      expect(copy.dirty).toBe(true);

      let saveCalls = 0;
      copy.setSaveAdapter(async () => {
        saveCalls++;
        copy.markSaved({ raw: 'edited\n', savedAt: ver, indexMeta: { exists: true, oid: 'abc', mode: '100644', size: 7 } });
        return true;
      });

      try {
        // git.unstage refuses while the staged WorkingCopy is dirty.
        const stagedRef: GitChangeRef = {
          kind: 'gitChange',
          m: 'm',
          repo: ROOT,
          path: 'src/a.ts',
          staged: true,
        };
        await act(async () => runCommand('git.unstage', [stagedRef]));
        await flush();
        expect(posts.some((p) => p.action === 'unstage')).toBe(false);
        expect(useStore.getState().toasts.at(-1)?.msg).toBe(t('git.diff.saveFirst'));

        // Type commit message and click Commit -> saveChangesDialog opens.
        const box = host.querySelector<HTMLTextAreaElement>('.git-message')!;
        await act(async () => {
          const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
          set.call(box, 'With staged edit');
          box.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await act(async () => button(t('git.commit.button'))!.click());
        let req = useDialog.getState().current as
          { title: string; message: string; resolve(ok: boolean, checked?: boolean, alt?: boolean): void } | undefined;
        expect(req?.title).toBe(t('unsaved.title'));
        expect(req?.message).toContain('a.ts');

        // Cancel aborts commit without saving or posting /commit.
        useDialog.setState({ current: undefined });
        await act(async () => req!.resolve(false, false, false));
        await flush();
        expect(saveCalls).toBe(0);
        expect(posts.some((p) => p.action === 'commit')).toBe(false);

        // Click Commit again -> Save saves the staged WorkingCopy first, then runs /commit.
        await act(async () => button(t('git.commit.button'))!.click());
        req = useDialog.getState().current as
          { title: string; message: string; resolve(ok: boolean, checked?: boolean, alt?: boolean): void } | undefined;
        expect(req?.title).toBe(t('unsaved.title'));
        useDialog.setState({ current: undefined });
        await act(async () => req!.resolve(true, false, false));
        await flush();
        expect(saveCalls).toBe(1);
        expect(copy.dirty).toBe(false);
        expect(posts.some((p) => p.action === 'commit')).toBe(true);
      } finally {
        workingCopies.reset();
        useDialog.setState({ current: undefined });
      }
    });
  });
});

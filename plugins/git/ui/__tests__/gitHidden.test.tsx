// @vitest-environment jsdom
//
// Hidden-pane / keepMounted gating invariants for Git UI:
// 1. useRepo pauses watching & skips re-renders while disabled, reconciling on enable.
// 2. GitPanel skips re-renders on store updates while PanelShownContext is false.
// 3. DiffPane disables useRepo in commit/compare mode and when hidden, and
//    performs a single lightweight show(dirty) revalidation on shown false -> true
//    to catch index-only changes (e.g. git add) while watches were paused.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, Profiler } from 'react';
import { withTestRoot } from '@test/teardown';

const diffEditors: Array<{ layout: ReturnType<typeof vi.fn>; getModel: () => { original: FakeModel; modified: FakeModel } }> = [];

class FakeRange {
  constructor(
    public startLineNumber: number,
    public startColumn: number,
    public endLineNumber: number,
    public endColumn: number,
  ) {}
}

class FakeModel {
  version = 1;
  eol = '\n';
  value = '';
  disposed = false;
  constructor(
    value = '',
    public uri: { toString(): string } = { toString: () => 'fake://uri' },
  ) {
    this.value = value;
  }
  getValue() {
    return this.value;
  }
  getEOL() {
    return this.eol;
  }
  setValue(v: string) {
    this.value = v;
    this.version++;
  }
  getAlternativeVersionId() {
    return this.version;
  }
  getLineCount() {
    return this.value.split('\n').length;
  }
  getLineMaxColumn(line: number) {
    return (this.value.split('\n')[line - 1]?.length ?? 0) + 1;
  }
  getPositionAt(offset: number) {
    const head = this.value.slice(0, offset).split('\n');
    return { lineNumber: head.length, column: (head.at(-1)?.length ?? 0) + 1 };
  }
  private offsetAt(lineNumber: number, column: number): number {
    let line = 1;
    let i = 0;
    while (line < lineNumber && i < this.value.length) {
      if (this.value[i] === '\n') line++;
      i++;
    }
    return Math.min(this.value.length, i + Math.max(0, column - 1));
  }
  pushStackElement() {}
  pushEditOperations(_before: unknown, ops: Array<{ range: FakeRange; text: string }>) {
    let next = this.value;
    for (const op of ops) {
      const start = this.offsetAt(op.range.startLineNumber, op.range.startColumn);
      const end = this.offsetAt(op.range.endLineNumber, op.range.endColumn);
      next = next.slice(0, start) + op.text + next.slice(end);
    }
    this.value = next;
    this.version++;
    return null;
  }
  onDidChangeContent() {
    return { dispose() {} };
  }
  isDisposed() {
    return this.disposed;
  }
  dispose() {
    this.disposed = true;
  }
}

vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));
vi.mock('@host/editor', () => ({
  addDiffGutterActions: vi.fn(),
  setLanguage: vi.fn(),
  createDiffEditor: vi.fn(async () => {
    let modelPair: { original: FakeModel; modified: FakeModel } | undefined;
    const side = () => ({
      onKeyDown: () => ({ dispose() {} }),
      addAction: () => ({ dispose() {} }),
      onDidFocusEditorText: () => ({ dispose() {} }),
      onDidScrollChange: () => ({ dispose() {} }),
      onDidChangeCursorSelection: () => ({ dispose() {} }),
      onDidChangeModelContent: () => ({ dispose() {} }),
      updateOptions: vi.fn(),
      focus: vi.fn(),
      getScrollTop: () => 0,
      getScrollLeft: () => 0,
      setScrollTop: vi.fn(),
      setScrollLeft: vi.fn(),
      getSelections: () => [],
    });
    const origSide = side();
    const modSide = side();
    const editor = {
      layout: vi.fn(),
      setModel(m: { original: FakeModel; modified: FakeModel }) {
        modelPair = m;
      },
      getModel() {
        return modelPair!;
      },
      getOriginalEditor: () => origSide,
      getModifiedEditor: () => modSide,
      updateOptions: vi.fn(),
      onDidUpdateDiff: () => ({ dispose() {} }),
      getLineChanges: () => [],
      goToDiff: vi.fn(),
      dispose: vi.fn(),
    };
    const monaco = {
      Range: FakeRange,
      KeyMod: { CtrlCmd: 1, Alt: 2 },
      KeyCode: { KeyS: 3, KeyZ: 4 },
      Uri: {
        from: (o: { scheme: string; path: string; query?: string; fragment?: string }) => ({
          ...o,
          toString: () => `${o.scheme}:${o.path}?${o.query ?? ''}#${o.fragment ?? ''}`,
        }),
      },
      editor: {
        getModel: () => undefined,
        createModel: (text = '', _lang?: unknown, uri?: { toString(): string }) => new FakeModel(text, uri),
      },
    };
    diffEditors.push(editor);
    return { editor, monaco };
  }),
}));

import { PanelShownContext } from '@workspace/ui';
import { withPlugins, withService } from '@test/plugins';
import { readyMachine } from '@test/hub';
import { useStore } from '../../../../renderer/src/state/store';
import { useSettings } from '@host/settings';
import { FileDecorationsService, FileExplorerService, FileOpenerService } from '@host/services';
import { fileDecorationsApi } from '../../../files/ui/decorations';
import { fileOpenerApi } from '../../../files/ui/opener';
import { fileExplorerApi } from '../../../files/ui/ops';
import { gitPlugin } from '..';
import { DiffPane } from '../DiffPane';
import { GitPanel } from '../GitPanel';
import { repoKey, useGit, useRepo } from '../state';
import { flush, resetPanel, ROOT } from './gitPanelFixture';
import { inPanel } from '@test/panel';

withPlugins([gitPlugin]);
withService(FileDecorationsService, fileDecorationsApi);
withService(FileExplorerService, fileExplorerApi);
withService(FileOpenerService, fileOpenerApi);

const ui = withTestRoot();

afterEach(async () => {
  diffEditors.length = 0;
  await ui.unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Git hidden panel and diff pane gating', () => {
  it('useRepo skips re-renders while disabled and reconciles synchronously on re-enable', async () => {
    resetPanel();
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ branch: 'main', head: 'h1', ahead: 0, behind: 0, files: [] })));
    const key = repoKey('m', ROOT);
    useGit.setState({ repos: { [key]: { version: 1, refs: 1, readAt: 0 } } });

    let renders = 0;
    const seenVersions: Array<number | undefined> = [];
    function Probe({ enabled }: { enabled: boolean }) {
      renders++;
      seenVersions.push(useRepo('m', ROOT, enabled)?.version);
      return null;
    }

    await ui.renderAsync(createElement(Probe, { enabled: true }));
    expect(seenVersions[0]).toBe(1);

    await ui.renderAsync(createElement(Probe, { enabled: false }));
    renders = 0;
    seenVersions.length = 0;
    await act(async () => {
      useGit.setState({ repos: { [key]: { version: 2, refs: 2, readAt: 1 } } });
      useGit.setState({ repos: { [key]: { version: 3, refs: 3, readAt: 2 } } });
    });
    expect(renders).toBe(0);

    await ui.renderAsync(createElement(Probe, { enabled: true }));
    expect(seenVersions[0]).toBe(3);

    // Clearing (m, root) returns undefined directly instead of freezing the prior RepoState,
    // and switching to another repo while disabled never leaks repo A's RepoState.
    const keyB = repoKey('m', '/repo-b');
    useGit.setState((s) => ({ repos: { ...s.repos, [keyB]: { version: 7, refs: 7, readAt: 3 } } }));
    seenVersions.length = 0;
    function MultiProbe({ m, root, enabled }: { m?: string; root?: string; enabled: boolean }) {
      seenVersions.push(useRepo(m, root, enabled)?.version);
      return null;
    }
    await ui.renderAsync(createElement(MultiProbe, { m: 'm', root: ROOT, enabled: true }));
    expect(seenVersions.at(-1)).toBe(3);

    await ui.renderAsync(createElement(MultiProbe, { m: undefined, root: undefined, enabled: true }));
    expect(seenVersions.at(-1)).toBeUndefined();

    await ui.renderAsync(createElement(MultiProbe, { m: 'm', root: ROOT, enabled: true }));
    expect(seenVersions.at(-1)).toBe(3);

    await ui.renderAsync(createElement(MultiProbe, { m: 'm', root: '/repo-b', enabled: false }));
    expect(seenVersions.at(-1)).toBeUndefined();

    await ui.renderAsync(createElement(MultiProbe, { m: 'm', root: '/repo-b', enabled: true }));
    expect(seenVersions.at(-1)).toBe(7);
  });

  it('GitPanel skips re-renders on useGit and useStore mutations while PanelShownContext is false', async () => {
    resetPanel();
    vi.stubGlobal('fetch', async (input: string) => {
      const action = new URL(input, 'http://x').pathname.split('/').pop()!;
      if (action === 'repo')
        return new Response(
          JSON.stringify({ root: ROOT, gitDir: ROOT + '/.git', commonDir: ROOT + '/.git', branch: 'main', head: 'h1', remotes: [] }),
        );
      if (action === 'status') return new Response(JSON.stringify({ branch: 'main', head: 'h1', ahead: 0, behind: 0, files: [] }));
      if (action === 'stashes') return new Response(JSON.stringify([]));
      if (action === 'watch') return new Response(JSON.stringify({ token: 't1' }));
      return new Response('{}');
    });
    const s = useStore.getState();
    s.setMachines([readyMachine('m', { home: ROOT }), readyMachine('n', { home: '/other' })]);
    s.selectMachine('m');

    let renders = 0;
    const draw = (shown: boolean) =>
      createElement(
        PanelShownContext.Provider,
        { value: shown },
        createElement(Profiler, { id: 'git-panel', onRender: () => void (renders += 1) }, inPanel(GitPanel)),
      );

    await ui.renderAsync(draw(true));
    await flush();

    // Hide panel.
    await ui.renderAsync(draw(false));
    renders = 0;

    // Background repo status updates, settings updates, and machine switches trigger 0 GitPanel renders while hidden.
    await act(async () => {
      const k = repoKey('m', ROOT);
      useGit.setState((st) => ({
        repos: { ...st.repos, [k]: { ...(st.repos[k] ?? { version: 1, refs: 1, readAt: 0 }), version: 99 } },
      }));
      useSettings.setState((st) => ({
        values: {
          ...st.values,
          'git.untrackedChanges': { value: 'separate', source: 'global' } as never,
          'git.autoFetch': { value: 5, source: 'global' } as never,
          'git.changesView': { value: 'tree', source: 'global' } as never,
        },
      }));
      useStore.getState().selectMachine('n');
    });
    expect(renders).toBe(0);
  });

  it('DiffPane disables useRepo in commit mode and revalidates worktree diff fresh on shown false -> true', async () => {
    resetPanel();
    const calls: string[] = [];
    let indexBlob = 'index-v1\n';
    let wtBlob = 'wt-v1\n';
    vi.stubGlobal('fetch', async (input: string) => {
      const u = new URL(input, 'http://x');
      const action = u.pathname.split('/').pop()!;
      calls.push(`${action}:${u.searchParams.get('source') ?? ''}`);
      if (action === 'blob') {
        const src = u.searchParams.get('source');
        if (src === 'index') return new Response(JSON.stringify({ exists: true, text: indexBlob, size: indexBlob.length }));
        if (src === 'worktree') return new Response(JSON.stringify({ exists: true, text: wtBlob, size: 6, mtime: 100, stamp: 's1' }));
        return new Response(JSON.stringify({ exists: true, text: 'commit-text\n', size: 12 }));
      }
      if (action === 'status')
        return new Response(
          JSON.stringify({
            branch: 'main',
            head: 'h1',
            ahead: 0,
            behind: 0,
            files: [{ path: 'a.ts', x: '.', y: 'M', kind: 'changed', mtime: 100, size: 6, stamp: 's1' }],
          }),
        );
      if (action === 'watch') return new Response(JSON.stringify({ token: 't1' }));
      return new Response('{}');
    });

    // 1. Commit mode never calls status/watch (useRepo disabled).
    const commitView = { id: 'p-commit', plugin: 'git', kind: 'diff', repo: ROOT, path: 'a.ts', mode: 'commit', rev: 'abc123' };
    await ui.renderAsync(createElement(DiffPane, { m: 'm', pane: 'view:p-commit', view: commitView, focused: true, shown: true }));
    await flush();
    expect(calls.some((c) => c.startsWith('status:') || c.startsWith('watch:'))).toBe(false);
    await ui.unmount();

    // 2. Worktree mode: hiding stops useGit re-renders; returning from hidden runs fresh=true so both sides refresh
    // even when pre-hide statusFilesRef still carries stale matching mtime/size/stamp.
    calls.length = 0;
    const wtView = { id: 'p-wt', plugin: 'git', kind: 'diff', repo: ROOT, path: 'a.ts', mode: 'worktree' };
    let wtRenders = 0;
    const renderWt = (shown: boolean, view: Record<string, unknown> = wtView) =>
      createElement(
        Profiler,
        { id: 'diff-wt', onRender: () => void (wtRenders += 1) },
        createElement(DiffPane, { m: 'm', pane: 'view:p-wt', view: view as never, focused: true, shown }),
      );
    await ui.renderAsync(renderWt(true));
    await flush();
    expect(diffEditors.at(-1)?.getModel().original.getValue()).toBe('index-v1\n');
    expect(diffEditors.at(-1)?.getModel().modified.getValue()).toBe('wt-v1\n');

    // Hide pane.
    await ui.renderAsync(renderWt(false));
    await flush();
    wtRenders = 0;
    calls.length = 0;

    // External git updates while hidden cause 0 renders of DiffPane.
    await act(async () => {
      const k = repoKey('m', ROOT);
      useGit.setState((st) => ({
        repos: { ...st.repos, [k]: { ...(st.repos[k] ?? { version: 1, refs: 1, readAt: 0 }), version: 42 } },
      }));
    });
    expect(wtRenders).toBe(0);

    // Both index and worktree changed while hidden while pre-hide statusFilesRef still holds old mtime=100/size=6/stamp='s1'.
    indexBlob = 'index-v2-after-git-add\n';
    wtBlob = 'wt-v2-changed\n';
    await ui.renderAsync(renderWt(true));
    await flush();
    expect(calls.some((c) => c === 'blob:index')).toBe(true);
    expect(calls.some((c) => c === 'blob:worktree')).toBe(true);
    expect(diffEditors.at(-1)?.getModel().original.getValue()).toBe('index-v2-after-git-add\n');
    expect(diffEditors.at(-1)?.getModel().modified.getValue()).toBe('wt-v2-changed\n');

    // Switching the live DiffPane to commit mode clears useRepo instead of freezing prior worktree repo state.
    calls.length = 0;
    await ui.renderAsync(renderWt(true, commitView));
    await flush();
    expect(calls.some((c) => c.startsWith('status:') || c.startsWith('watch:'))).toBe(false);
  });
});

// @vitest-environment jsdom
//
// Hidden-pane / keepMounted gating invariants for Files UI:
// 1. FilesPanel gates activeEditorKey, auto-reveal, loadRevealable, and useDecorationVersion on shown.
// 2. useQuickDiff releases provider.follow & Monaco listeners while hidden while keeping decorations intact,
//    refreshing once on show only when version or buffer changed.
// 3. CursorStatus stays mounted (height preserved) and keeps its label intact while detaching Monaco listeners when hidden.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, Profiler, useRef } from 'react';
import { withTestRoot } from '@test/teardown';

vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));

import * as L from '@host/layout';
import { PanelShownContext } from '@workspace/ui';
import { useStore } from '../../../../renderer/src/state/store';
import { useTerms } from '../../../../renderer/src/state/terms';
import { readyMachine, seedMachines, settle } from '@test/hub';
import { inPanel } from '@test/panel';
import { FilesPanel } from '../FilesPanel';
import { CursorStatus } from '../CursorStatus';
import { useQuickDiff } from '../editor/useQuickDiff';
import { refreshDecorations } from '../decorations';
import { registerQuickDiff } from '../quickDiff';
import { forgetPageTreeMemory, resetTreeMemory, showRoot, useTree } from '../tree';
import { EDITOR_VIEW, FILES_PLUGIN } from '../view';
import type { EditorInstance } from '../editor/model';

const ui = withTestRoot();

afterEach(async () => {
  await ui.unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('FilesPanel hidden gating', () => {
  beforeEach(() => {
    resetTreeMemory();
    forgetPageTreeMemory();
    useTree.setState({ m: undefined, root: undefined, expanded: {}, dirs: {}, mtimes: {}, selection: [], filter: '', filterRegex: false });
    const layout: L.Layout = {
      version: 2,
      selected: 0,
      workspaces: [
        {
          id: 'w1',
          name: 'Work',
          cwd: '/proj',
          selected: 0,
          tabs: [{ id: 't1', root: { kind: 'leaf', id: 'p1', term: 'term-1' }, focused: 'p1' }],
        },
      ],
    };
    seedMachines(
      [
        readyMachine('m', { kind: 'local', label: 'M', home: '/home/u' }),
        readyMachine('n', { kind: 'local', label: 'N', home: '/home/n' }),
      ],
      'm',
    );
    useTerms.setState({
      machines: {
        m: { layout, terminals: { 'term-1': { id: 'term-1', title: 'zsh', cwd: '/proj' } as never } } as never,
        n: { layout: { version: 2, selected: 0, workspaces: [] }, terminals: {} } as never,
      },
    });
  });

  it('skips re-renders, auto-reveal, and loadRevealable while hidden, then reconciles on show', async () => {
    const fetchedUrls: string[] = [];
    vi.stubGlobal('fetch', async (input: string) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.includes('/list')) {
        return new Response(
          JSON.stringify({
            dir: { path: '/proj', mtime: 1 },
            entries: [{ name: 'sub', is_dir: true, size: 0, mode: 0o755, mtime: 1 }],
          }),
        );
      }
      if (url.includes('/revealable')) return new Response(JSON.stringify({ revealable: true }));
      return new Response(JSON.stringify({ entries: [] }));
    });

    let renders = 0;
    const draw = (shown: boolean) =>
      createElement(
        PanelShownContext.Provider,
        { value: shown },
        createElement(Profiler, { id: 'files-hidden', onRender: () => void (renders += 1) }, inPanel(FilesPanel)),
      );

    await ui.renderAsync(draw(true));
    await act(async () => {
      showRoot('m', '/proj');
      await settle();
    });
    for (let i = 0; i < 3; i++) await act(async () => settle());

    // Hide FilesPanel.
    await ui.renderAsync(draw(false));
    renders = 0;
    fetchedUrls.length = 0;

    // While hidden: bump decorations, focus an editor leaf in useTerms, and switch machine -> 0 renders & 0 revealable/list fetches.
    await act(async () => {
      refreshDecorations();
      refreshDecorations();
      useTerms.setState((s) => ({
        machines: {
          ...s.machines,
          m: {
            ...s.machines.m,
            layout: {
              version: 2,
              selected: 0,
              workspaces: [
                {
                  id: 'w1',
                  name: 'Work',
                  cwd: '/proj',
                  selected: 0,
                  tabs: [
                    {
                      id: 't1',
                      root: {
                        kind: 'leaf',
                        view: { id: 'v1', plugin: FILES_PLUGIN, kind: EDITOR_VIEW, path: '/proj/sub/file.ts' },
                      } as never,
                      focused: L.viewKey('v1'),
                    },
                  ],
                },
              ],
            },
          } as never,
        },
      }));
      useStore.getState().selectMachine('n');
    });
    await act(async () => settle());
    expect(renders).toBe(0);
    expect(fetchedUrls.some((u) => u.includes('/revealable'))).toBe(false);

    // Switch back to machine m before showing, then show FilesPanel: reconciles and runs auto-reveal & loadRevealable.
    await act(async () => useStore.getState().selectMachine('m'));
    await ui.renderAsync(draw(true));
    for (let i = 0; i < 3; i++) await act(async () => settle());
    expect(renders).toBeGreaterThanOrEqual(1);
    expect(fetchedUrls.some((u) => u.includes('/list') && u.includes('sub'))).toBe(true);
  });
});

describe('useQuickDiff and CursorStatus hidden gating', () => {
  it('releases provider.follow and Monaco listeners while hidden, keeps decorations & label intact, and refreshes once on show if changed', async () => {
    let followActive = 0;
    let originalText = 'line1\nline2\n';
    const originalSpy = vi.fn(async () => originalText);
    const unregister = registerQuickDiff({
      follow: () => {
        followActive++;
        return () => {
          followActive--;
        };
      },
      original: originalSpy,
    });

    try {
      let contentText = 'line1\nline2-edited\n';
      let modelVersion = 1;
      let contentListeners = 0;
      let cursorListeners = 0;
      let activeCollections = 0;
      let clearedCollections = 0;
      let cursorPos = { line: 1, col: 1 };

      const fakeModel = {
        getAlternativeVersionId: () => modelVersion,
        getLineContent: () => 'const x = 1;',
        getCharacterCountInRange: () => 0,
        getOptions: () => ({ tabSize: 2 }),
      };
      const fakeEditor = {
        getValue: () => contentText,
        getModel: () => fakeModel,
        getSelections: () => [
          {
            startLineNumber: cursorPos.line,
            startColumn: cursorPos.col,
            endLineNumber: cursorPos.line,
            endColumn: cursorPos.col,
            positionLineNumber: cursorPos.line,
            positionColumn: cursorPos.col,
          },
        ],
        onDidChangeModelContent: () => {
          contentListeners++;
          return { dispose: () => void contentListeners-- };
        },
        onDidChangeCursorSelection: () => {
          cursorListeners++;
          return { dispose: () => void cursorListeners-- };
        },
        onDidChangeModel: () => ({ dispose: () => {} }),
        onDidChangeModelOptions: () => ({ dispose: () => {} }),
        createDecorationsCollection: () => {
          activeCollections++;
          return {
            clear: () => {
              activeCollections--;
              clearedCollections++;
            },
          };
        },
      };
      const fakeInstance = {
        editor: fakeEditor,
        monaco: {
          Range: class {
            constructor(
              public a: number,
              public b: number,
              public c: number,
              public d: number,
            ) {}
          },
          editor: { OverviewRulerLane: { Left: 1 } },
        },
      } as unknown as EditorInstance;

      let quickDiffCount = 0;
      function Harness({ shown }: { shown: boolean }) {
        const edRef = useRef<EditorInstance | undefined>(fakeInstance);
        quickDiffCount = useQuickDiff('m', '/proj/a.ts', edRef, true, 1, shown);
        return createElement(CursorStatus, { ed: edRef as never, active: true, tick: 1, shown });
      }

      const flushAsync = async () => {
        for (let i = 0; i < 4; i++) await Promise.resolve();
      };
      await act(async () => {
        ui.draw(createElement(Harness, { shown: true }));
        await flushAsync();
      });

      expect(followActive).toBe(1);
      expect(contentListeners).toBe(1);
      expect(cursorListeners).toBe(1);
      expect(originalSpy).toHaveBeenCalledTimes(1);
      expect(quickDiffCount).toBe(1);
      expect(activeCollections).toBe(1);
      expect(ui.host.querySelector('.files-editor-status')?.textContent).toContain('1');

      // Hide pane: follow lease & Monaco listeners released, decorations & cursor status bar stay mounted & intact!
      await act(async () => {
        ui.draw(createElement(Harness, { shown: false }));
        await flushAsync();
      });
      expect(followActive).toBe(0);
      expect(contentListeners).toBe(0);
      expect(cursorListeners).toBe(0);
      expect(activeCollections).toBe(1);
      expect(clearedCollections).toBe(0);
      expect(ui.host.querySelector('.files-editor-status')).not.toBeNull();
      expect(ui.host.querySelector('.files-editor-status')?.textContent).toContain('1');

      // Return to visible with unchanged original: revalidates original() once without churning decorations.
      await act(async () => {
        ui.draw(createElement(Harness, { shown: true }));
        await flushAsync();
      });
      expect(followActive).toBe(1);
      expect(contentListeners).toBe(1);
      expect(cursorListeners).toBe(1);
      expect(originalSpy).toHaveBeenCalledTimes(2);
      expect(activeCollections).toBe(1);
      expect(clearedCollections).toBe(0);

      // Hide again, simulate index-only `git add -p` on an already-MM file (originalText changes WITHOUT
      // bumping decoration version) plus cursor move -> 0 calls while hidden.
      await act(async () => {
        ui.draw(createElement(Harness, { shown: false }));
        await flushAsync();
      });
      originalText = 'line1\nline2-edited\n';
      cursorPos = { line: 5, col: 9 };
      modelVersion = 2;
      expect(originalSpy).toHaveBeenCalledTimes(2);

      // Show again: revalidates original even with unchanged decoration version and updates gutter & cursor immediately.
      await act(async () => {
        ui.draw(createElement(Harness, { shown: true }));
        await flushAsync();
      });
      expect(originalSpy).toHaveBeenCalledTimes(3);
      expect(quickDiffCount).toBe(0);
      expect(ui.host.querySelector('.files-editor-status')?.textContent).toContain('5');
      expect(ui.host.querySelector('.files-editor-status')?.textContent).toContain('9');
    } finally {
      await ui.unmount();
      unregister();
    }
  });
});

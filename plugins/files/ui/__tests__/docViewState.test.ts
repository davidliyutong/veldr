// @vitest-environment jsdom
//
// File editor document view kinds (codeDocView, markdownDocView): validation,
// default detection, Monaco viewState stripping for Tier 2, and legacy v1
// storage hydration.

import { describe, expect, it } from 'vitest';
import { createDocViewStateStore, type DocViewStateBase } from '@host/docViewState';
import { viewScrollStorageKey } from '@host/viewScroll';
import { memoryStorage } from '@test/storage';
import type { EditorViewState } from '../../../../renderer/src/editor/monaco';
import legacyVector from '../../../../spec/vectors/docViewState/v1-legacy.json';
import { codeDocView, markdownDocView, type CodeDocViewState } from '../editor/viewState';

function openViewStore(namespace: string, storage = memoryStorage()) {
  return createDocViewStateStore({ namespace, storage, debounceMs: 0, attachLifecycle: false });
}

describe('files docViewState kinds', () => {
  it('keeps full Monaco viewState in Tier 1 and strips it when persisting to Tier 2', () => {
    const backing = memoryStorage();
    const store = openViewStore('files-doc-test', backing);

    const fullViewState = {
      cursorState: [{ inSelectionMode: false, selectionStart: { lineNumber: 12, column: 4 }, position: { lineNumber: 12, column: 4 } }],
      viewState: { scrollTop: 480, scrollLeft: 16 },
      contributionsState: { 'editor.contrib.folding': { collapsedRegions: [{ startLineNumber: 2, endLineNumber: 8 }] } },
    } as unknown as EditorViewState;

    const position: CodeDocViewState = { kind: 'code', scrollTop: 480, scrollLeft: 16, line: 12, col: 4 };
    const codeState = { ...position, viewState: fullViewState };

    store.set({ m: 'box', pane: 'view:p1', path: '/repo/app.ts' }, codeState);
    expect(store.getTier1('box', 'view:p1', '/repo/app.ts', codeDocView)?.viewState).toBe(fullViewState);
    expect(store.get({ m: 'box', pane: 'view:p2', path: '/repo/app.ts' }, codeDocView)).toEqual(position);

    const raw = backing.data.get(viewScrollStorageKey('files-doc-test'))!;
    expect(raw).not.toContain('contributionsState');
    expect(raw).not.toContain('viewState');
  });

  it('validates codeDocView and markdownDocView shapes and default-origin rules', () => {
    expect(markdownDocView.isDefault({ kind: 'markdown', mode: 'preview', topLine: 1, scrollTop: 0, previewScrollTop: 0 })).toBe(true);
    expect(markdownDocView.isDefault({ kind: 'markdown', mode: 'split', topLine: 1 })).toBe(false);

    const vs = { cursorState: [], viewState: { scrollTop: 0 }, contributionsState: {} } as unknown as EditorViewState;
    expect(codeDocView.isDefault({ kind: 'code', scrollTop: 0, scrollLeft: 0, viewState: vs })).toBe(false);
    expect(codeDocView.isDefault(codeDocView.stored({ kind: 'code', scrollTop: 0, scrollLeft: 0, viewState: vs }))).toBe(true);

    expect(codeDocView.valid({ kind: 'code', scrollTop: 10, scrollLeft: 0, line: 3, col: 2 }, true)).toBe(true);
    expect(codeDocView.valid({ kind: 'code', scrollTop: -1, scrollLeft: 0 }, false)).toBe(false);
    expect(codeDocView.valid({ kind: 'code', scrollTop: Number.NaN, scrollLeft: 0 }, false)).toBe(false);
    expect(codeDocView.valid({ kind: 'code', scrollTop: 10, scrollLeft: 0, viewState: {} }, false)).toBe(true);
    expect(codeDocView.valid({ kind: 'code', scrollTop: 10, scrollLeft: 0, viewState: {} }, true)).toBe(false);
    expect(markdownDocView.valid({ kind: 'markdown', mode: 'bad', topLine: 1 }, false)).toBe(false);
    expect(markdownDocView.valid({ kind: 'markdown', mode: 'split', topLine: 0 }, false)).toBe(false);
  });

  it('hydrates code and markdown entries from the legacy v1 storage vector and rejects tampered ones', () => {
    const backing = memoryStorage();
    backing.data.set(viewScrollStorageKey(legacyVector.namespace), JSON.stringify(legacyVector.envelope));
    const store = openViewStore(legacyVector.namespace, backing);

    const kinds = [codeDocView, markdownDocView];
    for (const [key, value] of legacyVector.envelope.entries) {
      if (typeof key !== 'string') throw new Error('Invalid fixture key');
      const [m, path] = key.split('\0');
      const expectedKind = typeof value === 'object' && value !== null && 'kind' in value ? value.kind : undefined;
      const valid = !path.startsWith('/tampered/');
      for (const kind of kinds) {
        const actual = store.get<DocViewStateBase>({ m, path }, kind);
        expect(actual, `${key} as ${kind.kind}`).toEqual(valid && kind.kind === expectedKind ? value : undefined);
      }
    }
  });
});

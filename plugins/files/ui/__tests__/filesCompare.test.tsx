// @vitest-environment jsdom
//
// Two files compared (plugins/files/compare.ts, ComparePane.tsx): the
// tree menu's Select for Compare, Compare with Selected and Compare
// Selected, and the pane: both files read into a read-only diff of models
// of its own, a file that is not text said instead, Swap trading the sides.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));

const models: Array<{ text: string; uri: { scheme: string; path: string } }> = [];
const editor = {
  opts: {} as Record<string, unknown>,
  model: undefined as unknown,
  setModel(m: unknown) {
    this.model = m;
  },
  updateOptions(o: Record<string, unknown>) {
    Object.assign(this.opts, o);
  },
  dispose: vi.fn(),
};
const monaco = {
  Uri: {
    from: (o: { scheme: string; authority?: string; path: string }) => {
      // Mirrors Monaco's URI._validateUri RFC 3986 guard (no authority + "//" path throws UriError).
      if (o.scheme && !o.authority && o.path.startsWith('//')) {
        throw new Error(
          '[UriError]: If a URI does not contain an authority component, then the path cannot begin with two slash characters ("//")',
        );
      }
      return o;
    },
  },
  editor: {
    getModel: () => null,
    createModel: (text: string, _l: unknown, uri: { scheme: string; path: string }) => {
      const x = { text, uri, dispose: vi.fn() };
      models.push(x);
      return x;
    },
  },
};
vi.mock('../../../../renderer/src/editor/monaco', () => ({
  setLanguage: vi.fn(),
  createDiffEditor: vi.fn(async (_el: HTMLElement, o: Record<string, unknown>) => {
    editor.opts = { ...o };
    return { monaco, editor };
  }),
}));

import { t } from '@host/i18n';
import { isItem, type MenuItem } from '@workspace/ui/contextMenu';
import { actions } from '../../../../renderer/src/actions';
import { compareEntries, useCompareBase } from '../compare';
import { ComparePane } from '../ComparePane';
import { compareTitle } from '../view';
import { createDiffEditor } from '../../../../renderer/src/editor/monaco';
import { terms } from '../../../../renderer/src/state/terms';

const labels = (es: ReturnType<typeof compareEntries>) => es.filter(isItem).map((e: MenuItem) => e.label);
const isDir = (p: string) => p.endsWith('/');

describe('the tree menu', () => {
  beforeEach(() => useCompareBase.setState({ base: undefined }));

  it('keeps a file for compare, compares another with it, and two selected at once', () => {
    const open = vi.spyOn(actions, 'openView').mockResolvedValue('view:x');
    try {
      expect(labels(compareEntries('m', ['/r/a.txt'], isDir))).toEqual([t('files.compare.select')]);
      compareEntries('m', ['/r/a.txt'], isDir).filter(isItem)[0].run!();
      // Not with itself, nor on another machine.
      expect(labels(compareEntries('m', ['/r/a.txt'], isDir))).toEqual([t('files.compare.select')]);
      expect(labels(compareEntries('n', ['/r/b.txt'], isDir))).toEqual([t('files.compare.select')]);
      const with_ = compareEntries('m', ['/r/b.txt'], isDir).filter(isItem)[1];
      expect(with_.label).toBe(t('files.compare.with', { name: 'a.txt' }));
      with_.run!();
      expect(open.mock.calls.at(-1)!.slice(0, 2)).toEqual(['m', { plugin: 'files', kind: 'compare', left: '/r/a.txt', right: '/r/b.txt' }]);
      const both = compareEntries('m', ['/r/c.txt', '/r/d.txt'], isDir).filter(isItem);
      expect(both.map((e) => e.label)).toEqual([t('files.compare.selected')]);
      both[0].run!();
      expect(open.mock.calls.at(-1)![1]).toMatchObject({ left: '/r/c.txt', right: '/r/d.txt' });
      // Folders, and three files, are not compared.
      expect(compareEntries('m', ['/r/dir/'], isDir)).toEqual([]);
      expect(compareEntries('m', ['/r/a.txt', '/r/dir/'], isDir)).toEqual([]);
      expect(compareEntries('m', ['/r/a', '/r/b', '/r/c'], isDir)).toEqual([]);
    } finally {
      open.mockRestore();
    }
  });
});

describe('the pane', () => {
  let root: Root;
  let el: HTMLDivElement;
  let files: Record<string, string | Uint8Array<ArrayBuffer>>;

  beforeEach(() => {
    models.length = 0;
    files = {};
    vi.stubGlobal('fetch', async (input: string) => {
      const path = new URL(input, 'http://x').searchParams.get('path')!;
      const body = files[path];
      if (body === undefined) return new Response('{"error":"not_found"}', { status: 404 });
      return new Response(body, { status: 200, headers: { ETag: '"1-1"' } });
    });
    el = document.createElement('div');
    document.body.appendChild(el);
    root = createRoot(el);
  });
  afterEach(() => {
    act(() => root.unmount());
    el.remove();
    vi.unstubAllGlobals();
  });

  const view = (left: string, right: string) => ({ id: 'c1', plugin: 'files', kind: 'compare', left, right });
  const settle = async () => {
    for (let i = 0; i < 5; i++) await act(async () => new Promise((r) => setTimeout(r)));
  };

  it('shows both files in a read-only diff of models of their own', async () => {
    files = { '/r/a.go': 'one\n', '/r/b.go': 'two\n' };
    await act(async () => root.render(<ComparePane m="m" pane="view:c1" view={view('/r/a.go', '/r/b.go')} focused />));
    await settle();
    expect(vi.mocked(createDiffEditor).mock.calls.at(-1)![1]).toMatchObject({ readOnly: true, originalEditable: false });
    expect(models.map((x) => [x.uri.scheme, x.uri.path, x.text])).toEqual([
      ['files-compare-l', '/r/a.go', 'one\n'],
      ['files-compare-r', '/r/b.go', 'two\n'],
    ]);
    expect(editor.model).toEqual({ original: models[0], modified: models[1] });
    // The title is the two names (the pane's header); nothing under it says them again.
    expect(compareTitle(view('/r/a.go', '/r/b.go'))).toBe('a.go ↔ b.go');
    expect(el.textContent).not.toContain('a.go');
  });

  it('normalizes relative, Windows-drive, and multi-slash paths into valid Monaco URIs', async () => {
    files = { 'rel/a.go': 'rel\n', '///dup/b.go': 'dup\n', 'C:/win/c.go': 'win\n' };
    await act(async () => root.render(<ComparePane m="m" pane="view:c2" view={view('rel/a.go', '///dup/b.go')} focused />));
    await settle();
    expect(models.slice(-2).map((x) => [x.uri.scheme, x.uri.path, x.text])).toEqual([
      ['files-compare-l', '/rel/a.go', 'rel\n'],
      ['files-compare-r', '/dup/b.go', 'dup\n'],
    ]);
    await act(async () => root.render(<ComparePane m="m" pane="view:c3" view={view('C:/win/c.go', 'rel/a.go')} focused />));
    await settle();
    expect(models.slice(-2).map((x) => [x.uri.scheme, x.uri.path, x.text])).toEqual([
      ['files-compare-l', '/C:/win/c.go', 'win\n'],
      ['files-compare-r', '/rel/a.go', 'rel\n'],
    ]);
  });

  it('says why a file cannot be compared, and Swap trades the sides', async () => {
    files = { '/r/a.bin': new Uint8Array([1, 0, 2]), '/r/b.go': 'two\n' };
    await act(async () => root.render(<ComparePane m="m" pane="view:c1" view={view('/r/a.bin', '/r/b.go')} focused />));
    await settle();
    expect(el.textContent).toContain(t('files.compare.notText', { name: 'a.bin' }));
    await act(async () => root.render(<ComparePane m="m" pane="view:c1" view={view('/r/b.go', '/r/gone.go')} focused />));
    await settle();
    expect(el.textContent).toContain(t('files.compare.missing', { name: 'gone.go' }));
    const mutate = vi.spyOn(terms, 'mutate').mockImplementation(() => true);
    try {
      const swap = [...el.querySelectorAll('button')].find((b) => b.textContent === t('files.compare.swap'))!;
      act(() => swap.click());
      expect(mutate).toHaveBeenCalledWith('m', expect.any(Function));
    } finally {
      mutate.mockRestore();
    }
  });
});

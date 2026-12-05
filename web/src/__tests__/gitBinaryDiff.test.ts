// @vitest-environment jsdom
//
// The Git plugin's diff of binary files (plugins/git/BinaryDiff.tsx in
// DiffPane.tsx), Monaco and pdf.js replaced: images and PDFs shown as each
// version has them (the working tree's from the file route, the index's,
// HEAD's and a commit's from the raw route), side by side or inline, each
// named with its size, an added or deleted file alone; any other binary
// file by its sizes and whether its contents changed; the whole file
// staged, unstaged or discarded from the toolbar.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));
vi.mock('../dialog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../dialog')>()),
  confirmDialog: vi.fn(async () => true),
}));

// A PDF stands for what pdf.js is given.
vi.mock('../components/PdfView', () => ({
  PdfView: (p: { blob?: Blob; url?: string; version?: string; title: string; scroll?: object }) =>
    createElement('div', {
      className: 'pdf-stub',
      'data-title': p.title,
      'data-version': p.version,
      'data-scroll': p.scroll ? 'linked' : '',
    }),
  ScrollLink: class {
    join() {
      return { moved() {}, leave() {} };
    }
  },
}));

class FakeModel {
  constructor(
    public value = '',
    public uri?: { toString(): string },
  ) {}
  getValue() {
    return this.value;
  }
  setValue(v: string) {
    this.value = v;
  }
  getAlternativeVersionId() {
    return 1;
  }
  onDidChangeContent() {
    return { dispose() {} };
  }
  dispose() {}
}
const side = () => ({
  onKeyDown: () => ({ dispose() {} }),
  onDidFocusEditorText() {},
  getSelections: () => [],
  updateOptions() {},
  focus() {},
});
const editor = {
  model: undefined as { original: FakeModel; modified: FakeModel } | undefined,
  setModel(m: { original: FakeModel; modified: FakeModel }) {
    this.model = m;
  },
  getModel() {
    return this.model;
  },
  getModifiedEditor: () => side(),
  getOriginalEditor: () => side(),
  onDidUpdateDiff() {},
  getLineChanges: () => [],
  goToDiff() {},
  updateOptions() {},
  dispose() {},
};
vi.mock('../plugins/monaco', () => ({
  setLanguage: vi.fn(),
  addDiffGutterActions: vi.fn(async () => {}),
  createDiffEditor: vi.fn(async () => ({
    monaco: {
      Uri: { from: (o: { path: string }) => ({ ...o, toString: () => o.path }) },
      KeyMod: { CtrlCmd: 2048 },
      KeyCode: { KeyS: 49 },
      editor: { getModel: () => null, createModel: (v: string, _l: unknown, uri: { toString(): string }) => new FakeModel(v, uri) },
    },
    editor,
  })),
}));

import { useStore } from '../state/store';
import type { MachineState } from '../lib/machine';
import { t } from '../i18n';
import { DiffPane, sideSpecs } from '../plugins/git/DiffPane';
import { binaryKind, contentChange, sideLabel } from '../plugins/git/BinaryDiff';
import type { Blob as GitBlob, StatusFile } from '../plugins/git/api';
import { repoKey, useGit } from '../plugins/git/state';
import { useSettings } from '../settings';
import { DIFF_FOLD, DIFF_INLINE, DIFF_WORD_WRAP, resetDiffPrefs } from '../plugins/git/diffPrefs';
import { MAX_MEDIA_FILE_BYTES, resetMediaCache } from '../lib/mediaCache';
import { confirmDialog } from '../dialog';
import { keptEdit } from '../unsaved';
import { dirtyDiffs } from '../plugins/git/ops';
import { settle } from './fakeTerms';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ROOT = '/r';
const enc = (s: string) => new TextEncoder().encode(s);

/** A version of a file: its bytes, or its size alone (as the JSON read
 * tells a file too large to read). */
interface Version {
  body?: Uint8Array;
  size?: number;
  text?: string;
}
/** The versions by "<source>[^parent]:<path>". */
let versions: Record<string, Version>;
let statusFiles: StatusFile[];
const requests: Array<{ kind: 'blob' | 'raw' | 'file'; key: string; inm?: string }> = [];
const posts: Array<{ action: string; body: Record<string, unknown> }> = [];

const digest = (b: Uint8Array) => [...b].reduce((h, x) => (h * 31 + x) >>> 0, 7).toString(16);
const keyOf = (q: URLSearchParams) => `${q.get('source')}${q.get('parent') ? `^${q.get('parent')}` : ''}:${q.get('path')}`;
/** A blob's ETag: names its contents. */
const etagOf = (v: Version) => `"${digest(v.body!)}"`;

function stubFetch() {
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://hub');
    const action = url.pathname.split('/').pop()!;
    const inm = (init?.headers as Record<string, string> | undefined)?.['If-None-Match'];
    if (init?.method === 'PUT') return new Response('{}');
    if (init?.method === 'POST') {
      posts.push({ action, body: JSON.parse(String(init.body)) });
      return new Response('{}');
    }
    if (url.pathname === '/api/m/m/file') {
      const path = url.searchParams.get('path')!;
      const k = `worktree:${path.slice(ROOT.length + 1)}`;
      requests.push({ kind: 'file', key: k, ...(inm ? { inm } : {}) });
      const v = versions[k];
      if (!v?.body) return new Response('not found', { status: 404 });
      return new Response(v.body.slice(), { headers: { ETag: `W/"${v.body.length.toString(16)}-1"` } });
    }
    const q = url.searchParams;
    if (action === 'blob') {
      const k = keyOf(q);
      requests.push({ kind: 'blob', key: k });
      const v = versions[k];
      if (!v) return new Response(JSON.stringify({ exists: false, text: '', size: 0 }));
      if (v.text !== undefined) return new Response(JSON.stringify({ exists: true, text: v.text, size: v.text.length }));
      const size = v.size ?? v.body!.length;
      if (size > 8 << 20) return new Response(JSON.stringify({ exists: true, tooLarge: true, text: '', size }));
      return new Response(JSON.stringify({ exists: true, binary: true, text: '', size, digest: digest(v.body!) }));
    }
    if (action === 'raw') {
      const k = keyOf(q);
      requests.push({ kind: 'raw', key: k, ...(inm ? { inm } : {}) });
      const v = versions[k];
      if (!v?.body) return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
      const etag = etagOf(v);
      if (inm === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
      return new Response(v.body.slice(), { headers: { ETag: etag } });
    }
    if (action === 'status') return new Response(JSON.stringify({ ahead: 0, behind: 0, files: statusFiles }));
    if (action === 'repo') return new Response(JSON.stringify({ root: ROOT, ahead: 0, behind: 0, remotes: [] }));
    return new Response(JSON.stringify({ token: 't' }));
  });
}

const PNG = (s: string) => enc(`\x89PNG\0${s}IEND\xaeB\`\x82`);
const PDF = (s: string) => enc(`%PDF-1.7\n\0${s}\n%%EOF\n`);

describe('binary diffs', () => {
  let host: HTMLDivElement;
  let root: Root;
  const flush = async () => {
    for (let i = 0; i < 6; i++) await act(async () => settle());
  };
  const render = async (view: Record<string, unknown>) => {
    await act(async () =>
      root.render(
        createElement(DiffPane, {
          m: 'm',
          pane: 'view:d1',
          view: { id: 'd1', plugin: 'git', kind: 'diff', repo: ROOT, ...view },
          focused: true,
        }),
      ),
    );
    await flush();
  };
  const button = (label: string) =>
    [...host.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.title === label || b.getAttribute('aria-label') === label || b.textContent?.trim() === label,
    );
  const heads = () => [...host.querySelectorAll('.git-media-head')].map((h) => h.textContent);
  const sides = () => [...host.querySelectorAll<HTMLElement>('.git-media-body')].map((b) => b.dataset.side);
  const layout = () => host.querySelector<HTMLElement>('.git-media')?.dataset.layout;
  const raws = () => requests.filter((r) => r.kind === 'raw').map((r) => r.key);
  const inline = async () => {
    await act(async () => button(t('git.diff.inline'))!.click());
    await flush();
  };

  beforeEach(() => {
    versions = {};
    statusFiles = [];
    requests.length = 0;
    posts.length = 0;
    resetMediaCache();
    resetDiffPrefs();
    useGit.setState({ repos: {} });
    useSettings.setState((st) => {
      const values = { ...st.values };
      delete values[DIFF_FOLD];
      delete values[DIFF_INLINE];
      delete values[DIFF_WORD_WRAP];
      return { values };
    });
    stubFetch();
    const s = useStore.getState();
    s.setViewOnly(false);
    s.setMachines([{ id: 'm', label: 'm', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.mocked(confirmDialog).mockClear();
  });

  it('a PDF changed in the working tree: the index’s beside the working tree’s, scrolling together', async () => {
    versions['index:doc.pdf'] = { body: PDF('old') };
    versions['worktree:doc.pdf'] = { body: PDF('new, longer') };
    await render({ mode: 'worktree', path: 'doc.pdf' });
    expect(layout()).toBe('side');
    expect(heads()).toEqual([
      `${t('git.diff.side.index')}${PDF('old').length} B`,
      `${t('git.diff.side.worktree')}${PDF('new, longer').length} B`,
    ]);
    const pdfs = [...host.querySelectorAll<HTMLElement>('.pdf-stub')];
    expect(pdfs.map((p) => [p.dataset.title, p.dataset.scroll])).toEqual([
      ['/r/doc.pdf', 'linked'],
      ['/r/doc.pdf', 'linked'],
    ]);
    // The index's from the raw route, the working tree's from the file's.
    expect(raws()).toEqual(['index:doc.pdf']);
    expect(requests.filter((r) => r.kind === 'file').map((r) => r.key)).toEqual(['worktree:doc.pdf']);
    // No text: nothing to go through, fold or stage by ranges.
    expect(host.querySelector<HTMLElement>('.git-diff-host')!.hidden).toBe(true);
    for (const label of [
      t('git.diff.next'),
      t('git.diff.fold'),
      t('git.diff.wordWrap'),
      t('git.diff.stageRanges'),
      t('git.diff.discardRanges.button'),
      t('git.diff.save'),
    ])
      expect([label, button(label)]).toEqual([label, undefined]);
    expect(button(t('git.diff.stageFile'))).toBeDefined();
    expect(button(t('git.diff.discardFile'))).toBeDefined();
  });

  it('inline, a PDF is switched between its versions', async () => {
    versions['index:doc.pdf'] = { body: PDF('old') };
    versions['worktree:doc.pdf'] = { body: PDF('new') };
    await render({ mode: 'worktree', path: 'doc.pdf' });
    await inline();
    expect(layout()).toBe('inline');
    expect(sides()).toEqual(['new']);
    expect(host.querySelectorAll('.pdf-stub')).toHaveLength(1);
    const pick = (label: string) =>
      [...host.querySelectorAll<HTMLButtonElement>('.git-media-head [role="radio"]')].find((b) => b.textContent!.startsWith(label))!;
    expect(pick(t('git.diff.side.worktree')).getAttribute('aria-checked')).toBe('true');
    await act(async () => pick(t('git.diff.side.index')).click());
    await flush();
    expect(sides()).toEqual(['old']);
    expect(pick(t('git.diff.side.index')).getAttribute('aria-checked')).toBe('true');
    // Back side by side.
    await act(async () => button(t('git.diff.sideBySide'))!.click());
    await flush();
    expect([layout(), sides()]).toEqual(['side', ['old', 'new']]);
  });

  it('inline, two images are crossfaded with a slider', async () => {
    versions['head:fig.png'] = { body: PNG('old') };
    versions['index:fig.png'] = { body: PNG('new') };
    await render({ mode: 'staged', path: 'fig.png' });
    expect(heads()).toEqual([`HEAD${PNG('old').length} B`, `${t('git.diff.side.index')}${PNG('new').length} B`]);
    expect(raws().sort()).toEqual(['head:fig.png', 'index:fig.png']);
    expect(host.querySelectorAll('img')).toHaveLength(2);
    await inline();
    const layers = () => [...host.querySelectorAll<HTMLElement>('.git-media-layer')].map((l) => [l.dataset.side, l.style.opacity]);
    expect(layers()).toEqual([
      ['old', '0'],
      ['new', '1'],
    ]);
    const fade = host.querySelector<HTMLInputElement>('.git-media-fade')!;
    expect(fade.getAttribute('aria-label')).toBe(t('git.diff.fade'));
    await act(async () => host.querySelector<HTMLButtonElement>('.git-media-pick')!.click());
    expect(layers()).toEqual([
      ['old', '1'],
      ['new', '0'],
    ]);
    // Read once: the cache shows them again.
    expect(raws().sort()).toEqual(['head:fig.png', 'index:fig.png']);
  });

  it('an added image shows only the new version, a deleted one only the old', async () => {
    versions['worktree:new.png'] = { body: PNG('n') };
    await render({ mode: 'worktree', path: 'new.png', untracked: true });
    expect(heads()).toEqual([`${t('git.diff.side.worktree')}${PNG('n').length} B${t('git.diff.added')}`]);
    expect(sides()).toEqual(['new']);
    expect(raws()).toEqual([]);
    // Inline as well.
    await inline();
    expect(sides()).toEqual(['new']);

    await act(async () => root.unmount());
    root = createRoot(host);
    versions['head:gone.png'] = { body: PNG('g') };
    await render({ mode: 'staged', path: 'gone.png' });
    expect(heads()).toEqual([`HEAD${PNG('g').length} B${t('git.diff.deleted')}`]);
    expect(raws()).toEqual(['head:gone.png']);
    expect(button(t('git.diff.unstageFile'))).toBeDefined();
    expect(button(t('git.diff.unstageRanges'))).toBeUndefined();
  });

  it('a commit against its parent, and a compare: both from the raw route', async () => {
    versions['abc1234^1:a/fig.png'] = { body: PNG('p') };
    versions['abc1234:a/fig.png'] = { body: PNG('c') };
    await render({ mode: 'commit', path: 'a/fig.png', rev: 'abc1234' });
    expect(heads()).toEqual([`${t('git.diff.side.parent', { rev: 'abc1234' })}${PNG('p').length} B`, `abc1234${PNG('c').length} B`]);
    expect(raws().sort()).toEqual(['abc1234:a/fig.png', 'abc1234^1:a/fig.png']);
    expect(button(t('git.diff.stageFile'))).toBeUndefined();

    await act(async () => root.unmount());
    root = createRoot(host);
    requests.length = 0;
    versions['1111111aaa:old.pdf'] = { body: PDF('1') };
    versions['2222222bbb:new.pdf'] = { body: PDF('2') };
    await render({ mode: 'compare', path: 'new.pdf', orig: 'old.pdf', rev: '1111111aaa', rev2: '2222222bbb' });
    expect(heads()).toEqual([`1111111${PDF('1').length} B`, `2222222${PDF('2').length} B`]);
    expect(raws().sort()).toEqual(['1111111aaa:old.pdf', '2222222bbb:new.pdf']);
  });

  it('the index’s version is verified when the repository changes, read again when it did', async () => {
    versions['index:fig.png'] = { body: PNG('one') };
    versions['worktree:fig.png'] = { body: PNG('two') };
    await render({ mode: 'worktree', path: 'fig.png' });
    const k = repoKey('m', ROOT);
    const bump = async () => {
      await act(async () => useGit.setState((s) => ({ repos: { ...s.repos, [k]: { ...s.repos[k], version: s.repos[k].version + 1 } } })));
      await flush();
    };
    await bump();
    const index = () => requests.filter((r) => r.kind === 'raw');
    expect(index()).toEqual([
      { kind: 'raw', key: 'index:fig.png' },
      { kind: 'raw', key: 'index:fig.png', inm: etagOf(versions['index:fig.png']) },
    ]);
    versions['index:fig.png'] = { body: PNG('staged') };
    await bump();
    expect(index()).toHaveLength(3);
    expect(heads()[0]).toBe(`${t('git.diff.side.index')}${PNG('staged').length} B`);
  });

  it('a version too large for the hub to send is said so, not read', async () => {
    versions['head:big.pdf'] = { size: MAX_MEDIA_FILE_BYTES + 1 };
    versions['index:big.pdf'] = { body: PDF('small') };
    await render({ mode: 'staged', path: 'big.pdf' });
    expect(host.querySelector('.git-media-body[data-side="old"]')!.textContent).toBe(
      t('git.diff.previewTooLarge', { size: `${((MAX_MEDIA_FILE_BYTES + 1) / 1024 / 1024).toFixed(1)} MB` }),
    );
    expect(raws()).toEqual(['index:big.pdf']);
  });

  it('any other binary file: its sizes, whether its contents changed, staged and discarded whole', async () => {
    versions['index:data.bin'] = { body: enc('\0same') };
    versions['worktree:data.bin'] = { body: enc('\0same') };
    statusFiles = [{ path: 'data.bin', x: '.', y: 'M', kind: 'changed' }];
    await render({ mode: 'worktree', path: 'data.bin' });
    const note = () => host.querySelector('.git-binary')!.textContent;
    expect(note()).toBe(
      `${t('git.diff.binary', { name: 'data.bin' })}${t('git.diff.side.index')}5 B${t('git.diff.side.worktree')}5 B${t('git.diff.content.same')}`,
    );
    expect(host.querySelector('.git-media')).toBeNull();
    expect(button(t('git.diff.inline'))).toBeUndefined();
    versions['worktree:data.bin'] = { body: enc('\0diff') };
    await act(async () => button(t('git.diff.reload'))!.click());
    await flush();
    expect(note()).toContain(t('git.diff.content.changed'));
    await act(async () => button(t('git.diff.stageFile'))!.click());
    await flush();
    expect(posts).toEqual([{ action: 'stage', body: { paths: ['data.bin'], repo: ROOT } }]);
    await act(async () => button(t('git.diff.discardFile'))!.click());
    await flush();
    expect(confirmDialog).toHaveBeenCalledTimes(1);
    expect(posts[1]).toEqual({ action: 'discard', body: { paths: ['data.bin'], untracked: [], repo: ROOT } });
  });

  // A pane hidden (unmounted) with a binary file holds nothing unsaved:
  // it is reused for the next file and closes without asking.
  it('a binary diff keeps no unsaved edit when hidden', async () => {
    versions['index:data.bin'] = { body: enc('\0a') };
    versions['worktree:data.bin'] = { body: enc('\0b') };
    await render({ mode: 'worktree', path: 'data.bin' });
    await act(async () => root.unmount());
    expect(keptEdit('m', 'view:d1')).toBeUndefined();
    expect(dirtyDiffs.has('view:d1')).toBe(false);
    root = createRoot(host);
  });

  it('an SVG that is text is compared as text', async () => {
    versions['index:logo.svg'] = { text: '<svg/>\n' };
    versions['worktree:logo.svg'] = { text: '<svg></svg>\n' };
    // Even with status size/mtime metadata present, SVG still reads blob and diffs as text.
    statusFiles = [{ path: 'logo.svg', x: '.', y: 'M', kind: 'changed', size: 12, mtime: 100 }];
    await render({ mode: 'worktree', path: 'logo.svg' });
    expect(host.querySelector('.git-media')).toBeNull();
    expect(host.querySelector<HTMLElement>('.git-diff-host')!.hidden).toBe(false);
    expect(editor.model!.modified.getValue()).toBe('<svg></svg>\n');
    expect(
      requests
        .filter((r) => r.kind === 'blob')
        .map((r) => r.key)
        .sort(),
    ).toEqual(['index:logo.svg', 'worktree:logo.svg']);
  });

  it('skips worktree gitApi.blob for known binary images/PDFs when status metadata is already present', async () => {
    const img = PNG('large-worktree');
    versions['index:photo.png'] = { body: PNG('old') };
    versions['worktree:photo.png'] = { body: img };
    statusFiles = [{ path: 'photo.png', x: '.', y: 'M', kind: 'changed', size: img.length, mtime: 4200 }];
    const k = repoKey('m', ROOT);
    useGit.setState({
      repos: {
        [k]: {
          status: { ahead: 0, behind: 0, files: statusFiles },
          version: 1,
          refs: 1,
          readAt: Date.now(),
        },
      },
    });
    await render({ mode: 'worktree', path: 'photo.png' });
    expect(layout()).toBe('side');
    expect(heads()).toEqual([`${t('git.diff.side.index')}${PNG('old').length} B`, `${t('git.diff.side.worktree')}${img.length} B`]);
    // Only the index side asked gitApi.blob; worktree reused status metadata and rendered via /file.
    expect(requests.filter((r) => r.kind === 'blob').map((r) => r.key)).toEqual(['index:photo.png']);
    expect(requests.filter((r) => r.kind === 'file').map((r) => r.key)).toEqual(['worktree:photo.png']);

    // Explicit Reload still fetches fresh blobs for both sides.
    requests.length = 0;
    await act(async () => button(t('git.diff.reload'))!.click());
    await flush();
    expect(
      requests
        .filter((r) => r.kind === 'blob')
        .map((r) => r.key)
        .sort(),
    ).toEqual(['index:photo.png', 'worktree:photo.png']);

    // Untracked binary PDF skips blob completely (0 blob requests).
    await act(async () => root.unmount());
    root = createRoot(host);
    requests.length = 0;
    const untrackedPdf = PDF('untracked-doc');
    versions['worktree:new.pdf'] = { body: untrackedPdf };
    statusFiles = [{ path: 'new.pdf', x: '?', y: '?', kind: 'untracked', size: untrackedPdf.length, mtime: 5000 }];
    useGit.setState({
      repos: {
        [k]: {
          status: { ahead: 0, behind: 0, files: statusFiles },
          version: 1,
          refs: 1,
          readAt: Date.now(),
        },
      },
    });
    await render({ mode: 'worktree', path: 'new.pdf', untracked: true });
    expect(heads()).toEqual([`${t('git.diff.side.worktree')}${untrackedPdf.length} B${t('git.diff.added')}`]);
    expect(requests.filter((r) => r.kind === 'blob')).toEqual([]);
    expect(requests.filter((r) => r.kind === 'file').map((r) => r.key)).toEqual(['worktree:new.pdf']);
  });
});

describe('binary diff rules', () => {
  const blob = (o: Partial<GitBlob>): GitBlob => ({ exists: true, text: '', size: 1, ...o });
  it('what each side is, by the mode', () => {
    expect(sideSpecs({ repo: ROOT, path: 'a', mode: 'worktree', untracked: true })).toEqual({ right: { path: 'a', source: 'worktree' } });
    expect(sideSpecs({ repo: ROOT, path: 'b', orig: 'a', mode: 'staged' })).toEqual({
      left: { path: 'a', source: 'head' },
      right: { path: 'b', source: 'index' },
    });
    expect(sideSpecs({ repo: ROOT, path: 'a', mode: 'commit', rev: 'c', parent: 2 }).left).toEqual({ path: 'a', source: 'c', parent: 2 });
    expect(sideLabel({ path: 'a', source: 'abcdef0123', parent: 2 })).toBe(t('git.diff.side.parentN', { rev: 'abcdef0', n: 2 }));
  });
  it('media when every version there is an image or a PDF', () => {
    const spec = (path: string) => ({ path, source: 'head' });
    const sides = (l: GitBlob, r: GitBlob, lp = 'a.png', rp = lp) => ({ left: l, right: r, leftSpec: spec(lp), rightSpec: spec(rp) });
    expect(binaryKind(sides(blob({ binary: true }), blob({ binary: true })))).toBe('media');
    expect(binaryKind(sides(blob({ exists: false }), blob({ binary: true }), 'a.pdf'))).toBe('media');
    // Too large to compare as text: a PDF is still shown.
    expect(binaryKind(sides(blob({ tooLarge: true }), blob({ tooLarge: true }), 'a.pdf'))).toBe('media');
    expect(binaryKind(sides(blob({ tooLarge: true }), blob({ tooLarge: true }), 'a.txt'))).toBeUndefined();
    expect(binaryKind(sides(blob({ binary: true }), blob({ binary: true }), 'a.png', 'a.bin'))).toBe('binary');
    expect(binaryKind(sides(blob({}), blob({}), 'a.svg'))).toBeUndefined();
  });
  it('whether the contents changed', () => {
    expect(contentChange(blob({ exists: false }), blob({}))).toBe('added');
    expect(contentChange(blob({}), blob({ exists: false }))).toBe('deleted');
    expect(contentChange(blob({ size: 1 }), blob({ size: 2 }))).toBe('changed');
    expect(contentChange(blob({ digest: 'a' }), blob({ digest: 'b' }))).toBe('changed');
    expect(contentChange(blob({ digest: 'a' }), blob({ digest: 'a' }))).toBe('same');
    // A node of an earlier release tells no digest: the same size says nothing.
    expect(contentChange(blob({}), blob({}))).toBeUndefined();
  });
});

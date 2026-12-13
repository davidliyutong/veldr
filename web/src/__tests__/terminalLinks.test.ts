// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://veldr.localhost/"}
//
// Which URLs of a terminal's output may be opened (terminal/links.ts
// safeUrl, openLink): absolute http(s) with `//` or mailto, as the browser
// will resolve them, never the app's own address (the page's origin,
// https://<slug>.localhost, and the names below it, under any scheme and
// port).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_SLUG } from '../brand';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import {
  findFilePaths,
  formatPathLocation,
  isLikelyFilePath,
  linksAround,
  parseInlineFilePath,
  parseLocation,
  safeUrl,
  type RowText,
} from '../terminal/links';
import { openLink } from '../terminal/openLink';
import * as L from '../workbench/layout';
import { useStore } from '../state/store';
import type { MachineState } from '../lib/machine';
import { useSettings } from '../settings';
import { definePlugins } from '../plugins/registry';
import { filesPlugin } from '../plugins/files';
import { useTree } from '../plugins/files/tree';
import { vscodePlugin } from '../plugins/vscode';
import { surfaceMenu } from '../commands/menus';
import { isItem } from '../contextMenu';
import { FakeHub, settle } from './fakeTerms';
import { vscodeOn } from './fakeSettings';

describe('safeUrl', () => {
  const cases: [string, boolean][] = [
    ['https://a.example/x', true],
    ['http://a.example', true],
    ['mailto:a@b.example', true],
    ['http://localhost:3001/', true],
    ['http:/api/x', false],
    ['http:x', false],
    ['https:/x', false],
    ['https:x', false],
    [`https://${APP_SLUG}.localhost/api/m/x/hc/stop`, false],
    [`HTTPS://${APP_SLUG.toUpperCase()}.LOCALHOST`, false],
    [`http://${APP_SLUG}.localhost:3000/`, false],
    [`https://${APP_SLUG}.localhost./`, false],
    [`https://h1.hub.${APP_SLUG}.localhost/`, false],
    // No hub listens on the loopback: every port is another program's,
    // another host another computer.
    ['http://localhost:3000/api/m/x/hc/stop', true],
    ['http://127.0.0.1:3000/api/m/x/hc/stop', true],
    ['https://localhost:3000/', true],
    ['http://app.localhost:3000/', true],
    ['http://127.0.0.1:3001/', true],
    ['http://127.0.0.1/', true],
    ['http://[::1]:8080/', true],
    ['http://192.168.1.5:3000/', true],
    ['http://a.example:3000/', true],
    ['http://localhost.a.example:3000/', true],
    ['javascript:alert(1)', false],
    ['file:///etc/passwd', false],
    ['//a.example/x', false],
    ['/api/x', false],
    ['', false],
  ];
  it.each(cases)('%j', (url, want) => expect(safeUrl(url)).toBe(want));
});

describe('openLink', () => {
  let open: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    open = vi.spyOn(window, 'open').mockReturnValue(null);
  });
  afterEach(() => open.mockRestore());

  it('opens the URL as the browser will resolve it', () => {
    openLink({ kind: 'url', text: 'HTTPS://A.EXAMPLE' }, { m: 'a' });
    expect(open).toHaveBeenCalledWith('https://a.example/', '_blank', 'noopener,noreferrer');
  });

  it('opens nothing that is relative to the page or on its origin', () => {
    for (const text of [
      'http:/api/x',
      'http:x',
      'https:/x',
      `https://${APP_SLUG}.localhost/api/x`,
      `http://${APP_SLUG}.localhost:3000/api/x`,
      `https://h1.hub.${APP_SLUG}.localhost/api/x`,
      'javascript:alert(1)',
    ])
      openLink({ kind: 'url', text }, { m: 'a' });
    expect(open).not.toHaveBeenCalled();
  });
});

describe('openLink default file routing (File Explorer preview vs VS Code)', () => {
  let hub: FakeHub;
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  /** The folders the machine has, as its stat answers. */
  let folders: string[] = [];

  beforeEach(async () => {
    posts.length = 0;
    folders = [];
    definePlugins([vscodePlugin, filesPlugin]);
    vscodeOn();
    useSettings.setState((s) => ({
      values: {
        ...s.values,
        'plugins.files.enabled': { value: true, source: 'default' },
        'files.openLinks': { value: 'editor', source: 'default' },
      },
    }));
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.endsWith('/files/stat')) {
        const entries = (body.paths as string[]).map((path) => ({ path, exists: true, is_dir: folders.includes(path), size: 0, mtime: 0 }));
        return new Response(JSON.stringify({ entries }), { status: 200 });
      }
      if (url.includes('/files/list')) return new Response(JSON.stringify({ entries: [] }), { status: 200 });
      posts.push({ url, body });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    hub = new FakeHub();
    hub.machine('a', [FakeHub.term('s1', { cwd: '/home/u/proj' })], {
      version: 2,
      workspaces: [{ id: 'w1', name: '', cwd: '/home/u/proj', tabs: [{ root: { terminal: 's1' }, focused: 's1' }], selected: 0 }],
      selected: 0,
    });
    hub.install();
    const s = useStore.getState();
    s.setViewOnly(false);
    s.setMachines([{ id: 'a', label: 'a', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
    s.selectMachine('a');
    hub.model.subscribe('a');
    await settle();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('opens terminal file links in the File Explorer preview editor by default with line ranges', async () => {
    openLink(
      { kind: 'path', text: 'configs/simple_plane/hardware/local/mvtrack.yaml:17-20' },
      { m: 'a', pane: 's1', cwd: '/home/u/proj', home: '/home/u' },
    );
    await settle();
    const ws = hub.model.layout('a')!.workspaces[0];
    const editors = L.pluginViews(ws, 'files', 'editor');
    expect(editors).toHaveLength(1);
    expect(editors[0].view).toMatchObject({
      plugin: 'files',
      kind: 'editor',
      path: '/home/u/proj/configs/simple_plane/hardware/local/mvtrack.yaml',
      preview: true,
      line: 17,
      col: 1,
      endLine: 20,
    });
    // Did not launch or bridge into VS Code.
    expect(L.codeViews(ws)).toHaveLength(0);
    expect(posts).toEqual([]);
  });

  it('opens a file beside the terminal, where the next link replaces it', async () => {
    const ctx = { m: 'a', pane: 's1', cwd: '/home/u/proj', home: '/home/u' };
    openLink({ kind: 'path', text: 'src/a.ts' }, ctx);
    await settle();
    let ws = hub.model.layout('a')!.workspaces[0];
    expect(ws.tabs).toHaveLength(1);
    expect(ws.tabs[0].root).toMatchObject({ split: 'horizontal', children: [{ terminal: 's1' }, {}] });
    expect(L.pluginViews(ws, 'files', 'editor').map((v) => v.view)).toMatchObject([{ path: '/home/u/proj/src/a.ts', preview: true }]);
    openLink({ kind: 'path', text: 'src/b.ts' }, ctx);
    await settle();
    ws = hub.model.layout('a')!.workspaces[0];
    expect(ws.tabs).toHaveLength(1);
    expect(L.pluginViews(ws, 'files', 'editor').map((v) => v.view.path)).toEqual(['/home/u/proj/src/b.ts']);
  });

  it('shows a folder expanded in the explorer instead of an editor', async () => {
    folders = ['/home/u/proj/configs'];
    openLink({ kind: 'path', text: 'configs' }, { m: 'a', pane: 's1', cwd: '/home/u/proj', home: '/home/u' });
    await vi.waitFor(() => expect(useTree.getState().m).toBe('a'));
    const ws = hub.model.layout('a')!.workspaces[0];
    expect(L.pluginViews(ws, 'files', 'editor')).toHaveLength(0);
    expect(ws.tabs[0].root).toEqual({ terminal: 's1' });
    const tree = useTree.getState();
    expect(tree.m).toBe('a');
    expect(tree.expanded['/home/u/proj/configs']).toBe(true);
    expect(tree.selection).toEqual(['/home/u/proj/configs']);
  });

  it('routes to VS Code when files.openLinks is set to vscode', async () => {
    useSettings.setState((s) => ({
      values: { ...s.values, 'files.openLinks': { value: 'vscode', source: 'global' } },
    }));
    openLink({ kind: 'path', text: 'src/main.ts:12:4' }, { m: 'a', pane: 's1', cwd: '/home/u/proj', home: '/home/u' });
    await settle();
    const ws = hub.model.layout('a')!.workspaces[0];
    expect(L.pluginViews(ws, 'files', 'editor')).toHaveLength(0);
    expect(L.codeViews(ws)).toHaveLength(1);
    expect(posts[0].body).toMatchObject({ cmd: 'openFile', path: '/home/u/proj/src/main.ts', line: 12, col: 4 });
  });

  it('keeps right-click Open in VS Code working even when default Cmd+Click opens File Explorer preview', async () => {
    const entries = surfaceMenu({
      ctx: { m: 'a', pane: 's1', cwd: '/home/u/proj', home: '/home/u' },
      link: { kind: 'path', text: 'src/app.ts:10-20' },
    });
    const previewItem = entries.filter(isItem).find((i) => i.label.includes('Preview'))!;
    const codeItem = entries.filter(isItem).find((i) => i.label.includes('VS Code'))!;
    previewItem.run!();
    await settle();
    const ws = hub.model.layout('a')!.workspaces[0];
    expect(L.pluginViews(ws, 'files', 'editor')[0].view).toMatchObject({
      path: '/home/u/proj/src/app.ts',
      preview: true,
      line: 10,
      endLine: 20,
    });
    codeItem.run!();
    await settle();
    expect(L.codeViews(hub.model.layout('a')!.workspaces[0])).toHaveLength(1);
    expect(posts[0].body).toMatchObject({ cmd: 'openFile', path: '/home/u/proj/src/app.ts', line: 10 });
  });
});

function mkRow(text: string, cols = text.length, opts: { wrap?: boolean; writtenEnd?: number } = {}): RowText {
  const colOf: number[] = [];
  let c = 0;
  for (let i = 0; i < text.length; i++) {
    colOf.push(c);
    // Treat CJK ideographs as double-width cells for realistic column mapping.
    c += text.charCodeAt(i) > 0x2e80 ? 2 : 1;
  }
  while (c < cols) {
    colOf.push(c);
    text += ' ';
    c++;
  }
  colOf.push(cols);
  return { text, colOf, ...opts };
}

describe('linksAround on narrow screens and wrapped rows', () => {
  it('joins soft-wrapped paths with trailing unwritten padding before wide CJK chars', () => {
    const line0 = '看 /Users/alice/Projects/webh';
    const rows = [mkRow(line0, 32, { wrap: true, writtenEnd: line0.length }), mkRow('erdr/web/src/terminal/links.ts', 32)];
    const links = linksAround(0, 0, rows.length, (y) => rows[y]);
    expect(links.map((l) => l.text)).toEqual(['/Users/alice/Projects/webherdr/web/src/terminal/links.ts']);
    expect(links[0].cells).toHaveLength(2);
    // Hovering the second row finds the same full path.
    expect(linksAround(1, 0, rows.length, (y) => rows[y]).map((l) => l.text)).toEqual([
      '/Users/alice/Projects/webherdr/web/src/terminal/links.ts',
    ]);
  });

  it('preserves explicit trailing spaces on soft-wrapped rows so separate words do not glue', () => {
    const rows = [mkRow('open src/app.ts ', 16, { wrap: true, writtenEnd: 16 }), mkRow('then run tests', 16)];
    const links = linksAround(0, 0, rows.length, (y) => rows[y]);
    expect(links.map((l) => l.text)).toEqual(['src/app.ts']);
  });

  it('joins paths wrapped inside TUI box borders and right-padded narrow columns', () => {
    const boxed = [mkRow('│ /Users/alice/Projects/web │', 29), mkRow('│ herdr/web/src/vt/pane.ts  │', 29)];
    expect(linksAround(0, 0, boxed.length, (y) => boxed[y]).map((l) => l.text)).toEqual([
      '/Users/alice/Projects/webherdr/web/src/vt/pane.ts',
    ]);

    const padded = [mkRow('  /Users/alice/Projects/web', 30), mkRow('  herdr/web/src/vt/pane.ts:42', 30)];
    expect(linksAround(1, 0, padded.length, (y) => padded[y]).map((l) => l.text)).toEqual([
      '/Users/alice/Projects/webherdr/web/src/vt/pane.ts:42',
    ]);
  });

  it('joins narrow slash-wrapped paths without gluing prose after a complete filename', () => {
    const slashWrap = [mkRow('  /Users/alice/Projects/', 28), mkRow('  webherdr/src/main.ts', 28)];
    expect(linksAround(0, 0, slashWrap.length, (y) => slashWrap[y]).map((l) => l.text)).toEqual([
      '/Users/alice/Projects/webherdr/src/main.ts',
    ]);

    const prose = [mkRow('  Please check src/app.ts', 28), mkRow('  and verify line 10', 28)];
    expect(linksAround(0, 0, prose.length, (y) => prose[y]).map((l) => l.text)).toEqual(['src/app.ts']);
  });

  it('preserves column-0 spaces on soft-wrapped continuation rows so following words do not glue onto links', () => {
    const url = 'https://example.com/exact';
    const rows = [mkRow(url, url.length, { wrap: true, writtenEnd: url.length }), mkRow(' nextword here', url.length)];
    expect(linksAround(0, 0, rows.length, (y) => rows[y]).map((l) => l.text)).toEqual([url]);
    expect(linksAround(1, 0, rows.length, (y) => rows[y])).toEqual([]);
  });

  it('does not bridge links across a blank TUI box-bordered row', () => {
    const rows = [
      mkRow('│ /Users/alice/Projects/app.ts │', 32),
      mkRow('│                              │', 32),
      mkRow('│ /Users/alice/Projects/other  │', 32),
    ];
    expect(linksAround(0, 0, rows.length, (y) => rows[y]).map((l) => l.text)).toEqual(['/Users/alice/Projects/app.ts']);
    expect(linksAround(1, 0, rows.length, (y) => rows[y])).toEqual([]);
    expect(linksAround(2, 0, rows.length, (y) => rows[y]).map((l) => l.text)).toEqual(['/Users/alice/Projects/other']);

    const tight = [mkRow('│ src/a.ts│', 11), mkRow('│   │      ', 11), mkRow('│ src/b.ts│', 11)];
    expect(linksAround(0, 0, tight.length, (y) => tight[y]).map((l) => l.text)).toEqual(['src/a.ts']);
    expect(linksAround(2, 0, tight.length, (y) => tight[y]).map((l) => l.text)).toEqual(['src/b.ts']);
  });
});

describe('reusable file path & location helpers', () => {
  it('parses line, column and range location suffixes', () => {
    expect(parseLocation('src/a.ts:42')).toEqual({ path: 'src/a.ts', line: 42, col: undefined });
    expect(parseLocation('src/a.ts:42:7')).toEqual({ path: 'src/a.ts', line: 42, col: 7 });
    expect(parseLocation('src/a.ts:10-20')).toEqual({ path: 'src/a.ts', line: 10, col: undefined, endLine: 20 });
    expect(parseLocation('src/a.ts#L12')).toEqual({ path: 'src/a.ts', line: 12, col: undefined });
    expect(parseLocation('src/a.ts#L12-L20')).toEqual({ path: 'src/a.ts', line: 12, col: undefined, endLine: 20 });
    expect(parseLocation('src/a.ts(12,5)')).toEqual({ path: 'src/a.ts', line: 12, col: 5 });
    expect(formatPathLocation({ path: '/p/a.ts' })).toBe('/p/a.ts');
    expect(formatPathLocation({ path: '/p/a.ts', line: 12 })).toBe('/p/a.ts:12');
    expect(formatPathLocation({ path: '/p/a.ts', line: 12, col: 5 })).toBe('/p/a.ts:12:5');
  });

  it('finds unambiguous file paths in prose with CJK boundaries while rejecting common false positives', () => {
    const prose =
      '查看src/foo.ts:42，编辑/abs/path.rs和./README.md以及~/dir/file.py。忽略and/or、yes/no、Cmd/Ctrl、2026/12/05、text/html、/compact、console.log、Node.js、checksum.md5和https://example.com/src/web.ts。';
    const found = findFilePaths(prose, { mode: 'prose' });
    expect(found.map((m) => ({ text: m.text, path: m.path, line: m.line }))).toEqual([
      { text: 'src/foo.ts:42', path: 'src/foo.ts', line: 42 },
      { text: '/abs/path.rs', path: '/abs/path.rs', line: undefined },
      { text: './README.md', path: './README.md', line: undefined },
      { text: '~/dir/file.py', path: '~/dir/file.py', line: undefined },
    ]);
    // Respects maxLinks cap.
    expect(findFilePaths('a/b.ts c/d.ts e/f.ts', { mode: 'prose', maxLinks: 2 })).toHaveLength(2);
  });

  it('recognizes compiler and Python traceback locations in tool output mode', () => {
    const out = '  File "/Users/alice/app.py", line 42\n  at render (web/src/ToolCall.tsx:254:12)';
    const found = findFilePaths(out, { mode: 'output' });
    expect(found.map((m) => ({ path: m.path, line: m.line, col: m.col }))).toEqual([
      { path: '/Users/alice/app.py', line: 42, col: undefined },
      { path: 'web/src/ToolCall.tsx', line: 254, col: 12 },
    ]);
  });

  it('parses inline code file paths cleanly and rejects non-paths', () => {
    expect(parseInlineFilePath('src/foo.ts:42:3')).toEqual({ path: 'src/foo.ts', line: 42, col: 3 });
    expect(parseInlineFilePath('README.md')).toEqual({ path: 'README.md' });
    expect(parseInlineFilePath('Makefile:12')).toEqual({ path: 'Makefile', line: 12, col: undefined });
    expect(parseInlineFilePath('file:///abs/foo.ts#L10-L20')).toEqual({
      path: '/abs/foo.ts',
      line: 10,
      col: undefined,
      endLine: 20,
    });
    expect(parseInlineFilePath('~/dir/file.py')).toEqual({ path: '~/dir/file.py' });
    for (const bad of ['inline', 'console.log', 'and/or', 'text/html', '/compact', 'const x = 1;', 'https://example.com/a.ts']) {
      expect(parseInlineFilePath(bad), bad).toBeUndefined();
    }
    expect(isLikelyFilePath('2026/12/05', 'prose')).toBe(false);
    expect(isLikelyFilePath('/abs/path.rs', 'prose')).toBe(true);
  });
});

// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://veldr.localhost/"}
//
// Which URLs of a terminal's output may be opened (terminal/links.ts
// safeUrl, openLink): absolute http(s) with `//` or mailto, as the browser
// will resolve them, never the app's own address (the page's origin,
// https://<slug>.localhost, and the names below it, under any scheme and
// port).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_SLUG } from '@workspace/client-core/brand';

import {
  findFilePaths,
  formatPathLocation,
  isLikelyFilePath,
  linksAround,
  parseInlineFilePath,
  parseLocation,
  safeUrl,
  selectedLink,
  type RowText,
} from '@workspace/terminal/links';
import { openLink } from '../../terminal/openLink';
import * as L from '../../core/layout';
import { t } from '../../i18n';
import { FileOpenerService, serviceRegistry } from '../../plugin-host/platform';
import { useSettings } from '../../core/settings';
import { withPlugins } from '../fixtures';
import { filesPlugin } from '../../../../plugins/files/ui';
import { vscodePlugin } from '../../../../plugins/vscode/ui';
import { surfaceMenu } from '../../commands/menus';
import { isItem } from '@workspace/ui/contextMenu';
import { type FakeHub, settle, terminalWorkspace } from '../fakeTerms';
import { vscodeOn } from '../fakeSettings';

describe('terminal URL detection and opening without a browser plugin', () => {
  const cases: [string, boolean][] = [
    ['HTTPS://A.EXAMPLE', true],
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
  it.each(cases)('%j', (text, allowed) => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    expect(safeUrl(text)).toBe(allowed);
    openLink({ kind: 'url', text }, { m: 'a' });
    if (allowed) expect(open).toHaveBeenCalledWith(new URL(text).href, '_blank', 'noopener,noreferrer');
    else expect(open).not.toHaveBeenCalled();
  });
  afterEach(() => vi.restoreAllMocks());
});

describe('terminal links with File Explorer and VS Code both active', () => {
  const ctx = { m: 'a', pane: 's1', cwd: '/home/u/proj', home: '/home/u' };
  const link = { kind: 'path' as const, text: 'src/app.ts:10-20' };
  let hub: FakeHub;
  const workspace = () => hub.model.layout(ctx.m)!.workspaces[0];
  const editors = () => L.pluginViews(workspace(), 'files', 'editor').map((v) => v.view);
  const items = () => surfaceMenu({ ctx, link }).filter(isItem);
  const preview = t('link.menuPreview', { name: 'app.ts' });
  withPlugins([vscodePlugin, filesPlugin]);

  beforeEach(async () => {
    const { values } = useSettings.getState();
    useSettings.setState({ values: {} });
    vscodeOn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ ok: true })),
    );
    hub = await terminalWorkspace(ctx.m, ctx.pane, 'w1', ctx.cwd);
    return () => {
      useSettings.setState({ values });
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    };
  });

  it('routes a range to the side editor by default and a location to VS Code by preference', async () => {
    openLink(link, ctx);
    await settle();
    expect(editors()).toMatchObject([{ path: '/home/u/proj/src/app.ts', preview: true, line: 10, col: 1, endLine: 20 }]);
    expect(L.codeViews(workspace())).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalled();

    useSettings.setState((s) => ({ values: { ...s.values, 'files.openLinks': { value: 'vscode', source: 'global' } } }));
    openLink({ kind: 'path', text: 'src/main.ts:12:4' }, ctx);
    await settle();
    expect(editors()).toHaveLength(1);
    expect(L.codeViews(workspace())).toHaveLength(1);
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0]![1]?.body))).toMatchObject({
      cmd: 'openFile',
      path: '/home/u/proj/src/main.ts',
      line: 12,
      col: 4,
    });
  });

  it('offers both explicit actions regardless of the default', async () => {
    const entries = items();
    entries.find((e) => e.label === preview)!.run!();
    await settle();
    expect(editors()).toMatchObject([{ path: '/home/u/proj/src/app.ts', preview: true, line: 10, endLine: 20 }]);
    entries.find((e) => e.label === t('code.openNamed', { name: 'app.ts' }))!.run!();
    await settle();
    expect(L.codeViews(workspace())).toHaveLength(1);
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0]![1]?.body))).toMatchObject({
      cmd: 'openFile',
      path: '/home/u/proj/src/app.ts',
      line: 10,
    });
  });

  it('retires menu actions when the opener is republished or the source pane closes', async () => {
    const opener = serviceRegistry.peek(FileOpenerService)!;
    const open = vi.spyOn(opener, 'openEditor');
    const reveal = vi.spyOn(opener, 'revealInExplorer');
    const previous = items();
    serviceRegistry.provide(FileOpenerService, opener);
    previous.find((e) => e.label === preview)!.run!();
    previous.find((e) => e.label === t('menu.revealInExplorer'))!.run!();
    expect(open).not.toHaveBeenCalled();
    expect(reveal).not.toHaveBeenCalled();

    const browser = vi.spyOn(window, 'open').mockReturnValue(null);
    const url = 'https://example.com/';
    const visit = surfaceMenu({ ctx, link: { kind: 'url', text: url } })
      .filter(isItem)
      .find((e) => e.label === t('link.menuOpenUrl', { url }))!;
    items().find((e) => e.label === t('code.openNamed', { name: 'app.ts' }))!.run!();
    hub.model.mutate(ctx.m, (layout) => L.closePane(layout, ctx.pane));
    visit.run!();
    await settle();
    expect(browser).not.toHaveBeenCalled();
    expect(L.codeViews(workspace())).toHaveLength(0);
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

  /** The links' texts found from each row. */
  const perRow = (cols: number, ...lines: string[]) => {
    const rows = lines.map((l) => mkRow(l, cols));
    return rows.map((_, y) => linksAround(y, 0, rows.length, (r) => rows[r]).map((l) => l.text));
  };

  it.each([
    ['a tool header', 40, ['⏺ Update(/Users/alice/Projects/webherd', '  r/src/links.ts)'], '/Users/alice/Projects/webherdr/src/links.ts'],
    ['a list item', 32, ['- /Users/alice/Projects/webherd', '  r/src/main.ts'], '/Users/alice/Projects/webherdr/src/main.ts'],
    ['a hyphen', 40, ['• Edited packages/terminal/src/my-', '  component.ts'], 'packages/terminal/src/my-component.ts'],
    [
      'a row without separators',
      31,
      ['  /Users/alice/averylongfilen', '  amewithoutanybreakwhatsoeve', '  rhere.ts'],
      '/Users/alice/averylongfilenamewithoutanybreakwhatsoeverhere.ts',
    ],
    ['a last row that is a plain word', 31, ['  /Users/alice/Projects/webher', '  dr'], '/Users/alice/Projects/webherdr'],
    ['an extension', 14, ['/tmp/one/aa.js', 'on:42'], '/tmp/one/aa.json:42'],
    ['a line number', 17, ['/tmp/one/aa.ts:12', '3:4'], '/tmp/one/aa.ts:123:4'],
  ])('joins a path wrapped at %s', (_, cols, lines, path) => {
    expect(perRow(cols, ...lines)).toEqual(lines.map(() => [path]));
  });

  it.each([
    ['in an indented list', 22, ['  src/term/aaa.ts', '  src/term/bbb.ts']],
    ['that fill the row', 15, ['src/term/aaa.ts', 'src/term/bbb.ts']],
    ['of standalone filenames', 22, ['conversationHistory.ts', 'conversationView.tsx']],
    ['from the root', 14, ['/tmp/one/aa.ts', '/tmp/two/bb.ts']],
    ['of directories', 16, ['  src/term/aaa', '  src/term/bbb']],
  ])('keeps the paths of successive rows apart %s', (_, cols, lines) => {
    expect(perRow(cols, ...lines)).toEqual(lines.map((l) => [l.trim()]));
  });

  it.each([80, 120])('preserves locations split anywhere across a %i-column row', (width) => {
    const file = 'packages/session-views/src/conversation/Composer.tsx';
    for (const location of [':123:4-125:8', ':L23C8-L40C10', '#L23C8-L40C10', '(123,4-125,8)']) {
      for (let i = 0; i < location.length; i++) {
        const first = (file + location.slice(0, i)).padStart(width);
        const second = '  ' + location.slice(i) + ' error';
        expect(perRow(width, first, second), first + '\n' + second).toEqual([[file + location], [file + location]]);
      }
    }
  });

  it('distinguishes a directory listing from a path broken at a slash', () => {
    const width = 80;
    const dir = '/Users/alice/Projects/workspace-app/plugins/chat/machine/__tests__/acp/testdata';
    for (const folder of [dir, dir + 's']) {
      expect(perRow(width, folder, '  fakeagent.ts')).toEqual([[folder], ['fakeagent.ts']]);
      expect(perRow(width, folder, '  src/test.ts')).toEqual([[folder], ['src/test.ts']]);
      expect(perRow(width, folder, '/etc/config.json')).toEqual([[folder], ['/etc/config.json']]);
      expect(perRow(width, folder, '  is the directory')).toEqual([[folder], []]);
    }
    expect(perRow(width, dir + '/', '  fakeagent.ts')).toEqual([[dir + '/fakeagent.ts'], [dir + '/fakeagent.ts']]);
  });

  it.each(['packages/terminal/tsconfig.json:37', 'https://example.org/views/search?q=terminal&file=abc.ts'])(
    'reassembles a delimited target with right padding even when it would fit on a fresh row: %s',
    (target) => {
      for (let i = target.indexOf('/') + 1; i < target.length; i++) {
        const first = ('Open(' + target.slice(0, i)).padStart(78);
        const second = '  ' + target.slice(i) + ')';
        expect(perRow(80, first, second), first + '\n' + second).toEqual([[target], [target]]);
      }
    },
  );

  it('matches complete bare extensions without turning a filename prefix into a link', () => {
    expect(perRow(80, 'View.tsx:4 options.jsonc guide.mdx header.hpp view.tsbuildinfo file.ts.bak')).toEqual([
      ['View.tsx:4', 'options.jsonc', 'guide.mdx', 'header.hpp'],
    ]);
  });

  it('does not join prose onto a path that ends its row', () => {
    expect(perRow(16, '  see src/app.ts', '  and then')).toEqual([['src/app.ts'], []]);
    expect(perRow(20, '  see src/app.ts.', '  Next thing')).toEqual([['src/app.ts'], []]);
    expect(perRow(33, '  /Users/alice/Projects/webherdr', '  is the directory')).toEqual([['/Users/alice/Projects/webherdr'], []]);
  });

  it('drops box borders around a selected link and rejects selections with multiple paths', () => {
    expect(selectedLink('│ /Users/alice/web │\r\n│ herdr/a.ts       │')?.text).toBe('/Users/alice/webherdr/a.ts');
    expect(selectedLink('│ src/one.ts │\n│ src/two.ts │')).toBeUndefined();
    expect(selectedLink('src/one.ts' + ' '.repeat(768) + 'src/two.ts')).toBeUndefined();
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

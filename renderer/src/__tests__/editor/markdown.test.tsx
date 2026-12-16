// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://veldr.localhost/"}
//
// Rendered Markdown: what links and images may point to (the text is not
// trusted), the elements it produces, code colors, formulas, Mermaid
// diagrams (mermaid itself mocked: jsdom has no layout) and tables.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
// The desktop app's transcript menu, find, links and machines' images.
import '../../app/desktopHosts';
import { APP_SLUG } from '@workspace/client-core/brand';

const renderMath = vi.fn(async (tex: string, display: boolean) => `<span class="katex-mock">${display ? 'D' : 'I'}:${tex}</span>`);
vi.mock('@workspace/terminal/mathRender', () => ({
  cachedMath: () => undefined,
  renderMath: (tex: string, display: boolean) => renderMath(tex, display),
}));

/** What mermaid makes of a source: HTML-serialized SVG, as its render does. */
const fakeSvg = (id: string, text: string) =>
  `<svg id="${id}" width="100%" xmlns="http://www.w3.org/2000/svg" style="max-width: 120.5px;" viewBox="0 0 120.5 80" ` +
  `role="graphics-document document"><style>#${id} .node rect{fill:#333}</style><g><text>${text.length}</text>` +
  `<foreignObject width="10" height="10"><div>a<br>b</div></foreignObject></g></svg>`;
const mermaidRender = vi.fn(async (id: string, text: string) => ({ svg: fakeSvg(id, text), diagramType: 'flowchart-v2' }));
const mermaidInitialize = vi.fn();
vi.mock('mermaid', () => ({
  default: {
    initialize: (config: unknown) => mermaidInitialize(config),
    render: (id: string, text: string) => mermaidRender(id, text),
  },
}));

import {
  imageSource,
  isMarkdownPath,
  parseImageDimension,
  relativePath,
  resolveMarkdownFileHref,
  safeLink,
} from '@workspace/session-views/markdown/links';
import { isItem, useMenu } from '@workspace/ui/contextMenu';
import { definePlugins } from '../../plugin-host/registry';
import { pathMenuPlugin } from '../fixtures';
import { Markdown, type MarkdownProps } from '@workspace/session-views/markdown/Markdown';
import { loadMarkdownPackages } from '@workspace/session-views/markdown/packages';
import { parseFrontmatter } from '@workspace/session-views/markdown/MarkdownBody';
import { displayMath } from '@workspace/session-views/markdown/math';
import { StreamMarkdown } from '@workspace/session-views/markdown/StreamMarkdown';
import { isOpenFence, streamBlocks } from '@workspace/session-views/markdown/streaming';
import { MERMAID_MAX_EDGES, MERMAID_MAX_SOURCE, MERMAID_SETTLE_MS, svgImage } from '@workspace/session-views/markdown/mermaidRender';
import { t } from '../../i18n';
import { tooltipText } from '@workspace/ui/testing';

describe('safeLink', () => {
  const cases: [string, string | undefined][] = [
    ['https://a.example/x?y=1#z', 'https://a.example/x?y=1#z'],
    // As the browser will resolve it.
    ['http://a.example', 'http://a.example/'],
    ['HTTPS://A.EXAMPLE', 'https://a.example/'],
    [' \thttps://a.example/a b', 'https://a.example/a%20b'],
    // Relative to the page in a browser, not absolute.
    ['http:/api/x', undefined],
    ['http:x', undefined],
    ['https:/x', undefined],
    ['https:x', undefined],
    ['http:\\\\evil.example', undefined],
    // The app's own address (the page's origin), by any spelling, scheme
    // and port, and the names below it.
    [`https://${APP_SLUG}.localhost/api/m/x/hc/stop`, undefined],
    [`HTTPS://${APP_SLUG.toUpperCase()}.LOCALHOST/`, undefined],
    [`https://${APP_SLUG}.localhost`, undefined],
    [`http://${APP_SLUG}.localhost:3000/`, undefined],
    [`https://h1.hub.${APP_SLUG}.localhost/`, undefined],
    // No hub listens on the loopback: its addresses are other programs'.
    ['http://localhost:3000/', 'http://localhost:3000/'],
    ['http://127.0.0.1:3000/api/m/x/hc/stop', 'http://127.0.0.1:3000/api/m/x/hc/stop'],
    ['http://[::1]:3000/', 'http://[::1]:3000/'],
    ['http://192.168.1.5:3000/', 'http://192.168.1.5:3000/'],
    ['mailto:a@b.example', 'mailto:a@b.example'],
    ['javascript:alert(1)', undefined],
    ['JaVaScRiPt:alert(1)', undefined],
    [' \tjava\nscript:alert(1)', undefined],
    ['data:text/html,<script>alert(1)</script>', undefined],
    ['vbscript:msgbox(1)', undefined],
    ['file:///etc/passwd', undefined],
    ['//evil.example/x', undefined],
    ['/api/m/x/hc/stop', undefined],
    ['#top', undefined],
    ['img/a.png', undefined],
    ['foo://bar', undefined],
    ['', undefined],
  ];
  it.each(cases)('%j', (href, want) => expect(safeLink(href)).toBe(want));
});

describe('relativePath', () => {
  const cases: [string, string, string | undefined][] = [
    ['a.md', '/home/u', '/home/u/a.md'],
    ['./a.md', '/home/u', '/home/u/a.md'],
    ['../a.md', '/home/u', '/home/a.md'],
    ['sub/../b/c.md#sec', '/home/u', '/home/u/b/c.md'],
    ['a.md?x=1#y', '/', '/a.md'],
    ['my%20file.md', '/d', '/d/my file.md'],
    ['../../../../etc/passwd', '/home/u', '/etc/passwd'],
    ['a.md', '/', '/a.md'],
    ['#frag', '/d', undefined],
    ['/abs/path', '/d', undefined],
    ['//host/x', '/d', undefined],
    ['https://a.example/x', '/d', undefined],
    ['javascript:alert(1)', '/d', undefined],
    ['JaVaScRiPt:alert(1)', '/d', undefined],
    ['data:text/html,x', '/d', undefined],
    ['', '/d', undefined],
    ['?q=1', '/d', undefined],
  ];
  it.each(cases)('%j in %j', (href, dir, want) => expect(relativePath(href, dir)).toBe(want));
});

describe('resolveMarkdownFileHref', () => {
  it('parses file://, absolute, home-relative, dot-relative and bare relative file hrefs with locations', () => {
    expect(resolveMarkdownFileHref('file:///abs/foo.ts#L42')).toEqual({ path: '/abs/foo.ts', line: 42 });
    expect(resolveMarkdownFileHref('file:///abs/my%20file.ts#L10-L20')).toEqual({
      path: '/abs/my file.ts',
      line: 10,
      endLine: 20,
    });
    expect(resolveMarkdownFileHref('file://localhost/abs/foo.ts:12:5')).toEqual({ path: '/abs/foo.ts', line: 12, col: 5 });
    expect(resolveMarkdownFileHref('/abs/path:12:5')).toEqual({ path: '/abs/path', line: 12, col: 5 });
    expect(resolveMarkdownFileHref('~/rel/path', { home: '/Users/alice' })).toEqual({ path: '/Users/alice/rel/path' });
    expect(resolveMarkdownFileHref('~/rel/path#L9', { home: '/Users/alice' })).toEqual({ path: '/Users/alice/rel/path', line: 9 });
    expect(resolveMarkdownFileHref('~/rel/path', { dir: '/proj' })).toEqual({ path: '~/rel/path' });
    expect(resolveMarkdownFileHref('./rel/path#L10-L20', { dir: '/proj' })).toEqual({
      path: '/proj/rel/path',
      line: 10,
      endLine: 20,
    });
    expect(resolveMarkdownFileHref('src/foo.ts:42:3', { dir: '/proj' })).toEqual({ path: '/proj/src/foo.ts', line: 42, col: 3 });
    expect(resolveMarkdownFileHref('foo.ts:42', { dir: '/proj' })).toEqual({ path: '/proj/foo.ts', line: 42 });
    expect(resolveMarkdownFileHref('../other/b.md#heading', { dir: '/home/u' })).toEqual({ path: '/home/other/b.md' });
  });

  it('rejects control chars, non-file schemes, foreign file hosts and disallowed absolute paths', () => {
    for (const bad of [
      'javascript:alert(1)',
      'JaVa\nScRiPt:alert(1)',
      'vbscript:msgbox(1)',
      'data:text/html,<script>alert(1)</script>',
      'https://example.com/a.ts',
      'mailto:a@b.example',
      '//evil.example/x',
      'file://evil.example/etc/passwd',
      'tel:12345',
      '#L42',
      '?q=1',
      '/abs/path\x00.ts',
      '/abs/path%00.ts',
      '/abs/path\nfoo',
      '/',
      '',
    ]) {
      expect(resolveMarkdownFileHref(bad, { dir: '/proj', home: '/home/u' }), bad).toBeUndefined();
    }
    expect(resolveMarkdownFileHref('/abs/path.ts', { dir: '/proj', allowAbsolute: false })).toBeUndefined();
    expect(resolveMarkdownFileHref('file:///abs/path.ts', { dir: '/proj', allowAbsolute: false })).toBeUndefined();
    expect(resolveMarkdownFileHref('~/rel/path.ts', { dir: '/proj', home: '/home/u', allowAbsolute: false })).toBeUndefined();
    expect(resolveMarkdownFileHref('rel/path.ts', {})).toBeUndefined();
  });
});

describe('imageSource', () => {
  const base = { m: 'box', dir: '/home/u' };
  const cases: [string, typeof base | undefined, string | undefined][] = [
    ['data:image/png;base64,AAAA', undefined, 'data:image/png;base64,AAAA'],
    ['data:image/jpeg;base64,AAAA', base, 'data:image/jpeg;base64,AAAA'],
    ['data:image/svg+xml,<svg onload=alert(1)>', base, undefined],
    ['data:image/svg+xml;base64,AAAA', base, undefined],
    ['data:text/html;base64,AAAA', base, undefined],
    ['blob:https://a.example/1-2', undefined, 'blob:https://a.example/1-2'],
    ['img/a.png', undefined, undefined],
    ['img/a.png', base, '/api/m/box/file?path=%2Fhome%2Fu%2Fimg%2Fa.png'],
    ['../a.png', base, '/api/m/box/file?path=%2Fhome%2Fa.png'],
    ['https://x.example/y.png', base, undefined],
    ['//x.example/y.png', base, undefined],
    ['/api/m/x/hc/stop', base, undefined],
    ['javascript:alert(1)', base, undefined],
  ];
  it.each(cases)('%j with base %j', (src, b, want) => expect(imageSource(src, b)).toBe(want));
});

const ui = withTestRoot();
beforeEach(() => {
  renderMath.mockClear();
  mermaidRender.mockClear();
  mermaidInitialize.mockClear();
});
afterEach(() => {
  ui.unmount();
  vi.unstubAllGlobals();
});

const tick = () => new Promise((r) => setTimeout(r, 0));
/** Answers the image files a document names (the media cache reads them,
 * MachineImage) with a few bytes; the paths asked for. */
function stubImages(): string[] {
  const asked: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      const u = new URL(input, 'http://hub');
      asked.push(`${u.pathname}?path=${encodeURIComponent(u.searchParams.get('path') ?? '')}`);
      return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { ETag: 'W/"3-1"' } });
    }),
  );
  return asked;
}

/** Renders and waits until the lazy renderer has produced its content. */
async function show(props: MarkdownProps) {
  await act(async () => {
    ui.draw(createElement(Markdown, props));
  });
  await until(() => !ui.host.querySelector('.markdown-plain'));
}
/** Waits for `fn` to hold, letting React flush inside act() each tick. */
async function until(fn: () => unknown) {
  for (let i = 0; i < 120; i++) {
    if (fn()) return;
    await act(async () => {
      await tick();
    });
  }
  expect(fn()).toBeTruthy();
}
const q = (sel: string) => ui.host.querySelector(sel);

describe('Markdown', () => {
  it('shows the text plainly while the renderer loads', async () => {
    ui.render(createElement(Markdown, { text: '# Title' }));
    expect(q('.markdown-plain')?.textContent).toBe('# Title');
    await until(() => !q('.markdown-plain'));
  });

  it('renders from its first paint once its packages are loaded (a client loads them beforehand)', async () => {
    await loadMarkdownPackages();
    await ui.renderAsync(createElement(Markdown, { text: 'The **backoff timer**', variant: 'compact' }));
    expect(q('.markdown-plain')).toBeNull();
    expect(q('strong')?.textContent).toBe('backoff timer');
  });

  it('renders headings, lists, tables and task lists', async () => {
    await show({
      text: [
        '# One',
        '',
        '## Two',
        '',
        '- a',
        '- b',
        '',
        '| h1 | h2 |',
        '| -- | -- |',
        '| c1 | c2 |',
        '',
        '- [x] done',
        '- [ ] todo',
        '',
        '~~gone~~',
      ].join('\n'),
    });
    expect(q('h1')?.textContent).toBe('One');
    expect(q('h2')?.textContent).toBe('Two');
    expect(ui.host.querySelectorAll('li').length).toBe(4);
    expect(q('table th')?.textContent).toBe('h1');
    expect(q('table td')?.textContent).toBe('c1');
    const boxes = ui.host.querySelectorAll<HTMLInputElement>('input[type=checkbox]');
    expect(boxes.length).toBe(2);
    expect([...boxes].map((b) => [b.checked, b.disabled])).toEqual([
      [true, true],
      [false, true],
    ]);
    expect(q('del')?.textContent).toBe('gone');
  });

  it('hides single-line, inline and multi-line HTML comments while keeping comments inside code visible', async () => {
    await show({
      text: [
        '<!-- single-line secret comment -->',
        '',
        'Before <!-- inline hidden --> after',
        '',
        '<!--',
        'multi-line hidden comment',
        '',
        'still inside comment',
        '-->',
        '',
        'Visible paragraph',
        '',
        '```html',
        '<!-- visible in code block -->',
        '```',
        '',
        'Inline `<!-- visible in code span -->` text',
      ].join('\n'),
    });
    expect(ui.host.textContent).not.toContain('single-line secret comment');
    expect(ui.host.textContent).not.toContain('inline hidden');
    expect(ui.host.textContent).not.toContain('multi-line hidden comment');
    expect(ui.host.textContent).not.toContain('still inside comment');
    expect(ui.host.textContent).toContain('Before');
    expect(ui.host.textContent).toContain('after');
    expect(ui.host.textContent).toContain('Visible paragraph');
    expect(q('.md-code pre')?.textContent).toContain('<!-- visible in code block -->');
    expect(q('p code')?.textContent).toBe('<!-- visible in code span -->');
  });

  it('makes an author’s title the hint the kit shows, never a native title', async () => {
    await show({
      text: 'An <abbr title="HyperText Markup Language">HTML</abbr> page, <span title="">bare</span>, [a](https://x.example "X")',
    });
    const abbr = q('abbr')!;
    expect(abbr.hasAttribute('title')).toBe(false);
    expect(abbr.getAttribute('data-tip')).toBe('HyperText Markup Language');
    expect(q('span:not([data-tip])')?.textContent).toBe('bare');
    expect(ui.host.querySelector('[title]')).toBeNull();
    expect(q('a[href="https://x.example/"], a[href="https://x.example"]')?.getAttribute('data-tip')).toBe('X — https://x.example/');
    // Shown as the keyboard comes to it, by the record's one listener.
    const link = q('a[data-tip]') as HTMLElement;
    expect(tooltipText(link)).toBe(link.getAttribute('data-tip'));
  });

  it('renders safe GFM/VS Code HTML elements cleanly', async () => {
    const onOpenPath = vi.fn();
    await show({
      text: [
        '<div align="center">Centered block</div>',
        '',
        '<p align="right">Right paragraph</p>',
        '',
        '<h2 align="center">Centered Heading</h2>',
        '',
        'Line 1<br>Line 2',
        '',
        '<hr>',
        '',
        '<details open>',
        '<summary>More info</summary>',
        '',
        'Inside **details** with <kbd>Cmd</kbd>+<kbd>K</kbd>, H<sub>2</sub>O, x<sup>2</sup>, <mark>hi</mark>, <del>old</del>, <ins>new</ins>, <b>bold</b>.',
        '',
        '</details>',
        '',
        '<table><thead><tr><th colspan="2" align="center">Header</th></tr></thead><tbody><tr><td rowspan="2">A</td><td align="right">B</td></tr><tr><td colspan="9999">C</td></tr></tbody></table>',
        '',
        '<a href="https://example.com/docs" title="Docs">External</a> and <a href="./guide.md" title="Guide">Local</a>',
      ].join('\n'),
      base: { m: 'box', dir: '/home/u' },
      onOpenPath,
    });
    expect(q('div[align="center"]')?.textContent).toBe('Centered block');
    expect(q('p[align="right"]')?.textContent).toBe('Right paragraph');
    expect(q('h2[align="center"]')?.textContent).toBe('Centered Heading');
    expect(q('br')).not.toBeNull();
    expect(q('hr')).not.toBeNull();
    const details = q('details') as HTMLDetailsElement;
    expect(details).not.toBeNull();
    expect(details.open).toBe(true);
    expect(details.querySelector('summary')?.textContent).toBe('More info');
    expect(details.querySelector('strong')?.textContent).toBe('details');
    expect([...details.querySelectorAll('kbd')].map((k) => k.textContent)).toEqual(['Cmd', 'K']);
    expect(details.querySelector('sub')?.textContent).toBe('2');
    expect(details.querySelector('sup')?.textContent).toBe('2');
    expect(details.querySelector('mark')?.textContent).toBe('hi');
    expect(details.querySelector('del')?.textContent).toBe('old');
    expect(details.querySelector('ins')?.textContent).toBe('new');
    expect(details.querySelector('b')?.textContent).toBe('bold');

    const th = q('.md-table table thead th') as HTMLTableCellElement;
    expect(th.textContent).toBe('Header');
    expect(th.colSpan).toBe(2);
    const tds = [...ui.host.querySelectorAll<HTMLTableCellElement>('.md-table table tbody td')];
    expect(tds[0].rowSpan).toBe(2);
    expect(tds[2].colSpan).toBe(100); // clamped from 9999

    const ext = [...ui.host.querySelectorAll('a')].find((a) => a.textContent === 'External')!;
    expect(ext.getAttribute('href')).toBe('https://example.com/docs');
    expect(ext.getAttribute('data-tip')).toBe('Docs — https://example.com/docs');
    expect(ext.hasAttribute('title')).toBe(false);
    expect(ext.getAttribute('rel')).toBe('noopener noreferrer');

    const local = [...ui.host.querySelectorAll('a')].find((a) => a.textContent === 'Local')!;
    expect(local.getAttribute('data-tip')).toBe('Guide — /home/u/guide.md');
    act(() => void local.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    expect(onOpenPath).toHaveBeenCalledWith('/home/u/guide.md');
  });

  it('resolves HTML <img> relative URLs, raster data URLs and safe dimensions while degrading remote images to links', async () => {
    const asked = stubImages();
    expect(parseImageDimension('200')).toEqual({ attr: 200 });
    expect(parseImageDimension('200px')).toEqual({ attr: 200 });
    expect(parseImageDimension('50%')).toEqual({ pct: '50%' });
    expect(parseImageDimension('999999')).toEqual({});
    expect(parseImageDimension('expression(alert(1))')).toEqual({});

    await show({
      text: [
        '<img src="./rel.png" alt="Rel" title="Preview" width="200" height="100" align="center">',
        '',
        '<img src="../pct.png" alt="Pct" width="50%" align="right">',
        '',
        '<img src="data:image/png;base64,AAAA" alt="Inline" width="64">',
        '',
        '<img src="https://evil.example/tracker.png" alt="Remote" width="200">',
        '',
        '<img src="/api/m/x/hc/stop" alt="Root">',
        '',
        '<img src="data:image/svg+xml,<svg onload=alert(1)>" alt="Svg">',
      ].join('\n'),
      base: { m: 'box', dir: '/home/u/docs' },
    });
    const imgs = [...ui.host.querySelectorAll('img')];
    expect(imgs).toHaveLength(3);
    // The document's own images are read through the media cache.
    expect(asked).toEqual(['/api/m/box/file?path=%2Fhome%2Fu%2Fdocs%2Frel.png', '/api/m/box/file?path=%2Fhome%2Fu%2Fpct.png']);
    await vi.waitFor(() => expect(imgs[0].getAttribute('src')).toMatch(/^blob:/));
    expect(imgs[0].getAttribute('alt')).toBe('Rel');
    expect(imgs[0].getAttribute('data-tip')).toBe('Preview');
    expect(imgs[0].hasAttribute('title')).toBe(false);
    expect(imgs[0].getAttribute('width')).toBe('200');
    expect(imgs[0].getAttribute('height')).toBe('100');
    expect(imgs[0].getAttribute('data-align')).toBe('center');
    expect(imgs[1].getAttribute('src')).toMatch(/^blob:/);
    expect(imgs[1].style.width).toBe('50%');
    expect(imgs[1].getAttribute('data-align')).toBe('right');
    expect(imgs[2].getAttribute('src')).toBe('data:image/png;base64,AAAA');
    expect(imgs[2].getAttribute('width')).toBe('64');

    const remote = [...ui.host.querySelectorAll('a')].find((a) => a.textContent === 'Remote')!;
    expect(remote.getAttribute('href')).toBe('https://evil.example/tracker.png');
    expect(remote.getAttribute('rel')).toBe('noopener noreferrer');
    expect(ui.host.textContent).toContain('Root');
    expect(ui.host.textContent).toContain('Svg');
  });

  it('strictly strips XSS payloads, event handlers, style attributes, active elements and raw inputs', async () => {
    await show({
      text: [
        '<script>alert("xss1")</script>',
        '<SCRIPT>alert("xss2")</SCRIPT>',
        '<img src=x onerror=alert(1)>',
        '<img src="./rel.png" onerror="alert(1)" srcset="https://evil.example/a.png 2x" style="position:fixed" width="120">',
        '<picture><source srcset="https://evil.example/track.png"><img src="./rel.png" alt="inside-pic"></picture>',
        '<a href="javascript:alert(1)" onclick="alert(1)" style="color:red" id="root" name="location">bad-js</a>',
        '<a href="&#106;avascript:alert(1)">bad-entity</a>',
        '<a href="java&#x09;script:alert(1)">bad-tab</a>',
        '<a href="vbscript:msgbox(1)">bad-vbs</a>',
        '<a href="data:text/html,<script>alert(1)</script>">bad-data</a>',
        '<iframe src="javascript:alert(1)" srcdoc="<script>alert(1)</script>">iframe-fallback</iframe>',
        '<svg onload="alert(1)"><script>alert(1)</script><text>svg-text</text></svg>',
        '<math><mtext>math-text</mtext></math>',
        '<style>body { display: none; }</style>',
        '<object data="javascript:alert(1)">obj-text</object>',
        '<embed src="javascript:alert(1)">',
        '<form action="https://evil.example"><input type="text" onfocus="alert(1)" value="v"><button>Send</button></form>',
        '<input type="checkbox" checked>',
        '<div style="position:fixed;inset:0" onmouseover="alert(1)" class="sidebar">Styled</div>',
        '<details ontoggle="alert(1)"><summary onclick="alert(1)">Safe summary</summary>Body</details>',
      ].join('\n\n'),
      base: { m: 'box', dir: '/home/u' },
    });
    for (const tag of ['script', 'iframe', 'svg', 'math', 'style', 'object', 'embed', 'form', 'input', 'button', 'picture', 'source']) {
      expect(q(tag), `tag <${tag}> must be stripped`).toBeNull();
    }
    expect(ui.host.textContent).not.toContain('xss1');
    expect(ui.host.textContent).not.toContain('xss2');
    expect(ui.host.textContent).not.toContain('display: none');
    expect(ui.host.textContent).not.toContain('iframe-fallback');
    expect(ui.host.textContent).not.toContain('svg-text');
    expect(ui.host.textContent).not.toContain('math-text');
    expect(ui.host.querySelectorAll('a')).toHaveLength(0);
    // Relative <img> elements have no onerror, srcset or style attributes.
    const imgs = [...ui.host.querySelectorAll('img')];
    expect(imgs.length).toBeGreaterThanOrEqual(1);
    for (const img of imgs) {
      expect(img.getAttribute('onerror')).toBeNull();
      expect(img.getAttribute('srcset')).toBeNull();
      expect(img.getAttribute('style')).toBeNull();
    }
    // No element anywhere carries an on* handler, inline style, or clobbered id/name/class.
    for (const el of ui.host.querySelectorAll('.markdown *')) {
      for (const attr of Array.from(el.attributes)) {
        expect(attr.name).not.toMatch(/^on/i);
        expect(attr.name).not.toBe('style');
        expect(attr.name).not.toBe('name');
        expect(attr.name).not.toBe('srcdoc');
        expect(attr.name).not.toBe('srcset');
      }
    }
    expect(ui.host.querySelector('#root')).toBeNull();
    expect(ui.host.querySelector('#user-content-root')).not.toBeNull();
    expect(ui.host.querySelector('.sidebar')).toBeNull();
    expect(ui.host.textContent).toContain('Styled');
    expect(q('details summary')?.textContent).toBe('Safe summary');
  });

  it('keeps the href only of safe links', async () => {
    await show({
      text: [
        '[bad](javascript:alert(1))',
        '',
        '[ok](https://a.example)',
        '',
        '[mail](mailto:a@b.example)',
        '',
        '[data](data:text/html,x)',
        '',
        '[proto](//evil.example/x)',
        '',
        '[one](http:/api/x)',
        '',
        '[two](http:x)',
        '',
        '[three](https:/x)',
        '',
        `[own](https://${APP_SLUG}.localhost/api/x)`,
        '',
        `[below](https://h1.hub.${APP_SLUG}.localhost/api/x)`,
      ].join('\n'),
    });
    const link = (text: string) => [...ui.host.querySelectorAll('a')].find((a) => a.textContent === text);
    expect(link('bad')).toBeUndefined();
    expect(ui.host.textContent).toContain('bad');
    const ok = link('ok')!;
    expect(ok.getAttribute('href')).toBe('https://a.example/');
    expect(ok.getAttribute('target')).toBe('_blank');
    expect(ok.getAttribute('rel')).toBe('noopener noreferrer');
    expect(link('mail')?.getAttribute('href')).toBe('mailto:a@b.example');
    expect(link('data')).toBeUndefined();
    expect(link('proto')).toBeUndefined();
    for (const n of ['one', 'two', 'three', 'own', 'below']) {
      expect(link(n)).toBeUndefined();
      expect(ui.host.textContent).toContain(n);
    }
    expect(ui.host.querySelectorAll('[href^="javascript" i]').length).toBe(0);
  });

  it('opens relative links through the caller, and shows them as text without one', async () => {
    const onOpenPath = vi.fn();
    await show({ text: '[doc](../other/b.md#x)', base: { m: 'box', dir: '/home/u' }, onOpenPath });
    const a = [...ui.host.querySelectorAll('a')].find((e) => e.textContent === 'doc')!;
    act(() => void a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    expect(onOpenPath).toHaveBeenCalledWith('/home/other/b.md');

    ui.render(createElement(Markdown, { text: '[doc](b.md)', base: { m: 'box', dir: '/' } }));
    await until(() => q('.markdown span')?.textContent === 'doc');
    expect(ui.host.querySelectorAll('a').length).toBe(0);
  });

  it('jumps to headings with fragment links', async () => {
    await show({ text: '[go](#second-part)\n\n# First\n\n## Second part' });
    const target = q('h2')!;
    const scroll = vi.fn();
    target.scrollIntoView = scroll;
    const a = q('a')!;
    expect(a.getAttribute('href')).toBe('#second-part');
    act(() => void a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    expect(scroll).toHaveBeenCalled();
  });

  it('loads only images that are the document’s own', async () => {
    const asked = stubImages();
    await show({
      text: ['![a](https://x.example/y.png)', '', '![b](/api/m/x/hc/stop)', '', '![c](pic.png)', '', '![d](data:image/svg+xml,x)'].join(
        '\n',
      ),
      base: { m: 'box', dir: '/home/u' },
    });
    const imgs = ui.host.querySelectorAll('img');
    expect(imgs.length).toBe(1);
    expect(asked).toEqual(['/api/m/box/file?path=%2Fhome%2Fu%2Fpic.png']);
    const remote = [...ui.host.querySelectorAll('a')].find((a) => a.getAttribute('href') === 'https://x.example/y.png')!;
    expect(remote.textContent).toBe('a');
    expect(remote.getAttribute('rel')).toBe('noopener noreferrer');
    expect(ui.host.textContent).toContain('b');
  });

  it('turns a remote image into a link only by the link rule', async () => {
    await show({
      text: [
        '![one](http:/api/x.png)',
        '',
        `![two](https://${APP_SLUG}.localhost/api/x.png)`,
        '',
        '![three](HTTPS://X.EXAMPLE/p.png)',
      ].join('\n'),
      base: { m: 'box', dir: '/home/u' },
    });
    expect(ui.host.querySelectorAll('img').length).toBe(0);
    expect([...ui.host.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual(['https://x.example/p.png']);
    expect(ui.host.textContent).toContain('one');
    expect(ui.host.textContent).toContain('two');
  });

  it('loads no relative image without a base', async () => {
    await show({ text: '![c](pic.png)' });
    expect(q('img')).toBeNull();
  });

  it('colors fenced code and offers a copy button', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    await show({ text: '```ts\nconst x = 1;\n```\n\nand `inline`' });
    await until(() => q('.syn-keyword'));
    expect(q('.md-code-lang')?.textContent).toBe('ts');
    expect(q('.md-code pre')?.textContent).toBe('const x = 1;');
    expect(q('p code')?.textContent).toBe('inline');
    expect(q('p pre')).toBeNull();
    await act(async () => {
      (q('[data-action="copy"]') as HTMLButtonElement).click();
    });
    expect(writeText).toHaveBeenCalledWith('const x = 1;');
  });

  it('renders formulas with renderMath, and the source until then', async () => {
    await show({ text: 'inline $a^2$ and\n\n$$\nb^2\n$$' });
    await until(() => ui.host.querySelectorAll('.katex-mock').length === 2);
    expect(renderMath).toHaveBeenCalledWith('a^2', false);
    expect(renderMath).toHaveBeenCalledWith('b^2', true);
    expect(q('.md-math-display .katex-mock')?.textContent).toBe('D:b^2');
  });

  it('shows the TeX source when it cannot be rendered', async () => {
    renderMath.mockImplementationOnce(async () => null as unknown as string);
    await show({ text: '$\\bad$' });
    await act(async () => {
      await tick();
      await tick();
    });
    expect(q('.md-math-source code')?.textContent).toBe('\\bad');
  });

  it('recognizes .md, .mdx and .markdown paths', () => {
    for (const p of ['README.md', '/docs/a.mdx', 'notes.markdown', 'GUIDE.MD', 'doc.mkd']) expect(isMarkdownPath(p)).toBe(true);
    for (const p of ['main.ts', 'mvtrack.yaml', 'README.txt', 'md']) expect(isMarkdownPath(p)).toBe(false);
  });

  it('renders GitHub-style alert callouts safely and leaves regular blockquotes alone', async () => {
    await show({
      text: [
        '> [!NOTE]',
        '> Important detail here.',
        '',
        '> [!WARNING]',
        '> Watch out for `<script>alert(1)</script>`.',
        '',
        '> Plain quote.',
      ].join('\n'),
    });
    expect(q('.md-alert-note .md-alert-title')?.textContent).toBe('Note');
    expect(q('.md-alert-note .md-alert-body')?.textContent).toContain('Important detail here.');
    expect(q('.md-alert-warning .md-alert-title')?.textContent).toBe('Warning');
    expect(q('script')).toBeNull();
    expect(q('blockquote')?.textContent?.trim()).toBe('Plain quote.');
  });

  it('renders YAML frontmatter as escaped metadata without corrupting headings or horizontal rules', async () => {
    expect(parseFrontmatter('---\nnot valid yaml line\n---\nbody')).toBeUndefined();
    await show({
      text: ['---', 'title: "<script>alert(1)</script>"', 'tags:', '  - docs', '  - preview', '---', '', '# Real Title'].join('\n'),
    });
    expect(q('script')).toBeNull();
    expect(q('.md-frontmatter dt')?.textContent).toBe('title');
    expect(q('.md-frontmatter dd')?.textContent).toBe('<script>alert(1)</script>');
    expect(q('h1')?.textContent).toBe('Real Title');
  });

  it('deduplicates repeated heading anchor ids cleanly', async () => {
    await show({ text: '# Setup\n\n## Setup\n\n### Setup' });
    expect([...ui.host.querySelectorAll('h1, h2, h3')].map((h) => h.id)).toEqual([
      'user-content-setup',
      'user-content-setup-1',
      'user-content-setup-2',
    ]);
  });

  it('neutralizes SVG/iframe/MDX XSS payloads', async () => {
    await show({
      text: [
        '<svg onload="alert(1)"></svg>',
        '',
        '<iframe src="javascript:alert(1)"></iframe>',
        '',
        '<CustomComponent onClick={() => alert(1)} />',
      ].join('\n'),
    });
    expect(q('svg')).toBeNull();
    expect(q('iframe')).toBeNull();
    expect(q('script')).toBeNull();
    expect(q('customcomponent')).toBeNull();
  });

  it('prefixes GFM footnote IDs once so footnote links jump cleanly', async () => {
    await show({ text: 'Text[^1]\n\n[^1]: Footnote body' });
    const fnLi = q('section[data-footnotes] li')!;
    expect(fnLi.id).toBe('user-content-fn-1');
    const scroll = vi.fn();
    fnLi.scrollIntoView = scroll;
    const refLink = q('sup a')!;
    expect(refLink.getAttribute('href')).toBe('#fn-1');
    act(() => void refLink.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    expect(scroll).toHaveBeenCalled();
  });

  it('supports compact variant, option toggles, custom resolver hooks and streaming blocks', async () => {
    // Compact mode disables frontmatter by default and enables LaTeX math delimiters.
    await show({
      variant: 'compact',
      text: ['---', 'key: val', '---', '', String.raw`Inline \(a+b\) and`].join('\n'),
    });
    expect(q('.markdown')?.classList.contains('markdown-compact')).toBe(true);
    expect(q('.md-frontmatter')).toBeNull();
    await until(() => q('.katex-mock')?.textContent === 'I:a+b');

    // headingAnchors=false and codeCopy=false options work cleanly.
    await show({
      text: '# Plain Heading\n\n```ts\nconst y = 2;\n```',
      headingAnchors: false,
      codeCopy: false,
    });
    expect(q('h1')?.getAttribute('id')).toBeNull();
    expect(q('[data-action="copy"]')).toBeNull();

    // Custom resolveLink / resolveImage hooks work and unsafe resolved images are rejected.
    const onOpenPath = vi.fn();
    await show({
      text: '[doc](custom) ![good](a.png) ![bad](evil.png)',
      onOpenPath,
      resolveLink: (href) => (href === 'custom' ? '/resolved/custom.md' : undefined),
      resolveImage: (src) => (src === 'a.png' ? '/api/m/box/file?path=%2Fa.png' : 'javascript:alert(1)'),
    });
    const link = q('a')!;
    act(() => void link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    expect(onOpenPath).toHaveBeenCalledWith('/resolved/custom.md');
    const imgs = ui.host.querySelectorAll('img');
    expect(imgs).toHaveLength(1);
    expect(imgs[0].getAttribute('src')).toBe('/api/m/box/file?path=%2Fa.png');

    // streamBlocks keeps multi-line HTML comments and <details> blocks intact across blank lines.
    expect(streamBlocks('Intro\n\n<!--\nline 1\n\nline 2\n-->\n\nOutro')).toEqual(['Intro', '<!--\nline 1\n\nline 2\n-->', 'Outro']);
    expect(streamBlocks('<details>\n<summary>T</summary>\n\nBody\n\n</details>\n\nNext')).toEqual([
      '<details>\n<summary>T</summary>\n\nBody\n\n</details>',
      'Next',
    ]);

    // StreamMarkdown renders live blocks and collapses to a single document when done.
    await act(async () => {
      ui.draw(createElement(StreamMarkdown, { text: 'First\n\n<!-- hidden\n\ncomment -->\n\nSecond', live: true, variant: 'compact' }));
    });
    await vi.waitFor(() => expect(ui.host.querySelector('.markdown-plain')).toBeNull(), { timeout: 5000 });
    expect(q('.md-stream')).not.toBeNull();
    expect(ui.host.textContent).toContain('First');
    expect(ui.host.textContent).toContain('Second');
    expect(ui.host.textContent).not.toContain('hidden');
  });

  it('preserves single newlines as hard breaks in compact mode without changing document mode', async () => {
    // Document mode keeps CommonMark soft breaks (no <br>).
    await show({ text: 'line one\nline two' });
    expect(ui.host.querySelectorAll('p br')).toHaveLength(0);

    // Compact mode (Agent Native View) converts single newlines into <br> while preserving formatting and code blocks.
    await show({
      variant: 'compact',
      text: 'line one\n**line two**\nline three\n\n```ts\nconst a = 1;\nconst b = 2;\n```',
    });
    expect(ui.host.querySelectorAll('p br')).toHaveLength(2);
    expect(q('p strong')?.textContent).toBe('line two');
    expect(ui.host.querySelectorAll('pre br')).toHaveLength(0);

    // Explicit hardBreaks=false overrides compact default.
    await show({ variant: 'compact', hardBreaks: false, text: 'line one\nline two' });
    expect(ui.host.querySelectorAll('p br')).toHaveLength(0);
  });

  it('preserves checkboxes in loose and multi-paragraph GFM task lists while still stripping raw HTML inputs', async () => {
    await show({
      text: [
        '- [x] Loose checked item',
        '',
        '- [ ] Loose unchecked item',
        '',
        '  Second paragraph under item',
        '',
        '  - [x] Nested checked item',
        '',
        '<li class="task-list-item"><p><input type="checkbox" disabled checked> Forged HTML checkbox</p></li>',
      ].join('\n'),
    });
    const boxes = [...ui.host.querySelectorAll<HTMLInputElement>('input[type=checkbox]')];
    expect(boxes).toHaveLength(3);
    expect(boxes.map((b) => [b.checked, b.disabled])).toEqual([
      [true, true],
      [false, true],
      [true, true],
    ]);
    // Forged raw HTML checkbox was stripped even inside li.task-list-item > p.
    expect(ui.host.textContent).toContain('Forged HTML checkbox');
    expect(ui.host.querySelectorAll('input')).toHaveLength(3);
  });

  it('parses unindented YAML list items in frontmatter', () => {
    const parsed = parseFrontmatter(['---', 'title: Guide', 'tags:', '- docs', '- "preview"', '---', '', '# Body'].join('\n'));
    expect(parsed).toEqual({
      entries: [
        ['title', 'Guide'],
        ['tags', 'docs, preview'],
      ],
      body: '\n# Body',
    });
  });

  it('does not latch fences or streaming HTML state on inline backtick code spans', () => {
    // CommonMark §4.5: backtick info strings may not contain backticks, so line-initial ```foo``` is inline code.
    expect(streamBlocks('```foo```\n\nSecond paragraph')).toEqual(['```foo```', 'Second paragraph']);
    expect(displayMath('```foo```\n\n$$a + b$$')).toBe('```foo```\n\n$$\na + b\n$$');

    // Inline code spans containing <!-- or <details> do not latch comment/details state across blank lines.
    expect(streamBlocks('Use `<!--` to start a comment.\n\nNext paragraph')).toEqual(['Use `<!--` to start a comment.', 'Next paragraph']);
    expect(streamBlocks('Wrap with `<details>` tag.\n\nNext paragraph')).toEqual(['Wrap with `<details>` tag.', 'Next paragraph']);
    expect(streamBlocks('```<!--```\n\nAfter triple tick')).toEqual(['```<!--```', 'After triple tick']);

    // Real <details> flanked by inline code spans still stays grouped across blank lines.
    expect(streamBlocks('`<!--` <details> `-->`\n\nBody\n\n</details>\n\nAfter')).toEqual([
      '`<!--` <details> `-->`\n\nBody\n\n</details>',
      'After',
    ]);
    // Real HTML comment containing a backticked `-->` still closes on that line.
    expect(streamBlocks('<!-- a `-->` rest\n\nNext paragraph')).toEqual(['<!-- a `-->` rest', 'Next paragraph']);
  });

  it('opens file://, absolute, inline code and prose file paths with line/col and path context menu while keeping XSS blocked', async () => {
    const onOpenPath = vi.fn();
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    definePlugins([pathMenuPlugin]);
    try {
      await show({
        text: [
          '[file link](file:///abs/foo.ts#L42) and [abs link](/abs/bar.ts:12:5) and [home](~/notes.md#L7)',
          '',
          'Inline `src/baz.ts:9:2`, `/abs/qux.rs#L3`, `README.md`, `console.log`, and [`src/nested.ts`](https://example.com/nested).',
          '',
          'Prose查看src/prose.ts:18，编辑/abs/prose.rs、./local.md和~/dir/file.py。忽略and/or、/compact、Node.js、2026/12/05和[bad](javascript:alert(1))。',
          '',
          '```ts',
          'const keep = "src/in-code-block.ts:99";',
          '```',
        ].join('\n'),
        base: { m: 'box', dir: '/home/u/proj', home: '/home/u' },
        onOpenPath: onOpenPath as (path: string) => void,
      });

      const clickText = (txt: string) => {
        const a = [...ui.host.querySelectorAll('a')].find((el) => el.textContent === txt);
        expect(a, `missing link ${txt}`).toBeTruthy();
        act(() => void a!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
        return a!;
      };

      clickText('file link');
      expect(onOpenPath).toHaveBeenLastCalledWith('/abs/foo.ts', 42);

      clickText('abs link');
      expect(onOpenPath).toHaveBeenLastCalledWith('/abs/bar.ts', 12, 5);

      clickText('home');
      expect(onOpenPath).toHaveBeenLastCalledWith('/home/u/notes.md', 7);

      const inlineLink = clickText('src/baz.ts:9:2');
      expect(inlineLink.classList.contains('md-file-link-code')).toBe(true);
      expect(inlineLink.getAttribute('data-tip')).toBe('/home/u/proj/src/baz.ts:9:2');
      expect(onOpenPath).toHaveBeenLastCalledWith('/home/u/proj/src/baz.ts', 9, 2);

      // Right-click on standalone Markdown inline code file link opens Open / the contributed path action / Copy Path menu.
      act(() => {
        inlineLink.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 20 }));
      });
      const menuLabels = (useMenu.getState().menu?.entries ?? []).filter(isItem).map((e) => e.label);
      expect(menuLabels).toEqual([t('conversation.menu.openFile'), 'box:/home/u/proj/src/baz.ts:9:2', t('conversation.menu.copyPath')]);
      useMenu.getState().menu!.entries.filter(isItem)[2]!.run!();
      expect(writeText).toHaveBeenLastCalledWith('/home/u/proj/src/baz.ts');
      useMenu.setState({ menu: undefined });

      clickText('/abs/qux.rs#L3');
      expect(onOpenPath).toHaveBeenLastCalledWith('/abs/qux.rs', 3);

      clickText('README.md');
      expect(onOpenPath).toHaveBeenLastCalledWith('/home/u/proj/README.md');

      // Non-path inline code stays plain <code>, and code inside external <a> does not nest interactive links.
      expect([...ui.host.querySelectorAll('a')].find((a) => a.textContent === 'console.log')).toBeUndefined();
      const extCodeAnchor = [...ui.host.querySelectorAll('a')].find((a) => a.getAttribute('href') === 'https://example.com/nested')!;
      expect(extCodeAnchor.querySelector('a')).toBeNull();

      // Prose auto-linked paths open with resolved path & line.
      clickText('src/prose.ts:18');
      expect(onOpenPath).toHaveBeenLastCalledWith('/home/u/proj/src/prose.ts', 18);
      clickText('/abs/prose.rs');
      expect(onOpenPath).toHaveBeenLastCalledWith('/abs/prose.rs');
      clickText('./local.md');
      expect(onOpenPath).toHaveBeenLastCalledWith('/home/u/proj/local.md');
      clickText('~/dir/file.py');
      expect(onOpenPath).toHaveBeenLastCalledWith('/home/u/dir/file.py');

      // False positives, fenced code blocks, and javascript: links are never turned into links.
      for (const skipped of ['and/or', '/compact', 'Node.js', '2026/12/05', 'bad', 'src/in-code-block.ts:99']) {
        expect(
          [...ui.host.querySelectorAll('a')].find((a) => a.textContent?.includes(skipped)),
          skipped,
        ).toBeUndefined();
      }
      expect(ui.host.querySelectorAll('.md-code a')).toHaveLength(0);

      // Without onOpenPath, file:// and /abs/ links degrade to plain <span>.
      await show({ text: '[a](file:///abs/foo.ts#L42) [b](/abs/bar.ts:12) `src/baz.ts:9` src/prose.ts:18' });
      expect(ui.host.querySelectorAll('a')).toHaveLength(0);
    } finally {
      useMenu.setState({ menu: undefined });
      definePlugins([]);
    }
  });
});

describe('Mermaid diagrams', () => {
  const fence = (src: string) => '```mermaid\n' + src + '\n```';
  const image = () => q('.md-mermaid-figure img') as HTMLImageElement | null;
  /** The SVG an image shows. */
  const svgOf = (img: HTMLImageElement) => decodeURIComponent(img.getAttribute('src')!.replace(/^data:image\/svg\+xml;charset=utf-8,/, ''));

  it('draws a closed block as an image of its SVG, never as markup of the page', async () => {
    const src = 'graph TD\n  A[Start] --> B{Ok?}';
    await show({ text: fence(src) });
    await until(() => image());
    expect(mermaidRender).toHaveBeenCalledTimes(1);
    expect(mermaidRender.mock.calls[0][1]).toBe(src);
    expect(mermaidInitialize.mock.calls.at(-1)?.[0]).toMatchObject({
      startOnLoad: false,
      securityLevel: 'strict',
      htmlLabels: false,
      suppressErrorRendering: true,
      maxTextSize: MERMAID_MAX_SOURCE,
      maxEdges: MERMAID_MAX_EDGES,
      theme: 'base',
    });
    const img = image()!;
    expect(img.getAttribute('src')).toMatch(/^data:image\/svg\+xml;charset=utf-8,/);
    expect([img.getAttribute('width'), img.getAttribute('height')]).toEqual(['121', '80']);
    expect(img.alt).toBe(t('markdown.mermaid.alt'));
    // Well-formed XML at the size of its view box, without the page layout mermaid gave it.
    const doc = new DOMParser().parseFromString(svgOf(img), 'image/svg+xml');
    expect(doc.querySelector('parsererror')).toBeNull();
    expect(doc.documentElement.localName).toBe('svg');
    expect([doc.documentElement.getAttribute('width'), doc.documentElement.getAttribute('height')]).toEqual(['120.5', '80']);
    expect(doc.documentElement.hasAttribute('style')).toBe(false);
    // Nothing of the diagram in the page's DOM: no <svg> (but the icons), no <style>.
    expect(ui.host.querySelector('[data-kind="mermaid"] svg:not(.lucide), [data-kind="mermaid"] style')).toBeNull();
    expect(q('.md-code-lang')?.textContent).toBe('mermaid');
  });

  it('shows its source a button away, and copies the source', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const src = 'graph LR\n  C1 --> C2';
    await show({ text: fence(src) });
    await until(() => image());
    const toggle = q('[data-action="toggle-source"]') as HTMLButtonElement;
    expect(tooltipText(toggle)).toBe(t('markdown.mermaid.showSource'));
    act(() => toggle.click());
    expect(image()).toBeNull();
    expect(q('[data-kind="mermaid"] pre')?.textContent).toBe(src);
    expect(tooltipText(q('[data-action="toggle-source"]') as HTMLButtonElement)).toBe(t('markdown.mermaid.showDiagram'));
    act(() => (q('[data-action="toggle-source"]') as HTMLButtonElement).click());
    expect(image()).not.toBeNull();
    await act(async () => {
      (q('[data-kind="mermaid"] [data-action="copy"]') as HTMLButtonElement).click();
    });
    expect(writeText).toHaveBeenCalledWith(src);
    expect(mermaidRender).toHaveBeenCalledTimes(1);
  });

  it('names the image by the diagram’s accessible title', async () => {
    mermaidRender.mockImplementationOnce(async (id: string, text: string) => ({
      svg: fakeSvg(id, text).replace('<g>', '<title>Release flow</title><g>'),
      diagramType: 'flowchart-v2',
    }));
    await show({ text: fence('graph TD\n  accTitle: Release flow\n  R1 --> R2') });
    await until(() => image());
    expect(image()!.alt).toBe('Release flow');
  });

  it('shows the source and a short note when the diagram does not parse', async () => {
    mermaidRender.mockRejectedValueOnce(new Error("Parse error on line 2:\n...A-->\n-----^\nExpecting 'AMP', got 'EOF'"));
    await show({ text: fence('graph TD\n  A-->') });
    await until(() => q('.md-mermaid-note'));
    const note = q('.md-mermaid-note')!;
    expect(note.textContent).toBe(t('markdown.mermaid.error'));
    expect(note.getAttribute('data-tip')).toBe('Parse error on line 2:');
    expect(q('[data-kind="mermaid"] pre')?.textContent).toBe('graph TD\n  A-->');
    expect(image()).toBeNull();
    expect(q('[data-action="toggle-source"]')).toBeNull();
  });

  it('refuses a source over the bound without loading mermaid', async () => {
    await loadMarkdownPackages();
    vi.useFakeTimers();
    try {
      const big = 'graph TD\n' + 'N1 --> N2\n'.repeat(Math.ceil(MERMAID_MAX_SOURCE / 10));
      await act(async () => {
        ui.draw(createElement(Markdown, { text: '```mermaid\n' + big + '```' }));
      });
      await act(async () => void (await vi.advanceTimersByTimeAsync(MERMAID_SETTLE_MS + 10)));
      expect(mermaidRender).not.toHaveBeenCalled();
      expect(q('.md-mermaid-note')?.textContent).toBe(t('markdown.mermaid.tooLarge', { max: MERMAID_MAX_SOURCE.toLocaleString() }));
      expect(q('[data-kind="mermaid"] pre')?.textContent).toBe(big.replace(/\n$/, ''));
    } finally {
      vi.useRealTimers();
    }
  });

  it('while the text arrives, shows the source until the fence closes, then draws once', async () => {
    await loadMarkdownPackages();
    vi.useFakeTimers();
    try {
      const src = 'flowchart LR\n  S1 --> S2';
      const stream = (text: string, live = true) =>
        act(async () => {
          ui.draw(createElement(StreamMarkdown, { text, live, variant: 'compact' }));
        });
      await stream('Intro\n\n```mermaid\nflowchart LR');
      await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
      expect(q('[data-kind="mermaid"] pre')).not.toBeNull();
      await stream('Intro\n\n```mermaid\nflowchart LR\n  S1 -->');
      await stream('Intro\n\n```mermaid\n' + src + '\n``');
      await act(async () => void (await vi.advanceTimersByTimeAsync(MERMAID_SETTLE_MS * 2)));
      expect(mermaidRender).not.toHaveBeenCalled();
      expect(q('.md-mermaid-note')).toBeNull();
      expect(q('[data-kind="mermaid"] pre')?.textContent).toContain('S1 --> S2');

      await stream('Intro\n\n```mermaid\n' + src + '\n```');
      await act(async () => void (await vi.advanceTimersByTimeAsync(MERMAID_SETTLE_MS + 10)));
      expect(image()).not.toBeNull();
      expect(mermaidRender).toHaveBeenCalledTimes(1);
      expect(mermaidRender.mock.calls[0][1]).toBe(src);
      await stream('Intro\n\n```mermaid\n' + src + '\n```\n\nAfter');
      await stream('Intro\n\n```mermaid\n' + src + '\n```\n\nAfter all', false);
      // The whole text draws the block anew, from the diagram already made.
      expect(q('.md-stream')).toBeNull();
      await act(async () => void (await vi.advanceTimersByTimeAsync(MERMAID_SETTLE_MS + 10)));
      expect(image()).not.toBeNull();
      expect(mermaidRender).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('draws an unclosed fence of a whole text, telling no error of it', async () => {
    await loadMarkdownPackages();
    vi.useFakeTimers();
    try {
      await ui.renderAsync(createElement(Markdown, { text: '```mermaid\ngraph TD\n  U1 --> U2' }));
      await act(async () => void (await vi.advanceTimersByTimeAsync(MERMAID_SETTLE_MS + 10)));
      expect(image()).not.toBeNull();
      mermaidRender.mockRejectedValueOnce(new Error('Parse error on line 2:'));
      await ui.renderAsync(createElement(Markdown, { text: '```mermaid\ngraph TD\n  U1 -->' }));
      await act(async () => void (await vi.advanceTimersByTimeAsync(MERMAID_SETTLE_MS + 10)));
      expect(mermaidRender.mock.calls.length).toBe(2);
      expect(q('.md-mermaid-note')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('draws again, once, with the colors of a theme that changes', async () => {
    await loadMarkdownPackages();
    vi.useFakeTimers();
    const rootEl = document.documentElement;
    rootEl.style.setProperty('--ds-accent', '#123456');
    rootEl.style.setProperty('--ds-color-hover', 'var(--elsewhere)');
    try {
      await ui.renderAsync(createElement(Markdown, { text: fence('graph LR\n  T1 --> T2') }));
      await act(async () => void (await vi.advanceTimersByTimeAsync(MERMAID_SETTLE_MS + 10)));
      expect(image()).not.toBeNull();
      expect(mermaidRender).toHaveBeenCalledTimes(1);
      const inits = mermaidInitialize.mock.calls.length;
      await act(async () => {
        rootEl.dataset.theme = 'light';
        await vi.advanceTimersByTimeAsync(MERMAID_SETTLE_MS + 10);
      });
      expect(mermaidRender).toHaveBeenCalledTimes(2);
      expect(mermaidInitialize).toHaveBeenCalledTimes(inits + 1);
      const vars = (mermaidInitialize.mock.calls.at(-1)?.[0] as { themeVariables: Record<string, unknown> }).themeVariables;
      expect(vars.darkMode).toBe(false);
      expect(vars.primaryBorderColor).toBe('#123456');
      // What mermaid's colors cannot read is left to its theme.
      expect(vars.primaryColor).toBeUndefined();
      expect(image()).not.toBeNull();
    } finally {
      await act(async () => {
        delete rootEl.dataset.theme;
        rootEl.style.removeProperty('--ds-accent');
        rootEl.style.removeProperty('--ds-color-hover');
      });
      vi.useRealTimers();
    }
  });

  it.each([
    ['```mermaid\ngraph TD', true],
    ['```mermaid', true],
    ['```mermaid\ngraph TD\n```', false],
    ['```mermaid\ngraph TD\n``', true],
    ['````mermaid\ngraph TD\n```', true],
    ['````mermaid\ngraph TD\n`````', false],
    ['~~~mermaid\na\n~~~', false],
    ['~~~mermaid\na\n```', true],
    ['> ```mermaid\n> a\n> ```', false],
    ['  ```mermaid\r\n  a\r\n  ```  ', false],
    ['<pre><code class="language-mermaid">a</code></pre>', false],
  ])('isOpenFence(%j) is %j', (segment, open) => expect(isOpenFence(segment)).toBe(open));

  it('takes an SVG without a view box at its own size, and none without a size', () => {
    const sized = svgImage('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><g></g></svg>');
    expect(sized && [sized.width, sized.height]).toEqual([40, 30]);
    expect(svgImage('<svg xmlns="http://www.w3.org/2000/svg" width="100%"><g></g></svg>')).toBeUndefined();
    expect(svgImage('<p>no svg</p>')).toBeUndefined();
  });
});

/** The rules of a stylesheet, comments left out. */
function cssRules(css: string): Array<{ selector: string; body: string }> {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: Array<{ selector: string; body: string }> = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (let m = re.exec(text); m; m = re.exec(text)) out.push({ selector: m[1].trim().replace(/\s+/g, ' '), body: m[2] });
  return out;
}

// Node's file system, without its types in the browser project; the tests
// run in the web UI's directory.
const fsModule = 'node:fs';
const fs = (await import(/* @vite-ignore */ fsModule)) as {
  readFileSync(p: string, enc: 'utf8'): string;
  readdirSync(p: string, o: { recursive: true }): string[];
};

describe('Markdown tables', () => {
  const markdownCss = '../packages/session-views/src/markdown/markdown.css';
  const rules = cssRules(fs.readFileSync(markdownCss, 'utf8'));
  const body = (selector: string) =>
    rules
      .filter((r) => r.selector === selector)
      .map((r) => r.body)
      .join('\n');

  it('sit in a frame that scrolls sideways only as a last resort', async () => {
    const long = 'a sentence long enough to wrap '.repeat(12);
    await show({
      text: `| Name | Note |\n| - | - |\n| x | ${long} \`a/very/long/path/to/a/file.ts\` https://example.com/${'p'.repeat(120)} |`,
    });
    expect(q('.md-table > table td:last-child code')?.textContent).toBe('a/very/long/path/to/a/file.ts');
    expect(body('.markdown .md-table')).toMatch(/overflow-x:\s*auto/);
  });

  it('fit their width and wrap their cells, long words included', () => {
    const table = body('.markdown table');
    expect(table).toMatch(/width:\s*100%/);
    expect(table).not.toMatch(/max-content/);
    const cells = body('.markdown th, .markdown td');
    expect(cells).toMatch(/overflow-wrap:\s*anywhere/);
    expect(cells).toMatch(/min-width:\s*\d/);
    // A header's words, and inline code's runs between its breaks, set a
    // column's narrowest width.
    expect(body('.markdown th, .markdown :is(td, th) code')).toMatch(/overflow-wrap:\s*break-word/);
  });

  it('break inline code where it reads best, keeping its text', async () => {
    const spans = ['web/src/markdown/MarkdownBody.tsx', 'sameMarkdownBodyProps', 'short.ts', '0123456789abcdef0123456789'];
    await show({ text: `| Code |\n| - |\n${spans.map((s) => `| \`${s}\` |`).join('\n')}` });
    const codes = [...ui.host.querySelectorAll('td code')];
    expect(codes.map((c) => c.textContent)).toEqual(spans);
    expect(codes.map((c) => c.innerHTML)).toEqual([
      'web/<wbr>src/<wbr>markdown/<wbr>Markdown<wbr>Body.<wbr>tsx',
      'same<wbr>Markdown<wbr>Body<wbr>Props',
      'short.ts',
      '0123456789abcdef<wbr>0123456789',
    ]);
  });

  it('wrap alike on every surface: no stylesheet keeps them on one line', () => {
    const sheets = ['src', '../packages/session-views/src', '../packages/ui/src', '../plugins']
      .flatMap((dir) => fs.readdirSync(dir, { recursive: true }).map((f) => dir + '/' + f.replace(/\\/g, '/')))
      .filter((f) => f.endsWith('.css') && f !== markdownCss);
    expect(sheets.length).toBeGreaterThan(0);
    for (const file of sheets) {
      for (const r of cssRules(fs.readFileSync(file, 'utf8'))) {
        if (!/\.markdown\b[^,]*\b(?:table|th|td)\b/.test(r.selector)) continue;
        expect(`${file}: ${r.selector} { ${r.body.trim()} }`).not.toMatch(/max-content|nowrap|display:\s*block/);
      }
    }
  });
});

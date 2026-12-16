// @vitest-environment jsdom
//
// Bidirectional Markdown editor <-> preview scroll sync:
// - Exact 1-based `data-src-line` / `data-src-line-end` block attributes with YAML frontmatter offset
// - Security invariant: raw HTML `<div data-src-line="999">` and forged attributes are stripped by
//   `rehype-sanitize` and only parser-generated line attributes are attached post-sanitize
// - Piecewise-linear interpolation, DOM anchor collection, Monaco line helpers, and
//   echo-suppression lock (120ms) + rAF coalescing.

import { describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';

vi.mock('@workspace/terminal/mathRender', () => ({
  cachedMath: () => undefined,
  renderMath: vi.fn(async (tex: string, display: boolean) => `<span class="katex-mock">${display ? 'D' : 'I'}:${tex}</span>`),
}));
vi.mock('mermaid', () => ({
  default: {
    initialize: vi.fn(),
    render: vi.fn(async (id: string) => ({
      svg: `<svg id="${id}" xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80"><g/></svg>`,
      diagramType: 'flowchart-v2',
    })),
  },
}));

import { previewFor } from '../../../../renderer/src/editor/preview';
import { preview } from '../preview';
import { Markdown } from '@workspace/session-views/markdown/Markdown';
import { frontmatterLineOffset, parseFrontmatter } from '@workspace/session-views/markdown/MarkdownBody';
import { collectSyncAnchors } from '@workspace/session-views/markdown/scrollSync';
import {
  createPreviewScrollSync,
  DEFAULT_SYNC_LOCK_MS,
  getEditorTopLine,
  lineToPreviewScrollTop,
  previewScrollTopToLine,
  setEditorTopLine,
  type ScrollSyncEditorLike,
  type SyncAnchor,
} from '@workspace/session-views/editor/scrollSync';

describe('frontmatterLineOffset', () => {
  it('computes exact 1-based line offset for stripped YAML frontmatter', () => {
    const doc = ['---', 'title: Guide', 'tags:', '  - one', '  - two', '---', '', '# Heading'].join('\n');
    const fm = parseFrontmatter(doc)!;
    expect(fm).toBeDefined();
    expect(frontmatterLineOffset(doc, fm.body)).toBe(6);

    // Without blank line after closing `---`.
    const tight = '---\ntitle: Tight\n---\n# Line 4';
    const fmTight = parseFrontmatter(tight)!;
    expect(frontmatterLineOffset(tight, fmTight.body)).toBe(3);

    // CRLF frontmatter.
    const crlf = '---\r\ntitle: CRLF\r\n---\r\n\r\n# Line 5';
    const fmCrlf = parseFrontmatter(crlf)!;
    expect(frontmatterLineOffset(crlf, fmCrlf.body)).toBe(3);

    // No frontmatter -> offset 0.
    expect(frontmatterLineOffset('# Plain', '# Plain')).toBe(0);
  });
});

describe('Markdown source-line attributes & sanitize security invariant', () => {
  const ui = withTestRoot();

  /** Waits for fn a tick at a time, each inside act: the formulas' and
   * diagrams' renderers load lazily, and their updates land where React
   * expects them (vi.waitFor would leave gaps outside act between its tries). */
  const until = async (fn: () => boolean) => {
    const deadline = Date.now() + 5000;
    while (!fn() && Date.now() < deadline) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    expect(fn()).toBe(true);
  };

  const renderMd = async (props: Parameters<typeof Markdown>[0]) => {
    await act(async () => {
      ui.draw(createElement(Markdown, props));
    });
    await until(() => ui.host.querySelector('.markdown-plain') === null);
  };

  it('attaches exact 1-based data-src-line / data-src-line-end across all block types with frontmatter offset', async () => {
    const lines = [
      '---', // 1
      'title: Spec', // 2
      'author: Ada', // 3
      '---', // 4
      '', // 5
      '# Heading One', // 6
      '', // 7
      'Paragraph line one', // 8
      'Paragraph line two', // 9
      '', // 10
      '> [!NOTE]', // 11
      '> Callout body', // 12
      '', // 13
      '> Plain blockquote', // 14
      '', // 15
      '```ts', // 16
      'const x = 1;', // 17
      '```', // 18
      '', // 19
      '- First item', // 20
      '- Second item', // 21
      '', // 22
      '| ColA | ColB |', // 23
      '| ---- | ---- |', // 24
      '| v1   | v2   |', // 25
      '', // 26
      '---', // 27
      '', // 28
      '$$', // 29
      'a^2 + b^2 = c^2', // 30
      '$$', // 31
      '', // 32
      '```mermaid', // 33
      'graph TD', // 34
      '  A --> B', // 35
      '```', // 36
    ];
    await renderMd({ text: lines.join('\n'), variant: 'document' });

    const attr = (el: Element | null) => (el ? [el.getAttribute('data-src-line'), el.getAttribute('data-src-line-end')] : [null, null]);

    expect(attr(ui.host.querySelector('.md-frontmatter'))).toEqual(['1', '4']);
    expect(attr(ui.host.querySelector('h1'))).toEqual(['6', '6']);
    expect(attr(ui.host.querySelector('p'))).toEqual(['8', '9']);
    expect(attr(ui.host.querySelector('.md-alert-note'))).toEqual(['11', '12']);
    expect(attr(ui.host.querySelector('blockquote'))).toEqual(['14', '14']);
    expect(attr(ui.host.querySelector('.md-code:not([data-kind="mermaid"])'))).toEqual(['16', '18']);
    expect(attr(ui.host.querySelector('ul'))).toEqual(['20', '21']);
    expect([...ui.host.querySelectorAll('li')].map((li) => attr(li))).toEqual([
      ['20', '20'],
      ['21', '21'],
    ]);
    expect(attr(ui.host.querySelector('table'))).toEqual(['23', '25']);
    expect([...ui.host.querySelectorAll('tr')].map((tr) => attr(tr))).toEqual([
      ['23', '23'],
      ['25', '25'],
    ]);
    expect(attr(ui.host.querySelector('hr'))).toEqual(['27', '27']);
    expect(attr(ui.host.querySelector('.md-math-display'))).toEqual(['29', '31']);
    await until(() => ui.host.querySelector('[data-kind="mermaid"]') !== null);
    expect(attr(ui.host.querySelector('[data-kind="mermaid"]'))).toEqual(['33', '36']);
    // Let the lazy renderers finish, so their updates land inside the test.
    await until(
      () => ui.host.querySelector('.md-math-display .katex-mock') !== null && ui.host.querySelector('[data-kind="mermaid"] svg') !== null,
    );
  });

  it('security invariant: strips forged raw HTML data-src-line attributes and only emits parser-derived lines', async () => {
    const md = [
      '# Legit Heading', // 1
      '', // 2
      '<div data-src-line="999" data-src-line-end="1000" onclick="alert(1)">Raw forged div</div>', // 3
      '', // 4
      '<span data-src-line="777">Raw forged span</span>', // 5
      '', // 6
      '<p data-src-line="888" data-src-line-end="999">Raw forged paragraph</p>', // 7
      '', // 8
      '<h2 data-src-line="555" data-src-line-end="666">Raw forged heading</h2>', // 9
    ].join('\n');

    await renderMd({ text: md, variant: 'document' });

    // No element anywhere in the rendered DOM may carry any forged line number.
    for (const el of ui.host.querySelectorAll('[data-src-line], [data-src-line-end]')) {
      const start = Number(el.getAttribute('data-src-line'));
      const end = Number(el.getAttribute('data-src-line-end'));
      expect(start).toBeGreaterThanOrEqual(1);
      expect(start).toBeLessThanOrEqual(9);
      if (el.hasAttribute('data-src-line-end')) {
        expect(end).toBeGreaterThanOrEqual(start);
        expect(end).toBeLessThanOrEqual(9);
      }
    }

    // Raw HTML <div> and <span> had data-src-line stripped completely (no forged attribute survives).
    const rawDiv = [...ui.host.querySelectorAll('div')].find((d) => d.textContent === 'Raw forged div')!;
    expect(rawDiv).toBeDefined();
    expect(rawDiv.getAttribute('data-src-line')).toBeNull();
    expect(rawDiv.getAttribute('data-src-line-end')).toBeNull();
    expect(rawDiv.getAttribute('onclick')).toBeNull();

    const rawSpan = [...ui.host.querySelectorAll('span')].find((s) => s.textContent === 'Raw forged span')!;
    expect(rawSpan).toBeDefined();
    expect(rawSpan.getAttribute('data-src-line')).toBeNull();

    // Raw HTML <p> and <h2> had forged "888"/"555" stripped by sanitize and received ONLY parser-generated lines 7 and 9.
    const rawP = [...ui.host.querySelectorAll('p')].find((p) => p.textContent === 'Raw forged paragraph')!;
    expect(rawP.getAttribute('data-src-line')).toBe('7');
    expect(rawP.getAttribute('data-src-line-end')).toBe('7');

    const rawH2 = ui.host.querySelector('h2')!;
    expect(rawH2.getAttribute('data-src-line')).toBe('9');
    expect(rawH2.getAttribute('data-src-line-end')).toBe('9');

    // Compact mode disables sourceLines by default and still strips forged raw HTML attributes.
    await renderMd({ text: '<div data-src-line="999">Compact raw</div>\n\n# Compact H1', variant: 'compact' });
    expect(ui.host.querySelectorAll('[data-src-line]')).toHaveLength(0);
    expect(ui.host.querySelectorAll('[data-src-line-end]')).toHaveLength(0);
  });
});

describe('piecewise-linear scroll interpolation & anchor measurement', () => {
  const anchors: SyncAnchor[] = [
    { line: 1, endLine: 1, top: 24, bottom: 60 },
    { line: 10, endLine: 12, top: 200, bottom: 280 },
    { line: 20, endLine: 20, top: 600, bottom: 640 },
    { line: 30, endLine: 40, top: 900, bottom: 1300 },
  ];

  it('interpolates piecewise-linearly and is monotonically invertible across the scrollable range', () => {
    const totalLines = 40;
    const scrollHeight = 1400;
    const clientHeight = 400; // maxScroll = 1000

    // Line 1 always maps to scrollTop 0 (even with 24px top padding on first block).
    expect(lineToPreviewScrollTop(1, anchors, totalLines, scrollHeight, clientHeight)).toBe(0);
    expect(previewScrollTopToLine(0, anchors, totalLines, scrollHeight, clientHeight)).toBe(1);

    // Exact anchor hits.
    expect(lineToPreviewScrollTop(10, anchors, totalLines, scrollHeight, clientHeight)).toBeCloseTo(200, 4);
    expect(lineToPreviewScrollTop(20, anchors, totalLines, scrollHeight, clientHeight)).toBeCloseTo(600, 4);
    expect(lineToPreviewScrollTop(30, anchors, totalLines, scrollHeight, clientHeight)).toBeCloseTo(900, 4);

    // Midpoint between anchors (10 -> 200, 20 -> 600 => line 15 -> 400).
    expect(lineToPreviewScrollTop(15, anchors, totalLines, scrollHeight, clientHeight)).toBeCloseTo(400, 4);
    expect(previewScrollTopToLine(400, anchors, totalLines, scrollHeight, clientHeight)).toBeCloseTo(15, 4);

    // Exact round-trip invertibility across the entire scrollable range [0, maxScroll].
    let prevLine = 1;
    for (let y = 0; y <= 1000; y += 50) {
      const line = previewScrollTopToLine(y, anchors, totalLines, scrollHeight, clientHeight);
      expect(line).toBeGreaterThanOrEqual(prevLine);
      prevLine = line;
      const roundTripY = lineToPreviewScrollTop(line, anchors, totalLines, scrollHeight, clientHeight);
      expect(roundTripY).toBeCloseTo(y, 3);
    }

    // Clamping past maxScroll.
    expect(lineToPreviewScrollTop(40, anchors, totalLines, scrollHeight, clientHeight)).toBe(1000);
    expect(lineToPreviewScrollTop(999, anchors, totalLines, scrollHeight, clientHeight)).toBe(1000);
  });

  it('handles non-scrollable viewports, empty anchors, and flat anchor segments without NaN', () => {
    // Non-scrollable container.
    expect(lineToPreviewScrollTop(15, anchors, 40, 300, 400)).toBe(0);
    expect(previewScrollTopToLine(100, anchors, 40, 300, 400)).toBe(1);

    // Empty anchors fall back to proportional mapping.
    expect(lineToPreviewScrollTop(21, [], 41, 1400, 400)).toBeCloseTo(500, 4);
    expect(previewScrollTopToLine(500, [], 41, 1400, 400)).toBeCloseTo(21, 4);

    // Flat segments (two anchors with identical top) never divide by zero.
    const flat: SyncAnchor[] = [
      { line: 1, endLine: 1, top: 0, bottom: 20 },
      { line: 5, endLine: 5, top: 100, bottom: 100 },
      { line: 10, endLine: 10, top: 100, bottom: 140 },
      { line: 20, endLine: 20, top: 500, bottom: 540 },
    ];
    const line = previewScrollTopToLine(100, flat, 20, 800, 200);
    expect(Number.isFinite(line)).toBe(true);
    expect(line).toBeCloseTo(5, 4);
  });

  it('collects DOM anchors relative to scrollTop, preferring tighter nested spans and clamping monotonicity', () => {
    const container = document.createElement('div');
    container.scrollTop = 150;
    const mockRect = (el: HTMLElement, top: number, height: number) => {
      el.getBoundingClientRect = () =>
        ({ top, bottom: top + height, height, width: 600, left: 0, right: 600, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    };
    mockRect(container, 50, 400); // baseTop = 50 - 150 = -100

    const h1 = document.createElement('h1');
    h1.setAttribute('data-src-line', '1');
    h1.setAttribute('data-src-line-end', '1');
    mockRect(h1, -80, 40); // content top = 20

    const ul = document.createElement('ul');
    ul.setAttribute('data-src-line', '5');
    ul.setAttribute('data-src-line-end', '8');
    mockRect(ul, 100, 160); // content top = 200 (span 3)

    const li1 = document.createElement('li');
    li1.setAttribute('data-src-line', '5');
    li1.setAttribute('data-src-line-end', '5');
    mockRect(li1, 105, 30); // content top = 205 (span 0 -> preferred over ul!)

    const li2 = document.createElement('li');
    li2.setAttribute('data-src-line', '6');
    li2.setAttribute('data-src-line-end', '6');
    mockRect(li2, 102, 30); // content top = 202 (< 205 -> clamped to 205 for monotonicity!)

    ul.append(li1, li2);
    container.append(h1, ul);

    const measured = collectSyncAnchors(container);
    expect(measured).toEqual([
      { line: 1, endLine: 1, top: 20, bottom: 60 },
      { line: 5, endLine: 5, top: 205, bottom: 235 },
      { line: 6, endLine: 6, top: 205, bottom: 235 },
    ]);
  });

  it('reads and writes fractional editor top lines respecting variable wrapped line heights', () => {
    // Line 1: y=0..20, Line 2 (wrapped 2x): y=20..60, Line 3: y=60..80, Line 4: y=80..100
    const tops = [0, 0, 20, 60, 80, 100];
    let scrollTop = 40; // halfway through line 2
    const editor: ScrollSyncEditorLike = {
      getModel: () => ({ getLineCount: () => 4 }),
      getVisibleRanges: () => [{ startLineNumber: 2 }],
      getScrollTop: () => scrollTop,
      setScrollTop: (y) => {
        scrollTop = y;
      },
      getTopForLineNumber: (n) => tops[n] ?? 100,
    };

    expect(getEditorTopLine(editor)).toBeCloseTo(2.5, 4);
    setEditorTopLine(editor, 2.25);
    expect(scrollTop).toBe(30); // 20 + 0.25 * (60 - 20)
  });
});

describe('createPreviewScrollSync echo suppression and rAF coalescing', () => {
  it('coalesces rapid scroll events into one rAF and suppresses bidirectional echo loops within 120ms', () => {
    let clock = 1000;
    let nextFrameId = 1;
    const frames = new Map<number, () => void>();
    const flushFrame = () => {
      const pending = [...frames.entries()];
      frames.clear();
      for (const [, cb] of pending) cb();
    };

    const anchors: SyncAnchor[] = [
      { line: 1, endLine: 1, top: 0, bottom: 30 },
      { line: 11, endLine: 11, top: 500, bottom: 530 },
      { line: 21, endLine: 21, top: 1000, bottom: 1030 },
    ];

    let sourceLine = 1;
    let previewTop = 0;
    const setPreviewSpy = vi.fn((y: number) => {
      previewTop = y;
      // Simulate immediate browser scroll event echo from programmatic preview scroll!
      sync.onPreviewScroll();
    });
    const setSourceSpy = vi.fn((line: number) => {
      sourceLine = line;
      // Simulate immediate Monaco scroll event echo from programmatic editor scroll!
      sync.onSourceScroll();
    });

    const sync = createPreviewScrollSync(
      {
        getSourceTopLine: () => sourceLine,
        setSourceTopLine: setSourceSpy,
        getTotalLines: () => 21,
        getPreviewMetrics: () => ({ scrollTop: previewTop, scrollHeight: 1400, clientHeight: 400 }),
        setPreviewScrollTop: setPreviewSpy,
        getAnchors: () => anchors,
      },
      {
        lockMs: DEFAULT_SYNC_LOCK_MS,
        now: () => clock,
        scheduleFrame: (cb) => {
          const id = nextFrameId++;
          frames.set(id, cb);
          return id;
        },
        cancelFrame: (id) => {
          frames.delete(id);
        },
      },
    );

    // 1. Rapid source scrolls coalesce into a single rAF write.
    sourceLine = 4;
    sync.onSourceScroll();
    sourceLine = 7;
    sync.onSourceScroll();
    sourceLine = 11;
    sync.onSourceScroll();
    expect(frames.size).toBe(1);
    expect(setPreviewSpy).not.toHaveBeenCalled();

    flushFrame();
    expect(setPreviewSpy).toHaveBeenCalledTimes(1);
    expect(previewTop).toBeCloseTo(500, 4);
    // Echo triggered inside setPreviewSpy was suppressed -> no pending preview frame, zero calls to setSourceTopLine!
    expect(frames.size).toBe(0);
    expect(setSourceSpy).not.toHaveBeenCalled();
    expect(sync.isLockedBy('source')).toBe(true);

    // 2. Preview scroll arriving 60ms later (< 120ms lock window) is still suppressed.
    clock += 60;
    previewTop = 505;
    sync.onPreviewScroll();
    expect(frames.size).toBe(0);
    expect(setSourceSpy).not.toHaveBeenCalled();

    // 3. After 120ms lock window expires, preview drives source smoothly and suppresses source echo.
    clock += 70; // total 130ms > 120ms
    expect(sync.isLockedBy('source')).toBe(false);
    previewTop = 750;
    sync.onPreviewScroll();
    expect(frames.size).toBe(1);
    flushFrame();
    expect(setSourceSpy).toHaveBeenCalledTimes(1);
    expect(sourceLine).toBeCloseTo(16, 4);
    expect(setPreviewSpy).toHaveBeenCalledTimes(1); // source echo suppressed!
    expect(frames.size).toBe(0);
    expect(sync.isLockedBy('preview')).toBe(true);

    // 4. dispose() cancels any queued frame.
    clock += 200;
    sourceLine = 2;
    sync.onSourceScroll();
    expect(frames.size).toBe(1);
    sync.dispose();
    expect(frames.size).toBe(0);
  });
});

it('only renders a document when exactly one preview claims the path', () => {
  expect(previewFor('docs/index.mdx', [preview])).toBe(preview);
  expect(previewFor('notes.txt', [preview])).toBeUndefined();
  expect(previewFor('index.md', [preview, { ...preview }])).toBeUndefined();
});

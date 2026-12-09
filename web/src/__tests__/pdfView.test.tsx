// @vitest-environment jsdom
//
// The PDF viewer plugin's view (plugins/pdf/PdfView.tsx), with pdf.js stood in
// for: it is read from its bytes; a new version is drawn behind the one
// shown at the reader's zoom and scroll position and takes its place once
// a page is drawn, the old one released; a version pdf.js cannot read
// leaves the one shown; the toolbar pages, zooms and finds. pdf.js's
// stylesheet, the installed version's, is scoped to the view
// (plugins/pdf/scope.ts): none of its rules reaches the app's own elements.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { isItem, useMenu } from '../contextMenu';
import { activeFindTarget, resetFindTargets } from '../findTarget';
import { t } from '../i18n';
import { docViewState, resetDocViewState } from '../lib/docViewState';
import { ScrollLink } from '../lib/scrollLink';
import { PDF_VIEW_CLASS, PDF_VIEW_SCOPE, ROOT_PROPERTIES, ROOT_SET_BY_PDFJS, scopePdfViewerCss } from '../plugins/pdf/scope';
import { pdfDocView } from '../plugins/pdf/viewState';
import { createRoot, type Root } from 'react-dom/client';

type Handler = (e: unknown) => void;
class FakeBus {
  handlers = new Map<string, Array<{ fn: Handler; once: boolean }>>();
  dispatched: Array<[string, unknown]> = [];
  on(name: string, fn: Handler, o?: { once?: boolean }) {
    this.handlers.set(name, [...(this.handlers.get(name) ?? []), { fn, once: !!o?.once }]);
  }
  dispatch(name: string, e: unknown = {}) {
    this.dispatched.push([name, e]);
    const hs = this.handlers.get(name) ?? [];
    this.handlers.set(
      name,
      hs.filter((h) => !h.once),
    );
    for (const h of hs) h.fn(e);
  }
}

const viewers: FakeViewer[] = [];
class FakeViewer {
  container: HTMLDivElement;
  eventBus: FakeBus;
  doc: unknown;
  currentScaleValue = '';
  currentScale = 1;
  currentPageNumber = 1;
  constructor(o: { container: HTMLDivElement; eventBus: FakeBus }) {
    this.container = o.container;
    this.eventBus = o.eventBus;
    viewers.push(this);
  }
  setDocument(doc: unknown) {
    this.doc = doc;
    if (doc) queueMicrotask(() => this.eventBus.dispatch('pagesinit'));
  }
  increaseScale() {
    this.currentScale *= 1.1;
  }
  decreaseScale() {
    this.currentScale /= 1.1;
  }
}

const loads: Array<{ data?: Uint8Array; url?: string; isEvalSupported?: boolean }> = [];
const destroyed: string[] = [];
let failNext = false;

let docNumPages = 3;

vi.mock('../plugins/pdf/pdfjs', () => ({
  documentOptions: { isEvalSupported: false },
  pdfL10n: {},
  loadPdfJs: async () => ({
    lib: {
      AnnotationMode: { ENABLE: 1 },
      getDocument(o: { data?: Uint8Array; url?: string; isEvalSupported?: boolean }) {
        loads.push(o);
        const name = o.data ? new TextDecoder().decode(o.data) : String(o.url);
        const fail = failNext;
        failNext = false;
        const task = { destroy: async () => void destroyed.push(name) };
        const doc = { numPages: docNumPages, loadingTask: task, name };
        return { promise: fail ? Promise.reject(new Error('Invalid PDF structure.')) : Promise.resolve(doc), destroy: task.destroy };
      },
    },
    viewer: {
      EventBus: FakeBus,
      PDFViewer: FakeViewer,
      PDFLinkService: class {
        setViewer() {}
        setDocument() {}
      },
      PDFFindController: class {},
      LinkTarget: { BLANK: 2 },
    },
  }),
}));

import { PdfView } from '../plugins/pdf/PdfView';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const flush = async () => {
  for (let i = 0; i < 6; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
};
const show = (body: string, version: string) =>
  act(async () => root.render(createElement(PdfView, { blob: new Blob([body]), version, title: '/p/paper.pdf' })));

beforeEach(() => {
  viewers.length = 0;
  loads.length = 0;
  destroyed.length = 0;
  docNumPages = 3;
  resetDocViewState();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  resetDocViewState();
});

describe('PdfView', () => {
  it('reads the PDF from its bytes, without code compiled from it', async () => {
    await show('v1', '2-1');
    await flush();
    expect(new TextDecoder().decode(loads[0].data)).toBe('v1');
    expect(loads[0].isEvalSupported).toBe(false);
    expect(viewers).toHaveLength(1);
    expect(viewers[0].container.classList.contains('pdf-next')).toBe(false);
    expect(host.textContent).toContain('/ 3');
  });

  it('a new version takes the reader’s place behind the one shown, then replaces it', async () => {
    await show('v1', '2-1');
    await flush();
    const first = viewers[0];
    first.currentScaleValue = 'page-width';
    first.container.scrollTop = 1234;
    first.container.scrollLeft = 5;
    await show('v2', '2-2');
    await flush();
    expect(viewers).toHaveLength(2);
    const second = viewers[1];
    // Drawn behind the one shown, where the reader was, inert to selection and find.
    expect(second.container.classList.contains('pdf-next')).toBe(true);
    expect(second.container.hasAttribute('inert')).toBe(true);
    expect(second.currentScaleValue).toBe('page-width');
    expect(second.container.scrollTop).toBe(1234);
    expect(second.container.scrollLeft).toBe(5);
    expect(first.container.isConnected).toBe(true);
    // Its page drawn: it is shown, and the old one released.
    await act(async () => second.eventBus.dispatch('pagerendered', { pageNumber: 4 }));
    await flush();
    expect(second.container.classList.contains('pdf-next')).toBe(false);
    expect(second.container.hasAttribute('inert')).toBe(false);
    expect(first.container.isConnected).toBe(false);
    expect(first.doc).toBeNull();
    expect(destroyed).toEqual(['v1']);
  });

  it('a version pdf.js cannot read leaves the one shown', async () => {
    await show('v1', '2-1');
    await flush();
    failNext = true;
    await show('broken', '6-2');
    await flush();
    expect(viewers).toHaveLength(1);
    expect(viewers[0].container.isConnected).toBe(true);
    expect(host.querySelector('.error')).toBeNull();
  });

  // Two versions side by side (the Git diff) scroll together: where one
  // is scrolled to, as a fraction of its range, the other goes; the scroll
  // that causes is not told back.
  it('views joined by a link scroll together', async () => {
    const link = new ScrollLink();
    const other = document.createElement('div');
    document.body.append(other);
    const root2 = createRoot(other);
    await act(async () => root.render(createElement(PdfView, { blob: new Blob(['a']), version: '1-1', title: 'a.pdf', scroll: link })));
    await act(async () => root2.render(createElement(PdfView, { blob: new Blob(['b']), version: '1-1', title: 'b.pdf', scroll: link })));
    await flush();
    const [a, b] = viewers.map((v) => v.container);
    const size = (el: HTMLElement, height: number) => {
      Object.defineProperty(el, 'scrollHeight', { value: height, configurable: true });
      Object.defineProperty(el, 'clientHeight', { value: 100, configurable: true });
    };
    size(a, 1100);
    size(b, 2100);
    const scrolled = (el: HTMLElement, top: number) => {
      el.scrollTop = top;
      el.dispatchEvent(new Event('scroll'));
    };
    scrolled(a, 500);
    expect(b.scrollTop).toBe(1000);
    // The scroll that caused, not told back.
    a.scrollTop = 0;
    b.dispatchEvent(new Event('scroll'));
    expect(a.scrollTop).toBe(0);
    scrolled(b, 2000);
    expect(a.scrollTop).toBe(1000);
    // Parted: no longer followed.
    await act(async () => root2.unmount());
    scrolled(a, 100);
    expect(b.scrollTop).toBe(2000);
    // A view shown later starts where the last one was.
    const proto = HTMLElement.prototype;
    Object.defineProperty(proto, 'scrollHeight', { value: 2100, configurable: true });
    Object.defineProperty(proto, 'clientHeight', { value: 100, configurable: true });
    try {
      const root3 = createRoot(other);
      await act(async () => root3.render(createElement(PdfView, { blob: new Blob(['c']), version: '1-1', title: 'c.pdf', scroll: link })));
      await flush();
      expect(viewers[2].container.scrollTop).toBe(200);
      await act(async () => root3.unmount());
    } finally {
      delete (proto as { scrollHeight?: number }).scrollHeight;
      delete (proto as { clientHeight?: number }).clientHeight;
    }
    other.remove();
  });

  it('a first version pdf.js cannot read says so', async () => {
    failNext = true;
    await show('broken', '6-1');
    await flush();
    expect(host.querySelector('.error')?.textContent).toMatch(/could not be shown/);
  });

  it('goes through pages, zooms and finds', async () => {
    await show('v1', '2-1');
    await flush();
    const v = viewers[0];
    const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
    await act(async () => button('Next page').click());
    expect(v.currentPageNumber).toBe(2);
    await act(async () => button('Fit to width').click());
    expect(v.currentScaleValue).toBe('page-width');
    await act(async () => button('Find in the document').click());
    const input = host.querySelector<HTMLInputElement>('.find-input')!;
    expect(input).not.toBeNull();
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      set.call(input, 'theorem');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(v.eventBus.dispatched.find(([n]) => n === 'find')?.[1]).toMatchObject({ query: 'theorem', type: '' });
  });

  it('registers FindTarget reachable from enclosing pane header and provides right-click menu', async () => {
    // Wrap host inside a .pane with a .pane-header sibling, mirroring PreviewPane.
    const pane = document.createElement('div');
    pane.className = 'pane';
    pane.setAttribute('data-m', 'local');
    pane.setAttribute('data-pane', 'preview:pdf1');
    const header = document.createElement('button');
    header.className = 'pane-header';
    header.setAttribute('data-m', 'local');
    header.setAttribute('data-pane', 'preview:pdf1');
    pane.append(header, host);
    document.body.append(pane);
    try {
      await show('v1', '2-1');
      await flush();
      const v = viewers[0];

      // Focusing the pane header still resolves PdfView's FindTarget.
      header.focus();
      const target = activeFindTarget();
      expect(target).toBeDefined();
      await act(async () => target!.open('lemma'));
      expect(v.eventBus.dispatched.find(([n]) => n === 'find')?.[1]).toMatchObject({ query: 'lemma', type: '' });

      await act(async () => target!.next?.());
      expect(v.eventBus.dispatched.at(-1)).toEqual([
        'find',
        expect.objectContaining({ query: 'lemma', type: 'again', findPrevious: false }),
      ]);
      await act(async () => target!.previous?.());
      expect(v.eventBus.dispatched.at(-1)).toEqual([
        'find',
        expect.objectContaining({ query: 'lemma', type: 'again', findPrevious: true }),
      ]);

      // Toggle Match Case forwards caseSensitive: true.
      const caseBtn = host.querySelector<HTMLButtonElement>(`button[aria-label="${t('find.matchCase')}"]`)!;
      await act(async () => caseBtn.click());
      expect(v.eventBus.dispatched.at(-1)).toEqual(['find', expect.objectContaining({ query: 'lemma', caseSensitive: true })]);

      // Right-click on .pdf-body opens context menu with Find and Reset Zoom.
      const body = host.querySelector<HTMLElement>('.pdf-body')!;
      v.currentScaleValue = 'page-width';
      await act(async () => body.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 20 })));
      const items = (useMenu.getState().menu?.entries ?? []).filter(isItem);
      expect(items.map((i) => i.label)).toContain(t('pdf.find'));
      expect(items.map((i) => i.label)).toContain(t('pdf.resetZoom'));
      await act(async () => items.find((i) => i.label === t('pdf.resetZoom'))!.run!());
      expect(v.currentScaleValue).toBe('auto');

      await act(async () => target!.close?.());
      expect(v.eventBus.dispatched.at(-1)?.[0]).toBe('findbarclose');
    } finally {
      resetFindTargets();
      useMenu.setState({ menu: undefined });
      document.body.append(host);
      pane.remove();
    }
  });

  it('persists page, zoom, and scroll ratios and restores them inside pagesinit BEFORE revealing .pdf-next (zero page-1 flash)', async () => {
    docNumPages = 12;
    const proto = HTMLElement.prototype;
    Object.defineProperty(proto, 'scrollHeight', { value: 2100, configurable: true });
    Object.defineProperty(proto, 'clientHeight', { value: 100, configurable: true });
    Object.defineProperty(proto, 'scrollWidth', { value: 1100, configurable: true });
    Object.defineProperty(proto, 'clientWidth', { value: 100, configurable: true });

    try {
      // 1. Open PDF in pane 1, navigate to page 7, zoom to page-width, and scroll to 55% down / 25% right.
      await act(async () =>
        root.render(
          createElement(PdfView, {
            blob: new Blob(['paper-v1']),
            version: '1-1',
            title: '/docs/paper.pdf',
            storageKey: { m: 'm1', pane: 'preview:p1', path: '/docs/paper.pdf' },
          }),
        ),
      );
      await flush();
      const first = viewers[0];
      expect(first.container.classList.contains('pdf-next')).toBe(false);

      first.currentPageNumber = 7;
      first.currentScaleValue = 'page-width';
      first.currentScale = 1.4;
      first.container.scrollTop = 1100; // 1100 / 2000 = 0.55
      first.container.scrollLeft = 250; // 250 / 1000 = 0.25
      await act(async () => {
        first.eventBus.dispatch('pagechanging', { pageNumber: 7 });
        first.eventBus.dispatch('scalechanging', { scale: 1.4, presetValue: 'page-width' });
        first.container.dispatchEvent(new Event('scroll'));
      });

      // Unmount (closing pane 1) flushes Tier 2 state cleanly.
      await act(async () => root.unmount());
      const stored = docViewState.getTier2('m1', '/docs/paper.pdf', pdfDocView);
      expect(stored).toEqual({
        kind: 'pdf',
        page: 7,
        scaleValue: 'page-width',
        scrollTopRatio: 0.55,
        scrollLeftRatio: 0.25,
      });

      // 2. Reopen the same PDF in a brand-new pane (simulating pane close/reopen or app restart).
      root = createRoot(host);
      await act(async () =>
        root.render(
          createElement(PdfView, {
            blob: new Blob(['paper-v1']),
            version: '1-1',
            title: '/docs/paper.pdf',
            storageKey: { m: 'm1', pane: 'preview:p2', path: '/docs/paper.pdf' },
          }),
        ),
      );
      await flush();

      const restored = viewers[1];
      // STILL hidden behind .pdf-next while rendering, YET scale/page/scroll were ALREADY
      // restored synchronously inside pagesinit — zero page-1 flash!
      expect(restored.container.classList.contains('pdf-next')).toBe(true);
      expect(restored.currentScaleValue).toBe('page-width');
      expect(restored.currentPageNumber).toBe(7);
      expect(restored.container.scrollTop).toBe(1100);
      expect(restored.container.scrollLeft).toBe(250);

      // Once the restored page renders, .pdf-next is removed and the toolbar shows page 7 / 12 immediately.
      await act(async () => restored.eventBus.dispatch('pagerendered', { pageNumber: 7 }));
      await flush();
      expect(restored.container.classList.contains('pdf-next')).toBe(false);
      expect(host.querySelector<HTMLInputElement>('.pdf-page')?.value).toBe('7');
      expect(host.textContent).toContain('/ 12');

      // 3. Reopening after PDF shrinks to 4 pages clamps saved page safely to 4.
      await act(async () => root.unmount());
      docNumPages = 4;
      root = createRoot(host);
      await act(async () =>
        root.render(
          createElement(PdfView, {
            blob: new Blob(['paper-shorter']),
            version: '1-2',
            title: '/docs/paper.pdf',
            storageKey: { m: 'm1', pane: 'preview:p3', path: '/docs/paper.pdf' },
          }),
        ),
      );
      await flush();
      const clamped = viewers[2];
      expect(clamped.currentPageNumber).toBe(4);
      expect(clamped.currentScaleValue).toBe('page-width');
      await act(async () => clamped.eventBus.dispatch('pagerendered', { pageNumber: 4 }));
      await flush();
      expect(clamped.container.classList.contains('pdf-next')).toBe(false);
    } finally {
      delete (proto as { scrollHeight?: number }).scrollHeight;
      delete (proto as { clientHeight?: number }).clientHeight;
      delete (proto as { scrollWidth?: number }).scrollWidth;
      delete (proto as { clientWidth?: number }).clientWidth;
    }
  });

  it('flushes previous PDF progress and restores target PDF progress when switching files in the same pane', async () => {
    docNumPages = 10;
    docViewState.set(
      { m: 'm1', path: '/docs/b.pdf' },
      { kind: 'pdf', page: 5, scaleValue: '1.5', scrollTopRatio: 0, scrollLeftRatio: 0 },
      { flush: true },
    );

    // Open a.pdf and advance to page 3.
    await act(async () =>
      root.render(
        createElement(PdfView, {
          blob: new Blob(['pdf-a']),
          version: '1-1',
          title: '/docs/a.pdf',
          storageKey: { m: 'm1', pane: 'preview:p1', path: '/docs/a.pdf' },
        }),
      ),
    );
    await flush();
    const viewerA = viewers[0];
    viewerA.currentPageNumber = 3;
    viewerA.currentScaleValue = 'page-width';
    await act(async () => viewerA.eventBus.dispatch('pagechanging', { pageNumber: 3 }));

    // Step to sibling b.pdf in the SAME mounted PdfView: must save a.pdf (page 3) and restore b.pdf (page 5, 1.5).
    await act(async () =>
      root.render(
        createElement(PdfView, {
          blob: new Blob(['pdf-b']),
          version: '1-1',
          title: '/docs/b.pdf',
          storageKey: { m: 'm1', pane: 'preview:p1', path: '/docs/b.pdf' },
        }),
      ),
    );
    await flush();

    expect(docViewState.getTier2('m1', '/docs/a.pdf', pdfDocView)).toMatchObject({ page: 3, scaleValue: 'page-width' });
    const viewerB = viewers[1];
    expect(viewerB.currentPageNumber).toBe(5);
    expect(viewerB.currentScaleValue).toBe('1.5');
    await act(async () => viewerB.eventBus.dispatch('pagerendered', { pageNumber: 5 }));
    await flush();
    expect(viewerB.container.classList.contains('pdf-next')).toBe(false);
    expect(host.querySelector<HTMLInputElement>('.pdf-page')?.value).toBe('5');
  });
});

// Node's file system, without its types in the browser project; the tests
// run in the web UI's directory.
const fsModule = 'node:fs';
const { readFileSync } = (await import(/* @vite-ignore */ fsModule)) as { readFileSync(p: string, enc: 'utf8'): string };
const PDFJS_WEB = 'node_modules/pdfjs-dist/web/';

/** The preludes of a stylesheet's top-level blocks. */
function topLevel(css: string): string[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{') {
      if (depth++ === 0) out.push(text.slice(start, i).trim());
    } else if (text[i] === '}') {
      if (--depth === 0) start = i + 1;
    } else if (text[i] === ';' && depth === 0) start = i + 1;
  }
  return out;
}

describe("pdf.js's stylesheet, scoped to the PDF view", () => {
  const css = readFileSync(PDFJS_WEB + 'pdf_viewer.css', 'utf8');

  it('is scoped to the class the view is drawn in', async () => {
    await show('v1', '2-1');
    expect(host.firstElementChild?.classList.contains(PDF_VIEW_CLASS)).toBe(true);
    expect(PDF_VIEW_SCOPE).toBe(`:where(.${PDF_VIEW_CLASS})`);
  });

  it("nests every rule of the installed version in the view's, the app's .sidebar and the page's root left alone", () => {
    // What made the left sidebar pdf.js's floating panel once a PDF was
    // shown: rules of the page as a whole.
    expect(topLevel(css)).toEqual(expect.arrayContaining(['.sidebar', ':root']));
    const scoped = scopePdfViewerCss(css);
    expect(scoped).toBeDefined();
    expect(topLevel(scoped!)).toEqual([PDF_VIEW_SCOPE]);
    expect(scoped).not.toMatch(/:root/);
    // The view keeps the theme's color scheme and what pdf.js sets on the
    // root: :root's rules, now the view's own (&), declare neither.
    const own = [...scoped!.matchAll(/&\s*\{([^{}]*)\}/g)].map((m) => m[1]);
    expect(own.length).toBeGreaterThan(0);
    for (const body of own) for (const name of ROOT_PROPERTIES) expect(body).not.toMatch(new RegExp(`(^|[;{\\s])${name}\\s*:`));
  });

  it('keeps off the view exactly what the viewer sets on the root', () => {
    const viewer = readFileSync(PDFJS_WEB + 'pdf_viewer.mjs', 'utf8');
    const set = [...viewer.matchAll(/docStyle\.setProperty\(\s*["'](--[\w-]+)["']/g)].map((m) => m[1]);
    expect([...new Set(set)].sort()).toEqual([...ROOT_SET_BY_PDFJS].sort());
  });

  it(":root's declarations go to the view, at the top level and in a media query; the rest nests as it is", () => {
    expect(
      scopePdfViewerCss(
        ':root { color-scheme: light dark; --viewer-container-height: 0; --page-margin: 1px }\n' +
          '.sidebar { width: 239px; background: url(a;b.svg) }\n' +
          '@media print { :root { --x: 1 } .a { color: red } }',
      ),
    ).toBe(
      `${PDF_VIEW_SCOPE} {\n& { --page-margin: 1px }\n.sidebar { width: 239px; background: url(a;b.svg) }\n` +
        '@media print { & { --x: 1 } .a { color: red } }\n}\n',
    );
  });

  it('refuses what a nested rule cannot hold, so the build fails rather than the page', () => {
    for (const bad of [
      '@import url(x.css);\n.a { color: red }',
      '@font-face { font-family: x; src: url(x.woff2) }',
      '@keyframes spin { from { opacity: 0 } }',
      ':root .a { color: red }',
      '.a { color: red',
      '.a { color: red } }',
    ])
      expect(scopePdfViewerCss(bad), bad).toBeUndefined();
  });
});

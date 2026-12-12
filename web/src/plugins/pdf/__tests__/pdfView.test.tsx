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
import { isItem, useMenu } from '../../../contextMenu';
import { activeFindTarget, resetFindTargets } from '../../../findTarget';
import { t } from '../../../i18n';
import { docViewState, resetDocViewState } from '../../../lib/docViewState';
import { ScrollLink } from '../../../lib/scrollLink';
import { PDF_VIEW_CLASS, PDF_VIEW_SCOPE, ROOT_PROPERTIES, ROOT_SET_BY_PDFJS, scopePdfViewerCss } from '../scope';
import { pdfDocView } from '../viewState';
import { followPinch, resetPaneZoom } from '../../../zoom';
import { createRoot, type Root } from 'react-dom/client';
import { ActionBar, createPaneHeaderStore, PaneHeaderSlot } from '../../../ui';

type Handler = (e: unknown) => void;
class FakeBus {
  handlers = new Map<string, Array<{ fn: Handler; once: boolean }>>();
  dispatched: Array<[string, unknown]> = [];
  on(name: string, fn: Handler, o?: { once?: boolean }) {
    this.handlers.set(name, [...(this.handlers.get(name) ?? []), { fn, once: !!o?.once }]);
  }
  off(name: string, fn: Handler) {
    this.handlers.set(
      name,
      (this.handlers.get(name) ?? []).filter((h) => h.fn !== fn),
    );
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
  private _currentScaleValue = '';
  scaleAssignments: string[] = [];
  currentScale = 1;
  currentPageNumber = 1;
  scrollCalls: Array<{ pageNumber: number; destArray?: unknown[]; allowNegativeOffset?: boolean }> = [];
  get currentScaleValue() {
    return this._currentScaleValue;
  }
  set currentScaleValue(v: string) {
    this._currentScaleValue = v;
    this.scaleAssignments.push(v);
  }
  constructor(o: { container: HTMLDivElement; eventBus: FakeBus }) {
    this.container = o.container;
    this.eventBus = o.eventBus;
    viewers.push(this);
  }
  scrollPageIntoView(params: { pageNumber: number; destArray?: unknown[]; allowNegativeOffset?: boolean }) {
    this.scrollCalls.push(params);
    this.currentPageNumber = params.pageNumber;
  }
  setDocument(doc: unknown) {
    this.doc = doc;
    if (doc) queueMicrotask(() => this.eventBus.dispatch('pagesinit'));
  }
  // pdf.js's steps set the scale's value to the number.
  increaseScale() {
    this.currentScale *= 1.1;
    this._currentScaleValue = String(this.currentScale);
  }
  decreaseScale() {
    this.currentScale /= 1.1;
    this._currentScaleValue = String(this.currentScale);
  }
}

const loads: Array<{ data?: Uint8Array; url?: string; isEvalSupported?: boolean }> = [];
const destroyed: string[] = [];
let failNext = false;

let docNumPages = 3;

vi.mock('../pdfjs', () => ({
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

import { PdfView, SWAP_MS } from '../PdfView';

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
    // The zoom's levels, in a dropdown (the levels grow).
    await act(async () => host.querySelector<HTMLButtonElement>('.pdf-zoom')!.click());
    const level = [...document.querySelectorAll<HTMLElement>('.picker-row')].find((r) => r.textContent === 'Fit to width')!;
    await act(async () => level.click());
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

  // The page's number is typed: Enter goes there (the kit's number field).
  it('goes to the page typed in its field', async () => {
    docNumPages = 12;
    await show('v1', '2-1');
    await flush();
    const v = viewers[0];
    const field = host.querySelector<HTMLInputElement>('.pdf-page input')!;
    expect(host.textContent).toContain('/ 12');
    await act(async () => {
      field.focus();
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      set.call(field, '7');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(v.currentPageNumber).toBe(7);
  });

  // The zoom's levels grow: a dropdown of the fits and the sizes.
  it('lists its zoom levels in a dropdown', async () => {
    await show('v1', '2-1');
    await flush();
    await act(async () => host.querySelector<HTMLButtonElement>('.pdf-zoom')!.click());
    const rows = [...document.querySelectorAll<HTMLElement>('.picker-row')].map((r) => r.textContent);
    expect(rows).toEqual([
      t('pdf.zoom.auto'),
      t('pdf.zoom.pageFit'),
      t('pdf.fitWidth'),
      '50%',
      '75%',
      '100%',
      '125%',
      '150%',
      '200%',
      '300%',
      '400%',
    ]);
    await act(async () => [...document.querySelectorAll<HTMLElement>('.picker-row')].find((r) => r.textContent === '150%')!.click());
    expect(viewers[0].currentScaleValue).toBe('1.5');
  });

  // In a pane with a header (the editor's), its controls go there: no line
  // of its own over the document.
  it("puts its pages and zoom in the pane's header", async () => {
    const store = createPaneHeaderStore();
    await act(async () =>
      root.render(
        createElement(
          PaneHeaderSlot.Provider,
          { value: store },
          createElement(PdfView, { blob: new Blob(['v1']), version: '2-1', title: '/p/paper.pdf' }),
        ),
      ),
    );
    await flush();
    expect(host.querySelector('.pdf-toolbar')).toBeNull();
    expect(store.get().actions.map((i) => i.id)).toEqual([
      'pdf.previous',
      'pdf.page',
      'pdf.next',
      'pdf.zoomOut',
      'pdf.zoom',
      'pdf.zoomIn',
      'pdf.find',
    ]);
    // Drawn by the header, they act on the document.
    const header = document.createElement('div');
    document.body.append(header);
    const headerRoot = createRoot(header);
    try {
      await act(async () => headerRoot.render(createElement(ActionBar, { items: store.get().actions, label: 'header' })));
      await act(async () => header.querySelector<HTMLButtonElement>(`button[aria-label="${t('pdf.nextPage')}"]`)!.click());
      expect(viewers[0].currentPageNumber).toBe(2);
    } finally {
      await act(async () => headerRoot.unmount());
      header.remove();
    }
  });

  // A pinch over the document (zoom.ts) zooms it through the viewer's own
  // steps, as its buttons do; Reset Zoom of its pane fits it again.
  it('zooms with a pinch, and fits again on Reset Zoom', async () => {
    const off = followPinch();
    try {
      await show('v1', '2-1');
      await flush();
      const v = viewers[0];
      const body = host.querySelector('.pdf-body')!;
      const pinch = (deltaY: number) =>
        act(() => void body.dispatchEvent(new WheelEvent('wheel', { deltaY, ctrlKey: true, bubbles: true, cancelable: true })));
      expect(resetPaneZoom(host)).toBe(false);
      pinch(-100);
      expect(v.currentScale).toBeCloseTo(1.1);
      pinch(100);
      pinch(100);
      expect(v.currentScale).toBeCloseTo(1 / 1.1);
      expect(resetPaneZoom(host)).toBe(true);
      expect(v.currentScaleValue).toBe('auto');
    } finally {
      off();
    }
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
      expect(host.querySelector<HTMLInputElement>('.pdf-page input')?.value).toBe('7');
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
    expect(host.querySelector<HTMLInputElement>('.pdf-page input')?.value).toBe('5');
  });

  it('preserves reading position when hidden/unmounted (0x0 kept pane) and restores after display:none scroll reset', async () => {
    docNumPages = 12;
    let layoutCollapsed = false;
    const proto = HTMLElement.prototype;
    Object.defineProperty(proto, 'scrollHeight', { get: () => (layoutCollapsed ? 0 : 2100), configurable: true });
    Object.defineProperty(proto, 'clientHeight', { get: () => (layoutCollapsed ? 0 : 100), configurable: true });
    Object.defineProperty(proto, 'scrollWidth', { get: () => (layoutCollapsed ? 0 : 1100), configurable: true });
    Object.defineProperty(proto, 'clientWidth', { get: () => (layoutCollapsed ? 0 : 100), configurable: true });

    const blob = new Blob(['paper-v1']);
    try {
      await act(async () =>
        root.render(
          createElement(PdfView, {
            blob,
            version: '1-1',
            title: '/docs/paper.pdf',
            shown: true,
            storageKey: { m: 'm1', pane: 'editor:p1', path: '/docs/paper.pdf' },
          }),
        ),
      );
      await flush();
      const v = viewers[0];
      v.currentPageNumber = 6;
      v.currentScaleValue = 'page-width';
      v.container.scrollTop = 1000; // 1000 / 2000 = 0.5
      v.container.scrollLeft = 200; // 200 / 1000 = 0.2
      await act(async () => {
        v.eventBus.dispatch('updateviewarea', { location: { pageNumber: 6, top: 540.5, left: 12 } });
      });

      // Simulate switching to Settings or inactive tab: shown=false and browser collapses layout + resets scrollTop to 0.
      layoutCollapsed = true;
      v.container.scrollTop = 0;
      v.currentPageNumber = 1;
      await act(async () =>
        root.render(
          createElement(PdfView, {
            blob,
            version: '1-1',
            title: '/docs/paper.pdf',
            shown: false,
            storageKey: { m: 'm1', pane: 'editor:p1', path: '/docs/paper.pdf' },
          }),
        ),
      );
      // Spurious pagechanging(1) while hidden must NOT overwrite saved position.
      await act(async () => v.eventBus.dispatch('pagechanging', { pageNumber: 1 }));
      expect(docViewState.getTier2('m1', '/docs/paper.pdf', pdfDocView)).toEqual({
        kind: 'pdf',
        page: 6,
        scaleValue: 'page-width',
        scrollTopRatio: 0.5,
        scrollLeftRatio: 0.2,
        pageTop: 540.5,
        pageLeft: 12,
      });

      // Returning from Settings (shown=true, layout restored, scrollTop still 0 from display:none): restores page 6 via XYZ!
      layoutCollapsed = false;
      await act(async () =>
        root.render(
          createElement(PdfView, {
            blob,
            version: '1-1',
            title: '/docs/paper.pdf',
            shown: true,
            storageKey: { m: 'm1', pane: 'editor:p1', path: '/docs/paper.pdf' },
          }),
        ),
      );
      await flush();
      expect(v.currentPageNumber).toBe(6);
      expect(v.scrollCalls.at(-1)).toEqual({
        pageNumber: 6,
        destArray: [null, { name: 'XYZ' }, 12, 540.5, null],
        allowNegativeOffset: true,
      });

      // Hide again (collapsed 0x0) and unmount while hidden: MUST NOT clobber Tier 2 with scrollTopRatio=0.
      layoutCollapsed = true;
      v.container.scrollTop = 0;
      await act(async () =>
        root.render(
          createElement(PdfView, {
            blob,
            version: '1-1',
            title: '/docs/paper.pdf',
            shown: false,
            storageKey: { m: 'm1', pane: 'editor:p1', path: '/docs/paper.pdf' },
          }),
        ),
      );
      await act(async () => root.unmount());
      expect(docViewState.getTier2('m1', '/docs/paper.pdf', pdfDocView)).toEqual({
        kind: 'pdf',
        page: 6,
        scaleValue: 'page-width',
        scrollTopRatio: 0.5,
        scrollLeftRatio: 0.2,
        pageTop: 540.5,
        pageLeft: 12,
      });
    } finally {
      delete (proto as { scrollHeight?: number }).scrollHeight;
      delete (proto as { clientHeight?: number }).clientHeight;
      delete (proto as { scrollWidth?: number }).scrollWidth;
      delete (proto as { clientWidth?: number }).clientWidth;
    }
  });

  it('waits for target page pagerendered (ignoring Page-1 early render) and defers loading while initially hidden', async () => {
    docNumPages = 10;
    docViewState.set(
      { m: 'm1', path: '/docs/long.pdf' },
      { kind: 'pdf', page: 8, scaleValue: 'page-width', scrollTopRatio: 0.7, scrollLeftRatio: 0, pageTop: 610, pageLeft: 0 },
      { flush: true },
    );

    // Mounted in a background tab (shown=false): does not load pdf.js into a 0x0 box yet.
    await act(async () =>
      root.render(
        createElement(PdfView, {
          blob: new Blob(['long-pdf']),
          version: '1-1',
          title: '/docs/long.pdf',
          shown: false,
          storageKey: { m: 'm1', pane: 'editor:bg', path: '/docs/long.pdf' },
        }),
      ),
    );
    await flush();
    expect(viewers.length).toBe(0);

    // Becoming visible triggers load & restores page 8 via XYZ.
    await act(async () =>
      root.render(
        createElement(PdfView, {
          blob: new Blob(['long-pdf']),
          version: '1-1',
          title: '/docs/long.pdf',
          shown: true,
          storageKey: { m: 'm1', pane: 'editor:bg', path: '/docs/long.pdf' },
        }),
      ),
    );
    await flush();
    expect(viewers.length).toBe(1);
    const v = viewers[0];
    expect(v.container.classList.contains('pdf-next')).toBe(true);
    expect(v.scrollCalls[0]).toEqual({
      pageNumber: 8,
      destArray: [null, { name: 'XYZ' }, 0, 610, null],
      allowNegativeOffset: true,
    });

    // Page-1 rendering first (from currentScaleValue setter) must NOT prematurely reveal .pdf-next!
    await act(async () => v.eventBus.dispatch('pagerendered', { pageNumber: 1 }));
    await flush();
    expect(v.container.classList.contains('pdf-next')).toBe(true);

    // Once target page 8 renders, .pdf-next is revealed.
    await act(async () => v.eventBus.dispatch('pagerendered', { pageNumber: 8 }));
    await flush();
    expect(v.container.classList.contains('pdf-next')).toBe(false);
    expect(host.querySelector<HTMLInputElement>('.pdf-page input')?.value).toBe('8');
  });

  it('defers ResizeObserver refit across g.restoring without advancing prevWidth and tracks prevHeight for height-dependent presets', async () => {
    docNumPages = 10;
    const roCallbacks = new Set<() => void>();
    class FakeRO {
      private readonly cb: () => void;
      constructor(cb: () => void) {
        this.cb = cb;
        roCallbacks.add(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        roCallbacks.delete(this.cb);
      }
    }
    let rafId = 0;
    const rafMap = new Map<number, FrameRequestCallback>();
    const origRO = globalThis.ResizeObserver;
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    vi.stubGlobal('ResizeObserver', FakeRO);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = ++rafId;
      rafMap.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafMap.delete(id);
    });
    const drainRafs = () => {
      for (let guard = 0; guard < 10 && rafMap.size > 0; guard++) {
        const entries = [...rafMap.entries()];
        rafMap.clear();
        for (const [, cb] of entries) cb(0);
      }
    };

    let width = 800;
    let height = 600;
    const proto = HTMLElement.prototype;
    Object.defineProperty(proto, 'clientWidth', { get: () => width, configurable: true });
    Object.defineProperty(proto, 'clientHeight', { get: () => height, configurable: true });
    Object.defineProperty(proto, 'scrollWidth', { value: 1200, configurable: true });
    Object.defineProperty(proto, 'scrollHeight', { value: 2600, configurable: true });

    try {
      docViewState.set(
        { m: 'm1', path: '/docs/resize.pdf' },
        { kind: 'pdf', page: 4, scaleValue: 'page-width', scrollTopRatio: 0.4, scrollLeftRatio: 0, pageTop: 320, pageLeft: 0 },
        { flush: true },
      );
      await act(async () =>
        root.render(
          createElement(PdfView, {
            blob: new Blob(['resize-v1']),
            version: '1-1',
            title: '/docs/resize.pdf',
            storageKey: { m: 'm1', pane: 'preview:r1', path: '/docs/resize.pdf' },
          }),
        ),
      );
      await flush();
      const v = viewers[0];
      await act(async () => v.eventBus.dispatch('pagerendered', { pageNumber: 4 }));
      await flush();
      // g.restoring is still true until the 2-rAF settle fires!
      v.scaleAssignments.length = 0;
      v.scrollCalls.length = 0;

      // Resize width while g.restoring is true: must NOT refit yet and must NOT overwrite prevWidth.
      width = 500;
      act(() => {
        for (const cb of roCallbacks) cb();
      });
      expect(v.scaleAssignments).toEqual([]);

      // Once g.restoring settles (2 rAFs), the pending resize refit runs automatically.
      act(() => drainRafs());
      expect(v.scaleAssignments).toEqual(['page-width']);
      expect(v.scrollCalls.at(-1)).toEqual({
        pageNumber: 4,
        destArray: [null, { name: 'XYZ' }, 0, 320, null],
        allowNegativeOffset: true,
      });

      // Height-only resize with page-width does NOT unnecessarily refit.
      v.scaleAssignments.length = 0;
      height = 450;
      act(() => {
        for (const cb of roCallbacks) cb();
      });
      expect(v.scaleAssignments).toEqual([]);

      // Height-only resizes DO refit height-dependent presets ('page-fit', 'page-height', 'auto').
      for (const preset of ['page-fit', 'page-height', 'auto'] as const) {
        v.currentScaleValue = preset;
        v.scaleAssignments.length = 0;
        height += 50;
        act(() => {
          for (const cb of roCallbacks) cb();
          drainRafs();
        });
        expect(v.scaleAssignments, preset).toEqual([preset]);
      }
    } finally {
      delete (proto as { clientWidth?: number }).clientWidth;
      delete (proto as { clientHeight?: number }).clientHeight;
      delete (proto as { scrollWidth?: number }).scrollWidth;
      delete (proto as { scrollHeight?: number }).scrollHeight;
      vi.stubGlobal('ResizeObserver', origRO);
      vi.stubGlobal('requestAnimationFrame', origRaf);
      vi.stubGlobal('cancelAnimationFrame', origCancelRaf);
    }
  });

  it('defers hidden-pane version reloads after everShown, avoids reloading unchanged versions, and heals currentScale <= 0 on show', async () => {
    docNumPages = 10;
    const blob1 = new Blob(['v1']);
    const blob2 = new Blob(['v2']);
    const proto = HTMLElement.prototype;
    Object.defineProperty(proto, 'scrollHeight', { value: 2100, configurable: true });
    Object.defineProperty(proto, 'clientHeight', { value: 100, configurable: true });
    Object.defineProperty(proto, 'scrollWidth', { value: 1100, configurable: true });
    Object.defineProperty(proto, 'clientWidth', { value: 100, configurable: true });

    try {
      await act(async () =>
        root.render(
          createElement(PdfView, {
            blob: blob1,
            version: '1-1',
            title: '/docs/latex.pdf',
            shown: true,
            storageKey: { m: 'm1', pane: 'preview:l1', path: '/docs/latex.pdf' },
          }),
        ),
      );
      await flush();
      expect(viewers).toHaveLength(1);
      const v1 = viewers[0];
      v1.currentPageNumber = 5;
      v1.currentScaleValue = 'page-width';
      v1.container.scrollTop = 1000;
      await act(async () => {
        v1.eventBus.dispatch('updateviewarea', { location: { pageNumber: 5, top: 420, left: 10 } });
      });

      // Hide pane, then deliver v2 while hidden: must defer loading v2 until visible.
      await act(async () =>
        root.render(
          createElement(PdfView, {
            blob: blob1,
            version: '1-1',
            title: '/docs/latex.pdf',
            shown: false,
            storageKey: { m: 'm1', pane: 'preview:l1', path: '/docs/latex.pdf' },
          }),
        ),
      );
      await act(async () =>
        root.render(
          createElement(PdfView, {
            blob: blob2,
            version: '1-2',
            title: '/docs/latex.pdf',
            shown: false,
            storageKey: { m: 'm1', pane: 'preview:l1', path: '/docs/latex.pdf' },
          }),
        ),
      );
      await flush();
      expect(viewers).toHaveLength(1);

      // Showing again triggers deferred v2 load at real layout dimensions.
      await act(async () =>
        root.render(
          createElement(PdfView, {
            blob: blob2,
            version: '1-2',
            title: '/docs/latex.pdf',
            shown: true,
            storageKey: { m: 'm1', pane: 'preview:l1', path: '/docs/latex.pdf' },
          }),
        ),
      );
      await flush();
      expect(viewers).toHaveLength(2);
      const v2 = viewers[1];
      await act(async () => v2.eventBus.dispatch('pagerendered', { pageNumber: 5 }));
      await flush();
      expect(v2.container.classList.contains('pdf-next')).toBe(false);

      // Hide & show again with UNCHANGED blob2/version '1-2': must NOT create a 3rd viewer.
      // Simulate corrupted negative scale (-0.05) while hidden: restoreAfterShow heals it!
      v2.currentScale = -0.05;
      v2.scaleAssignments.length = 0;
      await act(async () =>
        root.render(
          createElement(PdfView, {
            blob: blob2,
            version: '1-2',
            title: '/docs/latex.pdf',
            shown: false,
            storageKey: { m: 'm1', pane: 'preview:l1', path: '/docs/latex.pdf' },
          }),
        ),
      );
      await act(async () =>
        root.render(
          createElement(PdfView, {
            blob: blob2,
            version: '1-2',
            title: '/docs/latex.pdf',
            shown: true,
            storageKey: { m: 'm1', pane: 'preview:l1', path: '/docs/latex.pdf' },
          }),
        ),
      );
      await flush();
      expect(viewers).toHaveLength(2);
      expect(v2.scaleAssignments).toContain('page-width');
    } finally {
      delete (proto as { scrollHeight?: number }).scrollHeight;
      delete (proto as { clientHeight?: number }).clientHeight;
      delete (proto as { scrollWidth?: number }).scrollWidth;
      delete (proto as { clientWidth?: number }).clientWidth;
    }
  });

  it('constructs place with matching page/anchor (preferring prevSaved when unlaid out) and preserves XYZ coords after reload settles', async () => {
    docNumPages = 10;
    let laidOut = true;
    const proto = HTMLElement.prototype;
    Object.defineProperty(proto, 'scrollHeight', { get: () => (laidOut ? 2100 : 0), configurable: true });
    Object.defineProperty(proto, 'clientHeight', { get: () => (laidOut ? 100 : 0), configurable: true });
    Object.defineProperty(proto, 'scrollWidth', { get: () => (laidOut ? 1100 : 0), configurable: true });
    Object.defineProperty(proto, 'clientWidth', { get: () => (laidOut ? 100 : 0), configurable: true });

    try {
      const storageKey = { m: 'm1', pane: 'preview:p1', path: '/docs/anchor.pdf' };
      await act(async () =>
        root.render(createElement(PdfView, { blob: new Blob(['v1']), version: '1-1', title: '/docs/anchor.pdf', storageKey })),
      );
      await flush();
      const v1 = viewers[0];
      v1.currentPageNumber = 6;
      v1.currentScaleValue = 'page-width';
      v1.container.scrollTop = 1000;
      await act(async () => {
        v1.eventBus.dispatch('updateviewarea', { location: { pageNumber: 6, top: 540.5, left: 12 } });
      });

      // 1. Unlaid-out container with viewer page reset to 1: reload prefers prevSaved.page (6) and its XYZ anchor.
      laidOut = false;
      v1.currentPageNumber = 1;
      await act(async () =>
        root.render(createElement(PdfView, { blob: new Blob(['v2']), version: '1-2', title: '/docs/anchor.pdf', storageKey })),
      );
      await flush();
      const v2 = viewers[1];
      expect(v2.scrollCalls[0]).toEqual({
        pageNumber: 6,
        destArray: [null, { name: 'XYZ' }, 12, 540.5, null],
        allowNegativeOffset: true,
      });

      // Layout returns, page 6 renders, and post-settle saveProgress runs (after 2 rAFs) WITHOUT a new updateviewarea:
      // g.anchor was seeded from place, so pageTop/pageLeft are preserved in docViewState!
      laidOut = true;
      await act(async () => v2.eventBus.dispatch('pagerendered', { pageNumber: 6 }));
      await flush();
      // Wait for requestAnimationFrame settle (jsdom rAF is ~16ms, so drive via fake timers or unmount after settle).
      await act(async () => void (await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(undefined))))));
      expect(docViewState.get(storageKey, pdfDocView)).toMatchObject({
        page: 6,
        pageTop: 540.5,
        pageLeft: 12,
      });

      // 2. When viewer advances to page 8 while anchor is still on page 6, reload must NOT pair page 8 with page 6's XYZ.
      v2.currentPageNumber = 8;
      await act(async () =>
        root.render(createElement(PdfView, { blob: new Blob(['v3']), version: '1-3', title: '/docs/anchor.pdf', storageKey })),
      );
      await flush();
      const v3 = viewers[2];
      expect(v3.currentPageNumber).toBe(8);
      expect(v3.scrollCalls).toEqual([]);
      await act(async () => v3.eventBus.dispatch('pagerendered', { pageNumber: 8 }));
      await flush();

      // 3. Reopening from saved state seeds g.anchor when saved.page <= numPages so an immediate reload preserves XYZ.
      await act(async () => root.unmount());
      docViewState.set(
        storageKey,
        { kind: 'pdf', page: 4, scaleValue: 'page-width', scrollTopRatio: 0.3, scrollLeftRatio: 0, pageTop: 711.5, pageLeft: 8 },
        { flush: true },
      );
      root = createRoot(host);
      await act(async () =>
        root.render(createElement(PdfView, { blob: new Blob(['v4']), version: '1-4', title: '/docs/anchor.pdf', storageKey })),
      );
      await flush();
      const v4 = viewers[3];
      await act(async () => v4.eventBus.dispatch('pagerendered', { pageNumber: 4 }));
      await flush();
      await act(async () => void (await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(undefined))))));

      // Reload without any user scroll / updateviewarea: v5 still receives page 4's XYZ from seeded g.anchor.
      await act(async () =>
        root.render(createElement(PdfView, { blob: new Blob(['v5']), version: '1-5', title: '/docs/anchor.pdf', storageKey })),
      );
      await flush();
      const v5 = viewers[4];
      expect(v5.scrollCalls[0]).toEqual({
        pageNumber: 4,
        destArray: [null, { name: 'XYZ' }, 8, 711.5, null],
        allowNegativeOffset: true,
      });
    } finally {
      delete (proto as { scrollHeight?: number }).scrollHeight;
      delete (proto as { clientHeight?: number }).clientHeight;
      delete (proto as { scrollWidth?: number }).scrollWidth;
      delete (proto as { clientWidth?: number }).clientWidth;
    }
  });

  it('restores small-ratio tall vertical scroll and horizontal scroll on show, cleans up waitForPageRendered, and honors persist=false', async () => {
    docNumPages = 10;
    const proto = HTMLElement.prototype;
    Object.defineProperty(proto, 'scrollHeight', { value: 100100, configurable: true });
    Object.defineProperty(proto, 'clientHeight', { value: 100, configurable: true });
    Object.defineProperty(proto, 'scrollWidth', { value: 1100, configurable: true });
    Object.defineProperty(proto, 'clientWidth', { value: 100, configurable: true });

    try {
      const blob = new Blob(['tall-pdf']);
      const storageKey = { m: 'm1', pane: 'preview:tall', path: '/docs/tall.pdf' };
      await act(async () =>
        root.render(createElement(PdfView, { blob, version: '1-1', title: '/docs/tall.pdf', shown: true, storageKey })),
      );
      await flush();
      const v = viewers[0];

      // 1a. Tall document: scrollTop = 500 -> ratio = 0.005 (< 0.01), yet displacement is 500px (> 1px): must restore!
      v.container.scrollTop = 500;
      v.container.scrollLeft = 0;
      await act(async () => v.container.dispatchEvent(new Event('scroll')));
      await act(async () =>
        root.render(createElement(PdfView, { blob, version: '1-1', title: '/docs/tall.pdf', shown: false, storageKey })),
      );
      v.container.scrollTop = 0;
      await act(async () =>
        root.render(createElement(PdfView, { blob, version: '1-1', title: '/docs/tall.pdf', shown: true, storageKey })),
      );
      await flush();
      expect(v.container.scrollTop).toBe(500);

      // 1b. Horizontal-only scroll on page 1 (scrollTop = 0, scrollLeft = 200): must restore on show!
      v.container.scrollTop = 0;
      v.container.scrollLeft = 200;
      await act(async () => {
        v.container.dispatchEvent(new Event('wheel'));
        v.container.dispatchEvent(new Event('scroll'));
      });
      await act(async () =>
        root.render(createElement(PdfView, { blob, version: '1-1', title: '/docs/tall.pdf', shown: false, storageKey })),
      );
      v.container.scrollLeft = 0;
      await act(async () =>
        root.render(createElement(PdfView, { blob, version: '1-1', title: '/docs/tall.pdf', shown: true, storageKey })),
      );
      await flush();
      expect(v.container.scrollLeft).toBe(200);

      // 2. persist === false ignores storageKey for both reading and writing.
      await act(async () => root.unmount());
      const diffKey = { m: 'm1', pane: 'diff:p1', path: '/docs/diff.pdf' };
      docViewState.set(diffKey, { kind: 'pdf', page: 7, scaleValue: '1.5', scrollTopRatio: 0.6, scrollLeftRatio: 0 }, { flush: true });
      root = createRoot(host);
      await act(async () =>
        root.render(
          createElement(PdfView, {
            blob: new Blob(['diff-pdf']),
            version: '1-1',
            title: '/docs/diff.pdf',
            storageKey: diffKey,
            persist: false,
          }),
        ),
      );
      await flush();
      const diffViewer = viewers.at(-1)!;
      expect(diffViewer.currentPageNumber).toBe(1);
      expect(diffViewer.currentScaleValue).toBe('auto');
      diffViewer.currentPageNumber = 3;
      await act(async () => diffViewer.eventBus.dispatch('pagechanging', { pageNumber: 3 }));
      await act(async () => root.unmount());
      expect(docViewState.getTier2('m1', '/docs/diff.pdf', pdfDocView)).toMatchObject({ page: 7, scaleValue: '1.5' });

      // 3. waitForPageRendered cleans up both pagerendered listener and SWAP_MS timer on render, timeout, and cancel.
      vi.useFakeTimers();
      const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
      try {
        const waitKey = { m: 'm1', pane: 'preview:w', path: '/docs/wait.pdf' };
        docViewState.set(waitKey, { kind: 'pdf', page: 3, scaleValue: 'auto', scrollTopRatio: 0, scrollLeftRatio: 0 }, { flush: true });

        // 3a. Render path: cleans up listener and timer.
        root = createRoot(host);
        await act(async () => {
          root.render(createElement(PdfView, { blob: new Blob(['w1']), version: '1-1', title: '/docs/wait.pdf', storageKey: waitKey }));
        });
        await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
        const vw1 = viewers.at(-1)!;
        expect(vw1.eventBus.handlers.get('pagerendered')).toHaveLength(1);
        clearSpy.mockClear();
        await act(async () => {
          vw1.eventBus.dispatch('pagerendered', { pageNumber: 3 });
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(vw1.eventBus.handlers.get('pagerendered')).toHaveLength(0);
        expect(clearSpy).toHaveBeenCalled();

        // 3b. Timeout path (SWAP_MS elapses without pagerendered): swaps in and removes listener.
        await act(async () => {
          root.render(createElement(PdfView, { blob: new Blob(['w2']), version: '1-2', title: '/docs/wait.pdf', storageKey: waitKey }));
        });
        await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
        const vw2 = viewers.at(-1)!;
        expect(vw2.eventBus.handlers.get('pagerendered')).toHaveLength(1);
        expect(vw2.container.classList.contains('pdf-next')).toBe(true);
        await act(async () => void (await vi.advanceTimersByTimeAsync(SWAP_MS)));
        expect(vw2.container.classList.contains('pdf-next')).toBe(false);
        expect(vw2.eventBus.handlers.get('pagerendered')).toHaveLength(0);

        // 3c. Cancellation path (unmount while waiting): removes listener and clears timer.
        await act(async () => {
          root.render(createElement(PdfView, { blob: new Blob(['w3']), version: '1-3', title: '/docs/wait.pdf', storageKey: waitKey }));
        });
        await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
        const vw3 = viewers.at(-1)!;
        expect(vw3.eventBus.handlers.get('pagerendered')).toHaveLength(1);
        clearSpy.mockClear();
        await act(async () => root.unmount());
        expect(vw3.eventBus.handlers.get('pagerendered')).toHaveLength(0);
        expect(clearSpy).toHaveBeenCalled();
        root = createRoot(host);
      } finally {
        clearSpy.mockRestore();
        vi.useRealTimers();
      }
    } finally {
      delete (proto as { scrollHeight?: number }).scrollHeight;
      delete (proto as { clientHeight?: number }).clientHeight;
      delete (proto as { scrollWidth?: number }).scrollWidth;
      delete (proto as { clientWidth?: number }).clientWidth;
    }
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

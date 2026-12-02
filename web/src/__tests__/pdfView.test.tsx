// @vitest-environment jsdom
//
// A PDF in a preview pane (components/PdfView.tsx), with pdf.js stood in
// for: it is read from its bytes; a new version is drawn behind the one
// shown at the reader's zoom and scroll position and takes its place once
// a page is drawn, the old one released; a version pdf.js cannot read
// leaves the one shown; the toolbar pages, zooms and finds.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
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

vi.mock('../pdf/pdfjs', () => ({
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
        const doc = { numPages: 3, loadingTask: task, name };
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

import { PdfView } from '../components/PdfView';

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
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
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
    // Drawn behind the one shown, where the reader was.
    expect(second.container.classList.contains('pdf-next')).toBe(true);
    expect(second.currentScaleValue).toBe('page-width');
    expect(second.container.scrollTop).toBe(1234);
    expect(second.container.scrollLeft).toBe(5);
    expect(first.container.isConnected).toBe(true);
    // Its page drawn: it is shown, and the old one released.
    await act(async () => second.eventBus.dispatch('pagerendered', { pageNumber: 4 }));
    await flush();
    expect(second.container.classList.contains('pdf-next')).toBe(false);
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
});

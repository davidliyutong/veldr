import { commandWindow, isDomElement, useWindow } from '@workspace/ui/window';
// A PDF, drawn by pdf.js (pdfjs.ts) from its bytes (the media cache's,
// state/mediaCache.ts) or, for a file too large to keep, from its URL with
// range requests. Its controls go through the pages (the page's number
// typed, Enter going there), choose the zoom (a dropdown of its levels, which
// grow) and find text (the find key, Cmd/Ctrl+F, in the pane); the text can
// be selected and links followed. They go to the header of the pane it is
// in (ui/PaneHeaderSlot.tsx: the editor's), else (a preview, each side of a
// Git diff) on a line of their own above it. The app's panes reach it through PdfViewerService
// (plugins/platform/contracts.ts): the preview's and the editor's MediaView
// and the Git diff's two versions.
//
// When the file changes (a LaTeX or Typst build writes it again), the new
// version is read into a second viewer behind the one shown, at the same
// zoom and scroll position, and takes its place once the page in view is
// drawn (or after SWAP_MS): the reader stays where they were and sees no
// blank pane, as LaTeX Workshop's viewer keeps its place across rebuilds.
// A version pdf.js cannot read leaves the one shown in place.
//
// Views joined by a ScrollLink (lib/scrollLink.ts) scroll together.

import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Copy, RotateCcw, Search, ZoomIn, ZoomOut } from 'lucide-react';
import { PaneFindBar } from '@host/findBar';
import { openMenu, type MenuEntry } from '@workspace/ui/contextMenu';
import { useFindTarget } from '@host/findTarget';
import { t } from '@host/i18n';
import { isCommandKey, keyHint } from '@host/keymap';
import { docViewState } from '@host/docViewState';
import { selectionWithin, singleLineSeedWithin } from '@host/selectionActions';
import { SELECT_SCOPE } from '@workspace/session-views/selectionScope';
import { copyWithFeedback } from '@workspace/ui/toast';
import { Dropdown, NumberField, PaneHeaderActions, type ActionBarItem, type DropdownItem } from '@workspace/ui';
import { usePaneZoom } from '@host/zoom';
import type { PdfViewerProps } from '@host/services';
import { documentOptions, loadPdfJs, pdfL10n, type PdfJs } from './pdfjs';
import { PDF_VIEW_CLASS } from '@host/libraries';
import { isValidPdfScaleValue, pdfDocView, type PdfDocViewState } from './viewState';
import './pdf.css';

/** How long a new version waits for its page in view to be drawn before it
 * is shown anyway. */
export const SWAP_MS = 1000;

/** Where n is within max, from 0 to 1. */
const fraction = (n: number, max: number) => (max > 0 ? Math.min(1, n / max) : 0);

type Viewer = InstanceType<PdfJs['viewer']['PDFViewer']>;
type Bus = InstanceType<PdfJs['viewer']['EventBus']>;
type Doc = Awaited<ReturnType<PdfJs['lib']['getDocument']>['promise']>;

type Source = Pick<PdfViewerProps, 'blob' | 'url' | 'version'>;
const sameSource = (g: Gen | undefined, source: Source) =>
  !!g && g.source.blob === source.blob && g.source.url === source.url && g.source.version === source.version;

/** One load owns its worker, scrolling box, events and delayed work. */
interface Gen {
  source: Source;
  pdf: PdfJs;
  box: HTMLDivElement;
  viewer: Viewer;
  bus: Bus;
  link: InstanceType<PdfJs['viewer']['PDFLinkService']>;
  doc: Doc;
  signal: AbortSignal;
  /** A late pagesloaded can refine the saved location until the reader moves. */
  reanchor?: PdfDocViewState;
  anchor?: { page: number; top?: number; left?: number };
  /** While settling, synthetic scroll/page changes cannot replace saved progress. */
  cancelSettle?: () => void;
  destroy(): void;
}

function takeControl(g: Gen) {
  g.reanchor = undefined;
  g.cancelSettle?.();
  g.cancelSettle = undefined;
}

/** A rebuild can preserve exact scroll offsets, unlike a stored position. */
type Place = PdfDocViewState & { pixels?: { top: number; left: number } };
const clampPage = (page: number, pages: number) => Math.min(Math.max(1, page), Math.max(1, pages));

const FIT_PRESET_SCALES = new Set(['auto', 'page-width', 'page-fit', 'page-height']);

/** The zoom's levels: pdf.js's fits, then sizes (a list that grows, so a
 * dropdown, never a segmented control). */
export const ZOOM_PRESETS = ['auto', 'page-fit', 'page-width'] as const;
export const ZOOM_LEVELS = ['0.5', '0.75', '1', '1.25', '1.5', '2', '3', '4'] as const;

/** How long the viewer's controls stay as the header narrows, against the
 * pane's own (split 20, maximize 30, move 40): the page and its steps, then
 * the zoom, longer than they; zooming by steps and find fold first (the
 * pinch, the zoom's list and the find key do them too). */
export const PDF_PRIORITY = { page: 47, step: 46, zoom: 43, find: 12, zoomStep: 10 } as const;

/** A zoom level's name: a fit's, or its percentage. */
export function zoomLabel(value: string, scale: number): string {
  if (value === 'auto') return t('pdf.zoom.auto');
  if (value === 'page-fit' || value === 'page-height') return t('pdf.zoom.pageFit');
  if (value === 'page-width') return t('pdf.fitWidth');
  const n = Number(value);
  return `${Math.round((Number.isFinite(n) && n > 0 ? n : scale) * 100)}%`;
}
const HEIGHT_FIT_PRESET_SCALES = new Set(['auto', 'page-fit', 'page-height']);

function isScrollBoxLaidOut(box: HTMLElement): boolean {
  return box.clientHeight > 0 && box.scrollHeight > 0;
}

function readPdfScaleValue(viewer: Viewer, override?: string): string {
  if (override && isValidPdfScaleValue(override)) return override;
  const raw = viewer.currentScaleValue;
  if (raw && isValidPdfScaleValue(raw)) return raw;
  const num = viewer.currentScale;
  if (Number.isFinite(num) && num > 0) {
    const formatted = String(Math.round(num * 1000) / 1000);
    if (isValidPdfScaleValue(formatted)) return formatted;
  }
  return 'auto';
}

function capturePdfState(g: Gen, previous?: PdfDocViewState, overrides?: { page?: number; scaleValue?: string }): PdfDocViewState {
  const rawPage = overrides?.page ?? g.viewer.currentPageNumber;
  const page = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;
  const scaleValue = readPdfScaleValue(g.viewer, overrides?.scaleValue);
  const laidOut = isScrollBoxLaidOut(g.box);
  // A collapsed box reports 0x0. Keep the last laid-out ratios.
  const scrollTopRatio = laidOut
    ? fraction(Math.max(0, g.box.scrollTop), g.box.scrollHeight - g.box.clientHeight)
    : (previous?.scrollTopRatio ?? 0);
  const scrollLeftRatio = laidOut
    ? fraction(Math.max(0, g.box.scrollLeft), g.box.scrollWidth - g.box.clientWidth)
    : (previous?.scrollLeftRatio ?? 0);
  const anchorMatches = g.anchor && g.anchor.page === page ? g.anchor : undefined;
  const pageTop = anchorMatches?.top ?? (!laidOut && previous?.page === page ? previous.pageTop : undefined);
  const pageLeft = anchorMatches?.left ?? (!laidOut && previous?.page === page ? previous.pageLeft : undefined);
  return {
    kind: 'pdf',
    page,
    scaleValue,
    scrollTopRatio,
    scrollLeftRatio,
    ...(pageTop !== undefined ? { pageTop } : {}),
    ...(pageLeft !== undefined ? { pageLeft } : {}),
  };
}

function reloadPlace(g: Gen, previous?: PdfDocViewState): Place {
  const { box, viewer } = g;
  const laidOut = isScrollBoxLaidOut(box);
  const state = capturePdfState(g, previous, {
    page: !laidOut && previous ? previous.page : viewer.currentPageNumber || previous?.page,
    scaleValue:
      !laidOut && (!isValidPdfScaleValue(viewer.currentScaleValue) || viewer.currentScale <= 0) ? previous?.scaleValue : undefined,
  });
  const samePage = state.page === previous?.page;
  if (samePage) {
    state.pageTop ??= previous.pageTop;
    state.pageLeft ??= previous.pageLeft;
  }
  const { scrollTop: top, scrollLeft: left } = box;
  return state.pageTop !== undefined || (!laidOut && !top && !left && samePage) ? state : { ...state, pixels: { top, left } };
}

function applyLocation(g: Gen, place: Place): void {
  const { viewer, doc, box } = g;
  const pageNumber = clampPage(place.page, doc.numPages);
  if (place.page <= doc.numPages && place.pageTop !== undefined) {
    try {
      viewer.scrollPageIntoView({
        pageNumber,
        destArray: [null, { name: 'XYZ' }, place.pageLeft ?? null, place.pageTop, null],
        allowNegativeOffset: true,
      });
      if (viewer.currentPageNumber !== pageNumber) viewer.currentPageNumber = pageNumber;
      return;
    } catch {
      // Fall back to page and scroll position.
    }
  }
  if (pageNumber > 1) viewer.currentPageNumber = pageNumber;
  if (place.pixels) {
    const { top, left } = place.pixels;
    if (top > 0 || pageNumber === 1) box.scrollTop = top;
    if (left > 0 || pageNumber === 1) box.scrollLeft = left;
    return;
  }
  const maxTop = Math.max(0, box.scrollHeight - box.clientHeight);
  const maxLeft = Math.max(0, box.scrollWidth - box.clientWidth);
  if (place.page <= doc.numPages && maxTop > 0 && place.scrollTopRatio > 0) box.scrollTop = Math.round(place.scrollTopRatio * maxTop);
  if (maxLeft > 0 && place.scrollLeftRatio > 0) box.scrollLeft = Math.round(place.scrollLeftRatio * maxLeft);
}

/** Restore in pagesinit, before the viewer starts drawing. A replacement
 * stays behind the current page until its own page is drawn or SWAP_MS. */
function initialize(g: Gen, place: Place | undefined, linked: () => { top: number; left: number } | undefined) {
  const { bus, viewer, box, doc, signal } = g;
  return new Promise<void>((resolve, reject) => {
    const page = clampPage(place?.page ?? 1, doc.numPages);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      clearTimeout(timer);
      bus.off('pagerendered', rendered);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const rendered = (e?: { pageNumber?: number }) => {
      if (e?.pageNumber === undefined || e.pageNumber === page) finish();
    };
    signal.addEventListener('abort', finish, { once: true });
    bus.on(
      'pagesinit',
      () => {
        if (signal.aborted) return;
        try {
          if (place) {
            if (place.page <= doc.numPages) g.anchor = { page, top: place.pageTop, left: place.pageLeft };
            bus.on('pagerendered', rendered);
            timer = setTimeout(finish, SWAP_MS);
            viewer.currentScaleValue = place.scaleValue;
            applyLocation(g, place);
          } else {
            viewer.currentScaleValue = 'auto';
            const position = linked();
            if (position) {
              box.scrollTop = Math.round(position.top * (box.scrollHeight - box.clientHeight));
              box.scrollLeft = Math.round(position.left * (box.scrollWidth - box.clientWidth));
            }
            finish();
          }
        } catch (error) {
          reject(error);
        }
      },
      { once: true, signal },
    );
    viewer.setDocument(doc);
    g.link.setDocument(doc, null);
    // If getPage(1) fails, pdf.js rejects pagesPromise without pagesinit.
    viewer.pagesPromise.catch(reject);
  });
}

function makeGen(pdf: PdfJs, parent: HTMLElement, hidden: boolean, source: Source, doc: Doc, owner: AbortController): Gen {
  const { signal } = owner;
  const box = commandWindow()?.document.createElement('div');
  box.className = hidden ? 'pdf-scroll pdf-next' : 'pdf-scroll';
  // A version drawn behind the one shown is inert: nothing selects, finds
  // or focuses in it (selectionScope.ts HIDDEN_SUBTREE).
  if (hidden) box.toggleAttribute('inert', true);
  else box.setAttribute(SELECT_SCOPE, '');
  box.tabIndex = -1;
  const inner = commandWindow()?.document.createElement('div');
  inner.className = 'pdfViewer';
  box.appendChild(inner);
  parent.appendChild(box);
  signal.addEventListener('abort', () => box.remove(), { once: true });
  const bus = new pdf.viewer.EventBus();
  const link = new pdf.viewer.PDFLinkService({
    eventBus: bus,
    externalLinkTarget: pdf.viewer.LinkTarget.BLANK,
    externalLinkRel: 'noopener noreferrer nofollow',
  });
  const find = new pdf.viewer.PDFFindController({ eventBus: bus, linkService: link });
  // pdf.js uses abortSignal for its ResizeObserver and scroll listener.
  const options = {
    abortSignal: signal,
    container: box,
    viewer: inner,
    eventBus: bus,
    linkService: link,
    findController: find,
    textLayerMode: 1,
    annotationMode: pdf.lib.AnnotationMode.ENABLE,
    l10n: pdfL10n as never,
  };
  const viewer = new pdf.viewer.PDFViewer(options);
  const g: Gen = { box, viewer, bus, link, source, pdf, doc, signal, destroy: () => owner.abort() };
  signal.addEventListener(
    'abort',
    () => {
      takeControl(g);
      viewer.setDocument(null);
      link.setDocument(null);
    },
    { once: true },
  );
  link.setViewer(viewer);
  return g;
}

export function PdfView(props: PdfViewerProps) {
  const key = props.persist === false ? undefined : props.storageKey;
  // Only a rebuild of this document can keep the old reader on screen.
  // A switch also retires its pending callbacks and saved-position owner.
  const identity = key ? [key.m, key.path, key.pane] : [props.title];
  return <PdfReader key={JSON.stringify(identity)} {...props} storageKey={key} />;
}

function PdfReader({ blob, url, version, target, onPoint, title, shown = true, scroll, storageKey, menu }: PdfViewerProps) {
  const window = useWindow();
  const document = window?.document;

  const rootRef = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const targetKey = `pdf:${useId()}`;
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const lastState = useRef<PdfDocViewState | undefined>(undefined);
  const refit = useRef<() => void>(() => {});
  const gen = useRef<Gen | undefined>(undefined);
  const [display, setDisplay] = useState<'loading' | 'failed' | Gen>('loading');
  const visible = typeof display === 'object' ? display : undefined;
  const pages = visible?.doc.numPages ?? 0;
  const [page, setPage] = useState(1);
  const [scale, setScale] = useState(1);
  // The zoom as chosen: a fit's name or a factor ('1.25').
  const [scaleValue, setScaleValue] = useState('auto');
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [focusSeq, setFocusSeq] = useState(0);
  const [matches, setMatches] = useState<{ current: number; total: number }>({ current: 0, total: 0 });
  const linked = useEffectEvent(() => scroll?.last);
  const resumeFind = useEffectEvent((g: Gen) => {
    if (finding && query) g.bus.dispatch('find', findParams(query, ''));
  });

  const saveProgress = (g: Gen, flush = false, overrides?: Parameters<typeof capturePdfState>[2]) => {
    if (!storageKey || gen.current !== g) return;
    // Neither hidden 0x0 boxes nor synthetic events while restoring carry
    // a new reading position. Flush the last valid one on hide/close.
    if (!shownRef.current || g.cancelSettle) {
      if (flush && lastState.current) docViewState.set(storageKey, lastState.current, { flush: true });
      return;
    }
    lastState.current = capturePdfState(g, lastState.current, overrides);
    docViewState.set(storageKey, lastState.current, flush ? { flush: true } : undefined);
  };

  // Hold off persistence for two animation frames. A user gesture cancels
  // both the follow-up and the write it would otherwise trigger.
  const settle = (g: Gen, after?: () => void, retry?: () => void) => {
    g.cancelSettle?.();
    const current = () => gen.current === g && g.cancelSettle === cancel;
    const done = () => {
      if (!current()) return;
      g.cancelSettle = undefined;
      after?.();
      refit.current();
    };
    const frames = typeof requestAnimationFrame === 'function';
    const retryAfterLayout = () => {
      if (!current()) return;
      id = requestAnimationFrame(done);
      retry?.();
    };
    let id = frames ? requestAnimationFrame(retryAfterLayout) : window.setTimeout(done, 0);
    const cancel = () => (frames ? cancelAnimationFrame(id) : window.clearTimeout(id));
    g.cancelSettle = cancel;
  };

  // One mounted reader owns one storage key, including while a new
  // revision is drawing. Flush before releasing its viewer.
  useEffect(() => {
    const parent = host.current!;
    const events = new AbortController();
    const { signal } = events;
    const markUserInput = () => {
      if (gen.current) takeControl(gen.current);
    };
    const flush = () => {
      if (gen.current) saveProgress(gen.current, true);
    };
    parent.addEventListener(
      'scroll',
      (e) => {
        const g = gen.current;
        if (g && e.target === g.box) saveProgress(g);
      },
      { capture: true, signal },
    );
    for (const type of ['wheel', 'pointerdown', 'keydown'])
      parent.addEventListener(type, markUserInput, { capture: true, passive: true, signal });
    window.addEventListener('pagehide', flush, { signal });
    return () => {
      events.abort();
      flush();
      gen.current?.destroy();
      gen.current = undefined;
    };
  }, []);

  // Chromium may reset a hidden pane's scroll or scale. Check before
  // paint and again after layout, unless the reader took control.
  useLayoutEffect(() => {
    const g = gen.current;
    if (!g) return;
    if (!shown) {
      saveProgress(g, true);
      return;
    }
    const saved = lastState.current ?? (storageKey ? docViewState.get(storageKey, pdfDocView) : undefined);
    const lostScale = () => !Number.isFinite(g.viewer.currentScale) || g.viewer.currentScale <= 0;
    if (!saved && !lostScale()) return;
    const restore = () => {
      if (gen.current !== g || !shownRef.current) return;
      const { box, viewer } = g;
      const lostPage = saved && saved.page > 1 && viewer.currentPageNumber !== clampPage(saved.page, g.doc.numPages);
      const lostScroll =
        saved &&
        ((Math.round(saved.scrollTopRatio * (box.scrollHeight - box.clientHeight)) > 1 && box.scrollTop === 0) ||
          (Math.round(saved.scrollLeftRatio * (box.scrollWidth - box.clientWidth)) > 1 && box.scrollLeft === 0));
      if (!lostPage && !lostScroll && !lostScale()) return;
      viewer.currentScaleValue = saved?.scaleValue ?? readPdfScaleValue(viewer);
      if (saved) applyLocation(g, saved);
      setPage(viewer.currentPageNumber);
      setScale(viewer.currentScale);
      setScaleValue(readPdfScaleValue(viewer));
    };
    settle(g, undefined, restore);
    restore();
  }, [shown]);

  // Re-fit preset zoom modes ('auto', 'page-width', 'page-fit', 'page-height')
  // on pane resize while preserving the current reading anchor.
  useEffect(() => {
    const parent = host.current;
    if (!parent || typeof ResizeObserver !== 'function') return;
    let prevWidth = parent.clientWidth;
    let prevHeight = parent.clientHeight;
    const refitOnResize = () => {
      if (!shownRef.current) return;
      const width = parent.clientWidth;
      const height = parent.clientHeight;
      const widthChanged = width > 0 && width !== prevWidth;
      const heightChanged = height > 0 && height !== prevHeight;
      if (!widthChanged && !heightChanged) return;
      const g = gen.current;
      // Keep the old dimensions until the next settled refit.
      if (!g || g.cancelSettle) return;
      if (width > 0) prevWidth = width;
      if (height > 0) prevHeight = height;
      const scaleVal = readPdfScaleValue(g.viewer);
      const needsRefit = (widthChanged && FIT_PRESET_SCALES.has(scaleVal)) || (heightChanged && HEIGHT_FIT_PRESET_SCALES.has(scaleVal));
      if (!needsRefit) return;
      const anchorState = lastState.current ?? capturePdfState(g);
      settle(g);
      g.viewer.currentScaleValue = scaleVal;
      applyLocation(g, anchorState);
    };
    refit.current = refitOnResize;
    const ro = new ResizeObserver(refitOnResize);
    ro.observe(parent);
    return () => {
      ro.disconnect();
      refit.current = () => {};
    };
  }, []);

  const source = { blob, url, version };
  useLayoutEffect(() => {
    const parent = host.current;
    if (!parent || !shown || (!blob && !url) || sameSource(gen.current, source)) return;
    if (!gen.current) setDisplay('loading');
    const owner = new AbortController();
    const { signal } = owner;
    const load = async () => {
      const pdf = await loadPdfJs();
      if (signal.aborted) return;
      const data = blob ? new Uint8Array(await blob.arrayBuffer()) : undefined;
      if (signal.aborted) return;
      const task = pdf.lib.getDocument({ ...documentOptions, ...(data ? { data } : { url }) });
      // Destroy even while task.promise is pending (including a range read).
      signal.addEventListener('abort', () => void task.destroy().catch(() => {}), { once: true });
      const doc = await task.promise;
      if (signal.aborted) return;
      const prev = gen.current;
      const saved = !prev && !linked() && storageKey ? docViewState.get(storageKey, pdfDocView) : undefined;
      const place = prev ? reloadPlace(prev, lastState.current) : saved;
      const g = makeGen(pdf, parent, !!place, source, doc, owner);
      await initialize(g, place, linked);
      if (signal.aborted) return;
      if (place) {
        applyLocation(g, place);
        if (saved) {
          g.reanchor = saved;
          lastState.current = saved.page <= doc.numPages ? saved : capturePdfState(g);
        }
      }

      const on = <T,>(event: string, receive: (e: T) => void) =>
        g.bus.on(
          event,
          (e: T) => {
            if (!signal.aborted && gen.current === g) receive(e);
          },
          { signal },
        );
      on('pagechanging', (e: { pageNumber: number }) => {
        setPage(e.pageNumber);
        saveProgress(g, false, { page: e.pageNumber });
      });
      on('scalechanging', (e: { scale: number; presetValue?: string }) => {
        setScale(e.scale);
        setScaleValue(isValidPdfScaleValue(e.presetValue) ? e.presetValue : String(e.scale));
        saveProgress(g, false, { scaleValue: e.presetValue });
      });
      on('updateviewarea', (e: { location?: { pageNumber?: number; top?: number; left?: number } }) => {
        if (!shownRef.current || g.cancelSettle) return;
        const { pageNumber: page, top, left } = e.location ?? {};
        if (!page || !Number.isInteger(page) || page < 1) return;
        g.anchor = { page, top: Number.isFinite(top) ? top : undefined, left: Number.isFinite(left) ? left : undefined };
        saveProgress(g, false, { page });
      });
      on('pagesloaded', () => {
        if (!g.reanchor || !shownRef.current) return;
        // Async getPage(2..N) may have resized heterogeneous pages.
        settle(g);
        applyLocation(g, g.reanchor);
        g.reanchor = undefined;
        setPage(g.viewer.currentPageNumber);
      });
      const found = (e: { matchesCount?: { current: number; total: number } }) => {
        if (e.matchesCount) setMatches(e.matchesCount);
      };
      on('updatefindmatchescount', found);
      on('updatefindcontrolstate', found);

      g.box.classList.remove('pdf-next');
      g.box.toggleAttribute('inert', false);
      g.box.setAttribute(SELECT_SCOPE, '');
      gen.current = g;
      prev?.destroy();
      setDisplay(g);
      setPage(g.viewer.currentPageNumber);
      setScale(g.viewer.currentScale);
      setScaleValue(readPdfScaleValue(g.viewer));
      if (place) settle(g, prev ? () => saveProgress(g) : undefined);
      else refit.current();
      resumeFind(g);
    };
    void load().catch(() => {
      if (signal.aborted || gen.current?.signal === signal) return;
      owner.abort();
      if (!gen.current) setDisplay('failed');
    });
    // The reader takes ownership on commit. Replacing or hiding the source
    // cancels only a candidate which has not yet become visible.
    return () => {
      if (gen.current?.signal !== signal) owner.abort();
    };
  }, [blob, url, version, shown]);

  const committed = () => shown && version && visible && visible === gen.current && sameSource(visible, source);
  useLayoutEffect(() => {
    if (!visible || !onPoint || !version || !committed()) return;
    const click = (event: MouseEvent) => {
      if (!isDomElement(event.target) || event.target.closest('a,button,input') || !committed()) return;
      const div = event.target.closest<HTMLElement>('.page[data-page-number]');
      const page = Number(div?.dataset.pageNumber);
      if (!div || !Number.isInteger(page) || page < 1 || page > pages) return;
      const view = visible.viewer.getPageView(page - 1);
      if (view?.div !== div || !view.pdfPage || !div.clientWidth || !div.clientHeight) return;
      const rect = div.getBoundingClientRect();
      const vp = view.viewport;
      // The bounding box includes borders and CSS transforms. Map the click
      // back to the page's content box before undoing PDF zoom and rotation.
      const localX = (event.clientX - rect.left) * (rect.width && div.offsetWidth ? div.offsetWidth / rect.width : 1) - div.clientLeft;
      const localY = (event.clientY - rect.top) * (rect.height && div.offsetHeight ? div.offsetHeight / rect.height : 1) - div.clientTop;
      if (localX < 0 || localY < 0 || localX > div.clientWidth || localY > div.clientHeight) return;
      const [x, y] = vp.convertToPdfPoint((localX * vp.width) / div.clientWidth, (localY * vp.height) / div.clientHeight);
      if (Number.isFinite(x) && Number.isFinite(y)) onPoint({ version, page, x, y });
    };
    visible.box.addEventListener('click', click);
    return () => visible.box.removeEventListener('click', click);
  }, [visible, onPoint, version, blob, url, shown, pages]);

  useLayoutEffect(() => {
    if (!visible || !target || !committed() || version !== target.version) return;
    const { page, x, y, width = 0, height = 0, highlightMs } = target;
    if (
      !Number.isInteger(page) ||
      page < 1 ||
      page > pages ||
      ![x, y, x + width, y + height].every(Number.isFinite) ||
      width < 0 ||
      height < 0
    )
      return;
    takeControl(visible);
    const mark = document.createElement('div');
    mark.className = 'pdf-location';
    let positioned = false;
    let ended = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const clear = () => {
      if (ended) return;
      ended = true;
      clearTimeout(timeout);
      visible.bus.off('pagerendered', draw);
      mark.remove();
    };
    const draw = (event?: { pageNumber?: number }) => {
      if (ended || !committed() || (event?.pageNumber !== undefined && event.pageNumber !== page)) return;
      const view = visible.viewer.getPageView(page - 1);
      if (!view?.pdfPage) return;
      const vp = view.viewport;
      const [a, b] = vp.convertToViewportPoint(x, y);
      const [c, d] = vp.convertToViewportPoint(x + width, y + height);
      if (!vp.width || !vp.height || ![a, b, c, d].every(Number.isFinite)) return;
      if (!positioned) {
        positioned = true;
        // A rotated page need not have its visual top left at (x, y + height).
        const [left, top] = vp.convertToPdfPoint(Math.min(a, c), Math.min(b, d));
        visible.viewer.scrollPageIntoView({ pageNumber: page, destArray: [null, { name: 'XYZ' }, left, top, null] });
      }
      if (ended || view.renderingState !== visible.pdf.viewer.RenderingStates.FINISHED) return;
      if (timeout === undefined && highlightMs !== undefined && Number.isFinite(highlightMs) && highlightMs > 0)
        timeout = setTimeout(clear, highlightMs);
      Object.assign(mark.style, {
        left: (100 * Math.min(a, c)) / vp.width + '%',
        top: (100 * Math.min(b, d)) / vp.height + '%',
        width: (100 * Math.abs(c - a)) / vp.width + '%',
        height: (100 * Math.abs(d - b)) / vp.height + '%',
      });
      view.div.append(mark);
    };
    visible.bus.on('pagerendered', draw);
    draw();
    // A virtualized page initially has only placeholder dimensions. Bring
    // the page into view first, then use the real viewport once it renders.
    if (!positioned) visible.viewer.scrollPageIntoView({ pageNumber: page });
    return clear;
  }, [
    visible,
    version,
    blob,
    url,
    shown,
    pages,
    target?.page,
    target?.version,
    target?.x,
    target?.y,
    target?.width,
    target?.height,
    target?.request,
    target?.highlightMs,
  ]);

  // Scrolling with the linked views: the box shown tells where the reader
  // went; a place another view told is taken, and the scroll it causes is
  // not told back.
  useEffect(() => {
    const parent = host.current;
    if (!scroll || !parent) return;
    let applied: { top: number; left: number } | undefined;
    const member = scroll.join((top, left) => {
      const box = gen.current?.box;
      if (!box) return;
      const y = Math.round(top * (box.scrollHeight - box.clientHeight));
      const x = Math.round(left * (box.scrollWidth - box.clientWidth));
      if (Math.abs(box.scrollTop - y) <= 1 && Math.abs(box.scrollLeft - x) <= 1) return;
      applied = { top: y, left: x };
      box.scrollTop = y;
      box.scrollLeft = x;
    });
    const onScroll = (e: Event) => {
      const box = gen.current?.box;
      if (!box || e.target !== box) return;
      const own = !applied || Math.abs(box.scrollTop - applied.top) > 1 || Math.abs(box.scrollLeft - applied.left) > 1;
      applied = undefined;
      if (own)
        member.moved(
          fraction(box.scrollTop, box.scrollHeight - box.clientHeight),
          fraction(box.scrollLeft, box.scrollWidth - box.clientWidth),
        );
    };
    // Scrolling does not bubble: caught on its way down to the box.
    parent.addEventListener('scroll', onScroll, true);
    return () => {
      parent.removeEventListener('scroll', onScroll, true);
      member.leave();
    };
  }, [scroll]);

  const go = (n: number) => {
    const g = gen.current;
    const viewer = g?.viewer;
    if (!g || !viewer || !pages) return;
    takeControl(g);
    viewer.currentPageNumber = Math.min(Math.max(1, n), pages);
    saveProgress(g);
  };
  /** Zooms in or out a step, back to the fit (reset), or to a level. */
  const zoom = (how: 'in' | 'out' | 'reset' | { value: string }) => {
    const g = gen.current;
    const viewer = g?.viewer;
    if (!g || !viewer) return;
    takeControl(g);
    if (how === 'in') viewer.increaseScale();
    else if (how === 'out') viewer.decreaseScale();
    else if (how === 'reset') viewer.currentScaleValue = 'auto';
    else if (isValidPdfScaleValue(how.value)) viewer.currentScaleValue = how.value;
    saveProgress(g);
  };
  // A pinch zooms the document through the viewer's steps, as its buttons
  // do; Reset Zoom fits it again (zoom.ts).
  usePaneZoom(rootRef, {
    step: (dir) => zoom(dir > 0 ? 'in' : 'out'),
    zoomed: () => {
      const value = gen.current?.viewer?.currentScaleValue;
      return !!value && value !== 'auto';
    },
    reset: () => zoom('reset'),
  });
  const findParams = (q: string, type: '' | 'again', previous = false, cs = caseSensitive, ww = wholeWord) => ({
    source: null,
    type,
    query: q,
    caseSensitive: cs,
    entireWord: ww,
    highlightAll: true,
    findPrevious: previous,
    matchDiacritics: false,
  });
  const search = (q: string, type: '' | 'again', previous = false, cs = caseSensitive, ww = wholeWord) =>
    gen.current?.bus.dispatch('find', findParams(q, type, previous, cs, ww));
  const openFind = (seed?: string) => {
    setFinding(true);
    setFocusSeq((n) => n + 1);
    const nextQuery = seed !== undefined && seed !== '' ? seed : query;
    if (seed !== undefined && seed !== '') setQuery(seed);
    if (nextQuery) search(nextQuery, '');
  };
  const stepFind = (previous: boolean) => {
    if (!finding || !query) {
      openFind();
      return;
    }
    search(query, 'again', previous);
  };
  const closeFind = () => {
    setFinding(false);
    setQuery('');
    setMatches({ current: 0, total: 0 });
    gen.current?.bus.dispatch('findbarclose', { source: null });
    gen.current?.box.focus({ preventScroll: true });
  };

  useFindTarget(
    targetKey,
    rootRef,
    {
      open: openFind,
      next: () => stepFind(false),
      previous: () => stepFind(true),
      close: closeFind,
      priority: 2,
    },
    display !== 'failed',
  );

  const onBodyContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('.find-bar')) return;
    const rawSel = selectionWithin(e.currentTarget)?.text ?? '';
    const seed = singleLineSeedWithin(e.currentTarget);
    const entries: MenuEntry[] = [];
    if (rawSel) entries.push({ label: t('surface.copy'), icon: <Copy />, run: () => void copyWithFeedback(rawSel) });
    entries.push({ label: t('pdf.find'), hint: keyHint('find.open'), icon: <Search />, run: () => openFind(seed) });
    entries.push('sep');
    entries.push({ label: t('pdf.resetZoom'), icon: <RotateCcw />, run: () => zoom('reset') });
    if (menu) entries.push('sep', ...menu());
    openMenu(e, entries);
  };

  // The viewer's controls: in the pane's header, or on a line of its own.
  const zoomItems: DropdownItem[] = [...ZOOM_PRESETS, ...ZOOM_LEVELS].map((v) => ({ value: v, label: zoomLabel(v, scale) }));
  const toolbar: ActionBarItem[] = [
    {
      id: 'pdf.previous',
      label: t('pdf.previousPage'),
      icon: ChevronLeft,
      priority: PDF_PRIORITY.step,
      disabledReason: page <= 1 ? { text: t('pdf.firstPage') } : undefined,
      onPress: () => go(page - 1),
    },
    {
      id: 'pdf.page',
      kind: 'custom',
      label: t('pdf.page'),
      priority: PDF_PRIORITY.page,
      render: () => (
        <span className="pdf-pages">
          <NumberField
            aria-label={t('pdf.page')}
            className="pdf-page"
            value={page}
            minValue={1}
            maxValue={Math.max(1, pages)}
            steppers={false}
            disabledReason={pages ? undefined : { text: t('preview.loading') }}
            onChange={(n) => {
              if (Number.isFinite(n)) go(n);
            }}
          />
          <span className="muted small">/ {pages || '–'}</span>
        </span>
      ),
    },
    {
      id: 'pdf.next',
      label: t('pdf.nextPage'),
      icon: ChevronRight,
      priority: PDF_PRIORITY.step,
      disabledReason: page >= pages ? { text: t('pdf.lastPage') } : undefined,
      onPress: () => go(page + 1),
    },
    { id: 'pdf.zoomOut', label: t('pdf.zoomOut'), icon: ZoomOut, priority: PDF_PRIORITY.zoomStep, onPress: () => zoom('out') },
    {
      id: 'pdf.zoom',
      kind: 'custom',
      label: t('pdf.zoom'),
      priority: PDF_PRIORITY.zoom,
      render: () => (
        <Dropdown
          aria-label={t('pdf.zoom')}
          className="pdf-zoom"
          items={zoomItems}
          value={scaleValue}
          display={{ label: zoomLabel(scaleValue, scale) }}
          onChange={(v) => zoom({ value: v })}
        />
      ),
    },
    { id: 'pdf.zoomIn', label: t('pdf.zoomIn'), icon: ZoomIn, priority: PDF_PRIORITY.zoomStep, onPress: () => zoom('in') },
    { id: 'pdf.find', label: t('pdf.find'), icon: Search, command: 'find.open', priority: PDF_PRIORITY.find, onPress: () => openFind() },
  ];

  return (
    <div
      className={PDF_VIEW_CLASS}
      ref={rootRef}
      // Its menus are its own: the pane's around it (a preview's) opens on
      // none of it, its toolbar included.
      onContextMenu={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (isCommandKey(e.nativeEvent, 'find.open') || ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'f')) {
          e.preventDefault();
          e.stopPropagation();
          openFind();
        } else if (isCommandKey(e.nativeEvent, 'find.next')) {
          e.preventDefault();
          e.stopPropagation();
          stepFind(false);
        } else if (isCommandKey(e.nativeEvent, 'find.previous')) {
          e.preventDefault();
          e.stopPropagation();
          stepFind(true);
        }
      }}
    >
      <PaneHeaderActions config={{ actions: toolbar }} label={t('pdf.toolbar')} className="pdf-toolbar" />
      <div className="pdf-body" ref={host} aria-label={title} onContextMenu={onBodyContextMenu}>
        {finding && (
          <PaneFindBar
            query={query}
            onQueryChange={(next) => {
              setQuery(next);
              search(next, '');
            }}
            total={matches.total}
            selected={matches.current > 0 ? matches.current - 1 : undefined}
            focusSeq={focusSeq}
            caseSensitive={caseSensitive}
            onToggleCaseSensitive={() => {
              const next = !caseSensitive;
              setCaseSensitive(next);
              if (query) search(query, '', false, next, wholeWord);
            }}
            wholeWord={wholeWord}
            onToggleWholeWord={() => {
              const next = !wholeWord;
              setWholeWord(next);
              if (query) search(query, '', false, caseSensitive, next);
            }}
            label={t('pdf.find')}
            previousLabel={t('pdf.findPrevious')}
            nextLabel={t('pdf.findNext')}
            onPrevious={() => stepFind(true)}
            onNext={() => stepFind(false)}
            onClose={closeFind}
          />
        )}
        {display === 'loading' && <div className="pad muted pdf-note">{t('preview.loading')}</div>}
        {display === 'failed' && <div className="pad error pdf-note">{t('pdf.failed')}</div>}
      </div>
    </div>
  );
}

// A PDF, drawn by pdf.js (pdfjs.ts) from its bytes (the media cache's,
// lib/mediaCache.ts) or, for a file too large to keep, from its URL with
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

import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Copy, RotateCcw, Search, ZoomIn, ZoomOut } from 'lucide-react';
import { PaneFindBar } from '../../components/FindBar';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { useFindTarget } from '../../findTarget';
import { t } from '../../i18n';
import { isCommandKey, keyHint } from '../../commands/keymap';
import { docViewState, type DocKey } from '../../lib/docViewState';
import { selectionWithin, singleLineSeedWithin } from '../../selectionActions';
import { SELECT_SCOPE } from '../../selectionScope';
import { copyWithFeedback } from '../../ui/toast';
import { Dropdown, NumberField, PaneHeaderActions, type ActionBarItem, type DropdownItem } from '../../ui';
import { usePaneZoom } from '../../zoom';
import type { PdfViewerProps } from '../platform';
import { documentOptions, loadPdfJs, pdfL10n, type PdfJs } from './pdfjs';
import { PDF_VIEW_CLASS } from './scope';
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

/** One document in its own scrolling box. */
interface Gen {
  box: HTMLDivElement;
  viewer: Viewer;
  bus: Bus;
  link: InstanceType<PdfJs['viewer']['PDFLinkService']>;
  docIdentity: string;
  doc?: Doc;
  /** True while programmatic restore/resize is adjusting scroll & scale so
   * synthetic pdf.js scroll/pagechanging events cannot overwrite saved progress. */
  restoring: boolean;
  /** True once the reader interacted with this document (disables late pagesloaded re-anchor). */
  userScrolled: boolean;
  /** Saved state applied on load (used to re-anchor once async pagesloaded finishes). */
  restoredTarget?: PdfDocViewState;
  /** Latest page-anchored PDF user-space coordinates reported by pdf.js updateviewarea. */
  anchor?: { page: number; top?: number; left?: number };
  /** Clears any pending restore-settle frame. */
  cancelSettle?: () => void;
  destroy(): void;
}

/** Where the reader is: what a new version of the same document starts from. */
interface Place {
  scale: string;
  page: number;
  top: number;
  left: number;
  pageTop?: number;
  pageLeft?: number;
}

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

function capturePdfState(
  g: Gen,
  previous?: PdfDocViewState,
  overrides?: { page?: number; scaleValue?: string; pageTop?: number; pageLeft?: number },
): PdfDocViewState {
  const rawPage = overrides?.page ?? g.viewer.currentPageNumber;
  const page = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;
  const scaleValue = readPdfScaleValue(g.viewer, overrides?.scaleValue);
  const laidOut = isScrollBoxLaidOut(g.box);
  let scrollTopRatio: number;
  let scrollLeftRatio: number;
  if (laidOut) {
    const maxTop = Math.max(0, g.box.scrollHeight - g.box.clientHeight);
    const maxLeft = Math.max(0, g.box.scrollWidth - g.box.clientWidth);
    scrollTopRatio = fraction(Math.max(0, g.box.scrollTop), maxTop);
    scrollLeftRatio = fraction(Math.max(0, g.box.scrollLeft), maxLeft);
  } else if (previous) {
    // Hidden/collapsed box (content-visibility: hidden or display: none) reports
    // 0/0 dimensions in Chromium: preserve last known scroll ratios rather than
    // clobbering saved progress with zeros.
    scrollTopRatio = previous.scrollTopRatio;
    scrollLeftRatio = previous.scrollLeftRatio;
  } else {
    scrollTopRatio = 0;
    scrollLeftRatio = 0;
  }
  const anchorMatches = g.anchor && g.anchor.page === page ? g.anchor : undefined;
  const pageTop = overrides?.pageTop ?? anchorMatches?.top ?? (!laidOut && previous?.page === page ? previous.pageTop : undefined);
  const pageLeft = overrides?.pageLeft ?? anchorMatches?.left ?? (!laidOut && previous?.page === page ? previous.pageLeft : undefined);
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

function applySavedPdfLocation(g: Gen, saved: PdfDocViewState, numPages: number): void {
  const clampedPage = Math.min(Math.max(1, saved.page), Math.max(1, numPages));
  const viewerWithScroll = g.viewer as Viewer & {
    scrollPageIntoView?: (params: { pageNumber: number; destArray?: unknown[]; allowNegativeOffset?: boolean }) => void;
  };
  let usedXyz = false;
  if (saved.page <= numPages && saved.pageTop !== undefined && typeof viewerWithScroll.scrollPageIntoView === 'function') {
    try {
      viewerWithScroll.scrollPageIntoView({
        pageNumber: clampedPage,
        destArray: [null, { name: 'XYZ' }, saved.pageLeft ?? null, saved.pageTop, null],
        allowNegativeOffset: true,
      });
      usedXyz = true;
    } catch {
      // Fall back to page + ratio scroll below.
    }
  }
  if (!usedXyz) {
    if (clampedPage > 1) g.viewer.currentPageNumber = clampedPage;
    applySavedPdfScroll(g, saved, numPages);
  } else if (g.viewer.currentPageNumber !== clampedPage) {
    g.viewer.currentPageNumber = clampedPage;
  }
}

function applySavedPdfState(g: Gen, saved: PdfDocViewState, numPages: number): void {
  g.viewer.currentScaleValue = isValidPdfScaleValue(saved.scaleValue) ? saved.scaleValue : 'auto';
  applySavedPdfLocation(g, saved, numPages);
}

function applySavedPdfScroll(g: Gen, saved: PdfDocViewState, numPages: number): void {
  const maxTop = Math.max(0, g.box.scrollHeight - g.box.clientHeight);
  const maxLeft = Math.max(0, g.box.scrollWidth - g.box.clientWidth);
  if (saved.page <= numPages && maxTop > 0 && saved.scrollTopRatio > 0) {
    g.box.scrollTop = Math.round(saved.scrollTopRatio * maxTop);
  }
  if (maxLeft > 0 && saved.scrollLeftRatio > 0) {
    g.box.scrollLeft = Math.round(saved.scrollLeftRatio * maxLeft);
  }
}

/** Waits until `targetPage` finishes rendering or `timeoutMs` elapses, always
 * cleaning up both the EventBus listener and timer on render, timeout, or
 * cancellation. When restoring `targetPage > 1`, ignores earlier Page-1 draws
 * triggered by `currentScaleValue` before navigation. */
function waitForPageRendered(bus: Bus, targetPage: number, timeoutMs = SWAP_MS): { promise: Promise<void>; cancel: () => void } {
  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolvePromise!: () => void;
  const finish = () => {
    if (done) return;
    done = true;
    bus.off?.('pagerendered', onRendered);
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    resolvePromise();
  };
  const onRendered = (e?: { pageNumber?: number }) => {
    if (targetPage <= 1 || e?.pageNumber === undefined || e.pageNumber === targetPage) {
      finish();
    }
  };
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve;
    bus.on('pagerendered', onRendered);
    timer = setTimeout(finish, timeoutMs);
  });
  return { promise, cancel: finish };
}

function scheduleAfterRestoreSettle(g: Gen, fn: () => void): void {
  g.cancelSettle?.();
  if (typeof requestAnimationFrame !== 'function') {
    const id = setTimeout(fn, 0);
    g.cancelSettle = () => clearTimeout(id);
    return;
  }
  let raf1 = 0;
  let raf2 = 0;
  raf1 = requestAnimationFrame(() => {
    raf1 = 0;
    raf2 = requestAnimationFrame(() => {
      raf2 = 0;
      g.cancelSettle = undefined;
      fn();
    });
  });
  g.cancelSettle = () => {
    if (raf1) cancelAnimationFrame(raf1);
    if (raf2) cancelAnimationFrame(raf2);
    g.cancelSettle = undefined;
  };
}

function makeGen(pdf: PdfJs, parent: HTMLElement, hidden: boolean, docIdentity: string): Gen {
  const box = document.createElement('div');
  box.className = hidden ? 'pdf-scroll pdf-next' : 'pdf-scroll';
  // A version drawn behind the one shown is inert: nothing selects, finds
  // or focuses in it (selectionScope.ts HIDDEN_SUBTREE).
  if (hidden) box.toggleAttribute('inert', true);
  else box.setAttribute(SELECT_SCOPE, '');
  box.tabIndex = -1;
  const inner = document.createElement('div');
  inner.className = 'pdfViewer';
  box.appendChild(inner);
  parent.appendChild(box);
  const bus = new pdf.viewer.EventBus();
  const link = new pdf.viewer.PDFLinkService({
    eventBus: bus,
    externalLinkTarget: pdf.viewer.LinkTarget.BLANK,
    externalLinkRel: 'noopener noreferrer nofollow',
  });
  const find = new pdf.viewer.PDFFindController({ eventBus: bus, linkService: link });
  const viewer = new pdf.viewer.PDFViewer({
    container: box,
    viewer: inner,
    eventBus: bus,
    linkService: link,
    findController: find,
    textLayerMode: 1,
    annotationMode: pdf.lib.AnnotationMode.ENABLE,
    l10n: pdfL10n as never,
  });
  link.setViewer(viewer);
  const g: Gen = {
    box,
    viewer,
    bus,
    link,
    docIdentity,
    restoring: false,
    userScrolled: false,
    destroy() {
      g.cancelSettle?.();
      viewer.setDocument(null as never);
      link.setDocument(null);
      box.remove();
      void g.doc?.loadingTask.destroy();
      g.doc = undefined;
    },
  };
  return g;
}

export function PdfView({ blob, url, version, title, shown = true, scroll, storageKey, persist, menu }: PdfViewerProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const targetKey = `pdf:${useId()}`;
  const link = useRef(scroll);
  link.current = scroll;
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const effectiveKey = persist === false ? undefined : storageKey;
  const keyM = effectiveKey?.m;
  const keyPane = effectiveKey?.pane;
  const keyPath = effectiveKey?.path;
  const docKeyRef = useRef<DocKey | undefined>(undefined);
  docKeyRef.current = keyM && keyPath ? { m: keyM, pane: keyPane, path: keyPath } : undefined;
  const docIdentity = keyM && keyPath ? `${keyM}\0${keyPath}` : title;
  // Last known valid reading state captured while the pane was visible and laid
  // out. Used when flushing on hide/unmount/pagehide (where hidden containers
  // report 0x0 scroll dimensions) and when re-applying after display:none reset.
  const lastStateRef = useRef<{ docIdentity: string; state: PdfDocViewState } | undefined>(undefined);
  // Last PDF source committed to `gen.current`, so hidden-pane version updates
  // defer until `shown` is true again without reloading unchanged versions.
  const loadedSourceRef = useRef<{ blob?: Blob; url?: string; version?: string; docIdentity: string } | undefined>(undefined);
  // Set when a container resize arrives while a restore/load is settling;
  // drained by `finishRestore` once `g.restoring` clears.
  const pendingResizeRef = useRef(false);
  const refitOnResizeRef = useRef<() => void>(() => {});
  const [pdf, setPdf] = useState<PdfJs>();
  const gen = useRef<Gen | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [pages, setPages] = useState(0);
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
  const queryRef = useRef('');
  queryRef.current = finding ? query : '';

  const saveProgress = (
    key: DocKey | undefined,
    g: Gen | undefined,
    flush: boolean,
    overrides?: { page?: number; scaleValue?: string; pageTop?: number; pageLeft?: number },
  ): void => {
    if (!key || !g?.doc) return;
    const prev = lastStateRef.current?.docIdentity === g.docIdentity ? lastStateRef.current.state : undefined;
    // Never read 0/0 scroll dimensions from a hidden pane; flush last known good state instead.
    if (!shownRef.current) {
      if (flush && prev) docViewState.set(key, prev, { flush: true });
      return;
    }
    if (g.restoring && !flush) return;
    // During an active restore, flushing must preserve the saved/last-known state.
    if (g.restoring && flush) {
      if (prev) docViewState.set(key, prev, { flush: true });
      return;
    }
    const nextState = capturePdfState(g, prev, overrides);
    lastStateRef.current = { docIdentity: g.docIdentity, state: nextState };
    docViewState.set(key, nextState, flush ? { flush: true } : undefined);
  };

  const finishRestore = (g: Gen, afterSettle?: () => void): void => {
    scheduleAfterRestoreSettle(g, () => {
      if (gen.current !== g) return;
      g.restoring = false;
      afterSettle?.();
      if (pendingResizeRef.current) {
        pendingResizeRef.current = false;
        refitOnResizeRef.current();
      }
    });
  };

  // Persist scroll progress and flush on document switch, unmount, or pagehide
  // (declared before the pdf.js teardown effect so cleanup runs while `gen.current` is live).
  useEffect(() => {
    const parent = host.current;
    if (!parent || !keyM || !keyPath) return;
    const key: DocKey = { m: keyM, pane: keyPane, path: keyPath };
    const expectedId = `${keyM}\0${keyPath}`;
    const markUserInput = () => {
      const g = gen.current;
      if (!g || g.docIdentity !== expectedId) return;
      g.userScrolled = true;
      if (g.restoring) {
        g.cancelSettle?.();
        g.restoring = false;
      }
    };
    const onScroll = (e: Event) => {
      const g = gen.current;
      if (!g?.doc || g.docIdentity !== expectedId || e.target !== g.box) return;
      if (!shownRef.current || g.restoring) return;
      saveProgress(key, g, false);
    };
    const onPageHide = () => {
      const g = gen.current;
      if (g?.doc && g.docIdentity === expectedId) {
        saveProgress(key, g, true);
      } else if (lastStateRef.current?.docIdentity === expectedId) {
        docViewState.set(key, lastStateRef.current.state, { flush: true });
      }
    };
    parent.addEventListener('scroll', onScroll, true);
    parent.addEventListener('wheel', markUserInput, { capture: true, passive: true });
    parent.addEventListener('pointerdown', markUserInput, { capture: true, passive: true });
    parent.addEventListener('keydown', markUserInput, true);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      parent.removeEventListener('scroll', onScroll, true);
      parent.removeEventListener('wheel', markUserInput, true);
      parent.removeEventListener('pointerdown', markUserInput, true);
      parent.removeEventListener('keydown', markUserInput, true);
      window.removeEventListener('pagehide', onPageHide);
      const g = gen.current;
      if (g?.doc && g.docIdentity === expectedId) {
        saveProgress(key, g, true);
      } else if (lastStateRef.current?.docIdentity === expectedId) {
        docViewState.set(key, lastStateRef.current.state, { flush: true });
      }
    };
  }, [keyM, keyPane, keyPath]);

  // Flush last known position when hiding a kept pane, and restore position
  // synchronously before paint (plus an rAF follow-up) when returning from
  // `display: none` (Settings) or `content-visibility: hidden` where Chromium
  // resets scrollTop to 0.
  const prevShownRef = useRef(shown);
  useLayoutEffect(() => {
    const wasShown = prevShownRef.current;
    prevShownRef.current = shown;
    if (wasShown === shown) return;
    const g = gen.current;
    const key = docKeyRef.current;
    if (!shown) {
      if (key && lastStateRef.current?.docIdentity === docIdentity) {
        docViewState.set(key, lastStateRef.current.state, { flush: true });
      }
      return;
    }
    if (!g?.doc || g.docIdentity !== docIdentity) return;
    const target =
      lastStateRef.current?.docIdentity === docIdentity ? lastStateRef.current.state : key ? docViewState.get(key, pdfDocView) : undefined;
    const scaleBroken = !Number.isFinite(g.viewer.currentScale) || g.viewer.currentScale <= 0;
    if (!target && !scaleBroken) return;
    let cancelled = false;
    const restoreAfterShow = () => {
      if (cancelled || gen.current !== g || !shownRef.current || !g.doc) return;
      const numPages = g.doc.numPages;
      const lostScale = !Number.isFinite(g.viewer.currentScale) || g.viewer.currentScale <= 0;
      if (!target) {
        if (!lostScale) return;
        g.restoring = true;
        g.viewer.currentScaleValue = readPdfScaleValue(g.viewer);
        setScale(g.viewer.currentScale);
        setScaleValue(readPdfScaleValue(g.viewer));
        finishRestore(g);
        return;
      }
      const expectedPage = Math.min(Math.max(1, target.page), Math.max(1, numPages));
      const maxTop = Math.max(0, g.box.scrollHeight - g.box.clientHeight);
      const maxLeft = Math.max(0, g.box.scrollWidth - g.box.clientWidth);
      const lostScroll =
        (maxTop > 0 && Math.round(target.scrollTopRatio * maxTop) > 1 && g.box.scrollTop === 0) ||
        (maxLeft > 0 && Math.round(target.scrollLeftRatio * maxLeft) > 1 && g.box.scrollLeft === 0);
      const lostPage = expectedPage > 1 && g.viewer.currentPageNumber !== expectedPage;
      if (!lostScroll && !lostPage && !lostScale) return;
      g.restoring = true;
      applySavedPdfState(g, target, numPages);
      setPage(g.viewer.currentPageNumber);
      setScale(g.viewer.currentScale);
      setScaleValue(readPdfScaleValue(g.viewer));
      finishRestore(g);
    };
    restoreAfterShow();
    if (typeof requestAnimationFrame === 'function') {
      const id = requestAnimationFrame(restoreAfterShow);
      return () => {
        cancelled = true;
        cancelAnimationFrame(id);
      };
    }
    return () => {
      cancelled = true;
    };
  }, [shown, docIdentity]);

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
      if (!g?.doc || g.restoring) {
        if (g?.restoring || (prevWidth > 0 && widthChanged) || (prevHeight > 0 && heightChanged)) {
          pendingResizeRef.current = true;
        }
        return;
      }
      if (width > 0) prevWidth = width;
      if (height > 0) prevHeight = height;
      const scaleVal = readPdfScaleValue(g.viewer);
      const needsRefit = (widthChanged && FIT_PRESET_SCALES.has(scaleVal)) || (heightChanged && HEIGHT_FIT_PRESET_SCALES.has(scaleVal));
      if (!needsRefit) return;
      const anchorState = lastStateRef.current?.docIdentity === g.docIdentity ? lastStateRef.current.state : capturePdfState(g);
      g.restoring = true;
      g.viewer.currentScaleValue = scaleVal;
      applySavedPdfLocation(g, anchorState, g.doc.numPages);
      finishRestore(g);
    };
    refitOnResizeRef.current = refitOnResize;
    const ro = new ResizeObserver(refitOnResize);
    ro.observe(parent);
    return () => {
      ro.disconnect();
      refitOnResizeRef.current = () => {};
    };
  }, []);

  useEffect(() => {
    let dead = false;
    loadPdfJs().then(
      (p) => !dead && setPdf(p),
      () => !dead && setFailed(true),
    );
    return () => {
      dead = true;
      gen.current?.destroy();
      gen.current = undefined;
      loadedSourceRef.current = undefined;
    };
  }, []);

  useEffect(() => {
    const parent = host.current;
    if (!pdf || !parent || !shown || (!blob && !url)) return;
    const loaded = loadedSourceRef.current;
    if (
      loaded &&
      gen.current?.doc &&
      loaded.blob === blob &&
      loaded.url === url &&
      loaded.version === version &&
      loaded.docIdentity === docIdentity
    ) {
      return;
    }
    let cancelled = false;
    let next: Gen | undefined;
    let cancelWait: (() => void) | undefined;
    (async () => {
      const data = blob ? new Uint8Array(await blob.arrayBuffer()) : undefined;
      if (cancelled) return;
      const task = pdf.lib.getDocument({ ...documentOptions, ...(data ? { data } : { url }) });
      let doc: Doc;
      try {
        doc = await task.promise;
      } catch {
        void task.destroy();
        // A version that cannot be read: the one shown stays.
        if (!cancelled && !gen.current) {
          setFailed(true);
          setLoading(false);
        }
        return;
      }
      if (cancelled) return void task.destroy();
      const prev = gen.current;
      const sameDoc = !!prev?.doc && prev.docIdentity === docIdentity;
      const prevSaved = lastStateRef.current?.docIdentity === docIdentity ? lastStateRef.current.state : undefined;
      const prevLaidOut = !!prev && shownRef.current && isScrollBoxLaidOut(prev.box);
      let place: Place | undefined;
      if (sameDoc) {
        const rawPage = prevLaidOut
          ? prev.viewer.currentPageNumber || prevSaved?.page || 1
          : prevSaved?.page || prev.viewer.currentPageNumber || 1;
        const page = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;
        const prevAnchor = prev.anchor?.page === page ? prev.anchor : undefined;
        const savedForPage = prevSaved?.page === page ? prevSaved : undefined;
        const scaleOverride =
          !prevLaidOut && (!isValidPdfScaleValue(prev.viewer.currentScaleValue) || prev.viewer.currentScale <= 0)
            ? prevSaved?.scaleValue
            : undefined;
        place = {
          scale: readPdfScaleValue(prev.viewer, scaleOverride),
          page,
          top: shownRef.current ? prev.box.scrollTop : 0,
          left: shownRef.current ? prev.box.scrollLeft : 0,
          pageTop: prevAnchor?.top ?? savedForPage?.pageTop,
          pageLeft: prevAnchor?.left ?? savedForPage?.pageLeft,
        };
      }
      const saved: PdfDocViewState | undefined =
        !place && !link.current?.last && docKeyRef.current ? docViewState.get(docKeyRef.current, pdfDocView) : undefined;
      const doubleBuffered = !!prev || !!saved;
      const g = makeGen(pdf, parent, doubleBuffered, docIdentity);
      next = g;
      g.doc = doc;
      const current = () => gen.current === g;
      g.bus.on('pagechanging', (e: { pageNumber: number }) => {
        if (!current()) return;
        setPage(e.pageNumber);
        if (!shownRef.current || g.restoring) return;
        saveProgress(docKeyRef.current, g, false, { page: e.pageNumber });
      });
      g.bus.on('scalechanging', (e: { scale: number; presetValue?: string }) => {
        if (!current()) return;
        setScale(e.scale);
        setScaleValue(e.presetValue && isValidPdfScaleValue(e.presetValue) ? e.presetValue : String(e.scale));
        if (!shownRef.current || g.restoring) return;
        saveProgress(docKeyRef.current, g, false, { scaleValue: e.presetValue });
      });
      g.bus.on('updateviewarea', (e: { location?: { pageNumber?: number; top?: number; left?: number } }) => {
        if (!current() || !shownRef.current || g.restoring) return;
        const loc = e?.location;
        if (!loc || !Number.isInteger(loc.pageNumber) || (loc.pageNumber ?? 0) < 1) return;
        const pageTop = typeof loc.top === 'number' && Number.isFinite(loc.top) ? loc.top : undefined;
        const pageLeft = typeof loc.left === 'number' && Number.isFinite(loc.left) ? loc.left : undefined;
        g.anchor = { page: loc.pageNumber!, top: pageTop, left: pageLeft };
        saveProgress(docKeyRef.current, g, false, { page: loc.pageNumber!, pageTop, pageLeft });
      });
      g.bus.on('pagesloaded', () => {
        if (!current() || g.userScrolled || !g.restoredTarget || !shownRef.current || !g.doc) return;
        // Re-anchor once async getPage(2..N) finishes resizing heterogeneous pages.
        g.restoring = true;
        applySavedPdfLocation(g, g.restoredTarget, g.doc.numPages);
        setPage(g.viewer.currentPageNumber);
        finishRestore(g);
      });
      g.bus.on(
        'updatefindmatchescount',
        (e: { matchesCount: { current: number; total: number } }) => current() && setMatches(e.matchesCount),
      );
      g.bus.on('updatefindcontrolstate', (e: { matchesCount?: { current: number; total: number } }) => {
        if (current() && e.matchesCount) setMatches(e.matchesCount);
      });
      const targetPage = place
        ? Math.min(Math.max(1, place.page), Math.max(1, doc.numPages))
        : saved
          ? Math.min(Math.max(1, saved.page), Math.max(1, doc.numPages))
          : 1;
      const applyPlaceLocation = (p: Place) => {
        if (p.page <= doc.numPages && p.pageTop !== undefined) {
          applySavedPdfLocation(
            g,
            {
              kind: 'pdf',
              page: targetPage,
              scaleValue: p.scale,
              scrollTopRatio: prevSaved?.scrollTopRatio ?? 0,
              scrollLeftRatio: prevSaved?.scrollLeftRatio ?? 0,
              pageTop: p.pageTop,
              pageLeft: p.pageLeft,
            },
            doc.numPages,
          );
        } else if (!prevLaidOut && p.top === 0 && p.left === 0 && prevSaved?.page === p.page) {
          if (targetPage > 1) g.viewer.currentPageNumber = targetPage;
          applySavedPdfScroll(g, prevSaved, doc.numPages);
        } else {
          if (targetPage > 1) g.viewer.currentPageNumber = targetPage;
          if (p.top > 0 || targetPage <= 1) g.box.scrollTop = p.top;
          if (p.left > 0 || targetPage <= 1) g.box.scrollLeft = p.left;
        }
      };
      // Restore scale, page and scroll synchronously inside `pagesinit` BEFORE
      // pdf.js triggers its first render pass and BEFORE `.pdf-next` swaps in,
      // eliminating any page-1 flash on reopen or reload.
      const init = new Promise<void>((resolve) => {
        g.bus.on(
          'pagesinit',
          () => {
            if (!cancelled) {
              if (place) {
                g.restoring = true;
                g.viewer.currentScaleValue = place.scale;
                if (place.page <= doc.numPages && (place.pageTop !== undefined || place.pageLeft !== undefined)) {
                  g.anchor = { page: targetPage, top: place.pageTop, left: place.pageLeft };
                }
                applyPlaceLocation(place);
              } else if (saved) {
                g.restoring = true;
                g.restoredTarget = saved;
                if (saved.page <= doc.numPages && (saved.pageTop !== undefined || saved.pageLeft !== undefined)) {
                  g.anchor = { page: targetPage, top: saved.pageTop, left: saved.pageLeft };
                }
                applySavedPdfState(g, saved, doc.numPages);
              } else {
                g.viewer.currentScaleValue = 'auto';
                if (link.current?.last) {
                  const { top, left } = link.current.last;
                  g.box.scrollTop = Math.round(top * (g.box.scrollHeight - g.box.clientHeight));
                  g.box.scrollLeft = Math.round(left * (g.box.scrollWidth - g.box.clientWidth));
                }
              }
            }
            resolve();
          },
          { once: true },
        );
      });
      g.viewer.setDocument(doc);
      g.link.setDocument(doc, null);
      await init;
      if (cancelled) return;
      if (place) {
        // Behind the one shown until the target page in view is drawn.
        const wait = waitForPageRendered(g.bus, targetPage, SWAP_MS);
        cancelWait = wait.cancel;
        await wait.promise;
        cancelWait = undefined;
        if (cancelled) return;
        applyPlaceLocation(place);
      } else if (saved) {
        // Stay hidden behind `.pdf-next` until the restored target page renders (or SWAP_MS).
        const wait = waitForPageRendered(g.bus, targetPage, SWAP_MS);
        cancelWait = wait.cancel;
        await wait.promise;
        cancelWait = undefined;
        if (cancelled) return;
        applySavedPdfLocation(g, saved, doc.numPages);
        // Seed lastStateRef so immediately hiding/unmounting before any user scroll preserves saved state.
        lastStateRef.current = {
          docIdentity,
          state: { ...saved, page: targetPage },
        };
      }
      g.box.classList.remove('pdf-next');
      g.box.toggleAttribute('inert', false);
      g.box.setAttribute(SELECT_SCOPE, '');
      gen.current = g;
      loadedSourceRef.current = { blob, url, version, docIdentity };
      next = undefined;
      prev?.destroy();
      setFailed(false);
      setLoading(false);
      setPages(doc.numPages);
      setPage(g.viewer.currentPageNumber);
      setScale(g.viewer.currentScale);
      setScaleValue(readPdfScaleValue(g.viewer));
      if (g.restoring) {
        finishRestore(g, () => {
          if (place) saveProgress(docKeyRef.current, g, false);
        });
      } else {
        if (place) saveProgress(docKeyRef.current, g, false);
        if (pendingResizeRef.current) {
          pendingResizeRef.current = false;
          refitOnResizeRef.current();
        }
      }
      // A search open goes on in the new version.
      if (queryRef.current) g.bus.dispatch('find', findParams(queryRef.current, ''));
    })().catch(() => {
      if (!cancelled && !gen.current) {
        setFailed(true);
        setLoading(false);
      }
    });
    return () => {
      cancelled = true;
      cancelWait?.();
      next?.destroy();
    };
  }, [pdf, blob, url, version, docIdentity, shown]);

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
    g.userScrolled = true;
    g.cancelSettle?.();
    g.restoring = false;
    viewer.currentPageNumber = Math.min(Math.max(1, n), pages);
    saveProgress(docKeyRef.current, g, false);
  };
  /** Zooms in or out a step, back to the fit (reset), or to a level. */
  const zoom = (how: 'in' | 'out' | 'reset' | { value: string }) => {
    const g = gen.current;
    const viewer = g?.viewer;
    if (!g || !viewer) return;
    g.userScrolled = true;
    g.cancelSettle?.();
    g.restoring = false;
    if (how === 'in') viewer.increaseScale();
    else if (how === 'out') viewer.decreaseScale();
    else if (how === 'reset') viewer.currentScaleValue = 'auto';
    else if (isValidPdfScaleValue(how.value)) viewer.currentScaleValue = how.value;
    saveProgress(docKeyRef.current, g, false);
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
    !failed,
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
        {loading && !failed && <div className="pad muted pdf-note">{t('preview.loading')}</div>}
        {failed && <div className="pad error pdf-note">{t('pdf.failed')}</div>}
      </div>
    </div>
  );
}

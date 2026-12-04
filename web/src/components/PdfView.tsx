// A PDF in a preview pane, drawn by pdf.js (pdf/pdfjs.ts) from its bytes
// (the media cache's, lib/mediaCache.ts) or, for a file too large to keep,
// from its URL with range requests. A toolbar goes through the pages,
// zooms and finds text (the find key, Cmd/Ctrl+F, in the pane); the text
// can be selected and links followed.
//
// When the file changes (a LaTeX or Typst build writes it again), the new
// version is read into a second viewer behind the one shown, at the same
// zoom and scroll position, and takes its place once the page in view is
// drawn (or after SWAP_MS): the reader stays where they were and sees no
// blank pane, as LaTeX Workshop's viewer keeps its place across rebuilds.
// A version pdf.js cannot read leaves the one shown in place.
//
// Views joined by a ScrollLink (the Git diff's two versions of a PDF side by
// side) scroll together: where one is scrolled to, as a fraction of how far
// it can go down and across, the others go; one shown later (the other
// version, inline) starts where the last one was.

import { useEffect, useId, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Copy, MoveHorizontal, RotateCcw, Search, ZoomIn, ZoomOut } from 'lucide-react';
import { openMenu, type MenuEntry } from '../contextMenu';
import { useFindTarget } from '../findTarget';
import { t } from '../i18n';
import { isCommandKey, keyHint } from '../keymap';
import { documentOptions, loadPdfJs, pdfL10n, type PdfJs } from '../pdf/pdfjs';
import { PDF_VIEW_CLASS } from '../pdf/scope';
import { PaneFindBar } from './FindBar';

/** How long a new version waits for its page in view to be drawn before it
 * is shown anyway. */
export const SWAP_MS = 1000;

/** PDF views whose scrolling follows one another's; a view shown later
 * (the other version, inline) starts where the last one was. */
export class ScrollLink {
  private readonly views = new Set<(top: number, left: number) => void>();
  /** Where a view went last (fractions of its range). */
  last?: { top: number; left: number };

  /** Joins a view, which go moves when another one scrolls: moved tells
   * the others where it went (fractions of its range), leave parts it. */
  join(go: (top: number, left: number) => void): { moved(top: number, left: number): void; leave(): void } {
    this.views.add(go);
    return {
      moved: (top, left) => {
        this.last = { top, left };
        for (const v of this.views) if (v !== go) v(top, left);
      },
      leave: () => this.views.delete(go),
    };
  }
}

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
  doc?: Doc;
  destroy(): void;
}

/** Where the reader is: what a new version starts from. */
interface Place {
  scale: string;
  top: number;
  left: number;
}

const once = (bus: Bus, name: string) => new Promise<void>((resolve) => bus.on(name, () => resolve(), { once: true }));

function makeGen(pdf: PdfJs, parent: HTMLElement, hidden: boolean): Gen {
  const box = document.createElement('div');
  box.className = hidden ? 'pdf-scroll pdf-next' : 'pdf-scroll';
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
    destroy() {
      viewer.setDocument(null as never);
      link.setDocument(null);
      box.remove();
      void g.doc?.loadingTask.destroy();
      g.doc = undefined;
    },
  };
  return g;
}

export interface PdfViewProps {
  blob?: Blob;
  url?: string;
  version?: string;
  title: string;
  /** The views it scrolls with. */
  scroll?: ScrollLink;
}

export function PdfView({ blob, url, version, title, scroll }: PdfViewProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const targetKey = `pdf:${useId()}`;
  const link = useRef(scroll);
  link.current = scroll;
  const [pdf, setPdf] = useState<PdfJs>();
  const gen = useRef<Gen | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [pages, setPages] = useState(0);
  const [page, setPage] = useState(1);
  const [pageText, setPageText] = useState('1');
  const [scale, setScale] = useState(1);
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [focusSeq, setFocusSeq] = useState(0);
  const [matches, setMatches] = useState<{ current: number; total: number }>({ current: 0, total: 0 });
  const queryRef = useRef('');
  queryRef.current = finding ? query : '';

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
    };
  }, []);

  useEffect(() => {
    const parent = host.current;
    if (!pdf || !parent || (!blob && !url)) return;
    let cancelled = false;
    let next: Gen | undefined;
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
      const place: Place | undefined = prev?.doc
        ? { scale: prev.viewer.currentScaleValue || 'auto', top: prev.box.scrollTop, left: prev.box.scrollLeft }
        : undefined;
      const g = makeGen(pdf, parent, !!prev);
      next = g;
      g.doc = doc;
      const current = () => gen.current === g;
      g.bus.on('pagechanging', (e: { pageNumber: number }) => {
        if (!current()) return;
        setPage(e.pageNumber);
        setPageText(String(e.pageNumber));
      });
      g.bus.on('scalechanging', (e: { scale: number }) => current() && setScale(e.scale));
      g.bus.on(
        'updatefindmatchescount',
        (e: { matchesCount: { current: number; total: number } }) => current() && setMatches(e.matchesCount),
      );
      g.bus.on('updatefindcontrolstate', (e: { matchesCount?: { current: number; total: number } }) => {
        if (current() && e.matchesCount) setMatches(e.matchesCount);
      });
      const init = once(g.bus, 'pagesinit');
      g.viewer.setDocument(doc);
      g.link.setDocument(doc, null);
      await init;
      if (cancelled) return;
      g.viewer.currentScaleValue = place?.scale ?? 'auto';
      if (place) {
        g.box.scrollTop = place.top;
        g.box.scrollLeft = place.left;
        // Behind the one shown until the page in view is drawn.
        await Promise.race([once(g.bus, 'pagerendered'), new Promise((r) => setTimeout(r, SWAP_MS))]);
        if (cancelled) return;
        g.box.scrollTop = place.top;
        g.box.scrollLeft = place.left;
      } else if (link.current?.last) {
        const { top, left } = link.current.last;
        g.box.scrollTop = Math.round(top * (g.box.scrollHeight - g.box.clientHeight));
        g.box.scrollLeft = Math.round(left * (g.box.scrollWidth - g.box.clientWidth));
      }
      g.box.classList.remove('pdf-next');
      gen.current = g;
      next = undefined;
      prev?.destroy();
      setFailed(false);
      setLoading(false);
      setPages(doc.numPages);
      setPage(g.viewer.currentPageNumber);
      setPageText(String(g.viewer.currentPageNumber));
      setScale(g.viewer.currentScale);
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
      next?.destroy();
    };
  }, [pdf, blob, url, version]);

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

  const v = () => gen.current?.viewer;
  const go = (n: number) => {
    const viewer = v();
    if (!viewer || !pages) return;
    viewer.currentPageNumber = Math.min(Math.max(1, n), pages);
  };
  const zoom = (how: 'in' | 'out' | 'width' | 'reset') => {
    const viewer = v();
    if (!viewer) return;
    if (how === 'in') viewer.increaseScale();
    else if (how === 'out') viewer.decreaseScale();
    else if (how === 'reset') viewer.currentScaleValue = 'auto';
    else viewer.currentScaleValue = 'page-width';
  };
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
    const rawSel = window.getSelection?.()?.toString() ?? '';
    const trimmedSel = rawSel.trim();
    const seed =
      trimmedSel && !trimmedSel.includes('\n') && !trimmedSel.includes('\r') && trimmedSel.length <= 200 ? trimmedSel : undefined;
    const entries: MenuEntry[] = [];
    if (rawSel)
      entries.push({ label: t('surface.copy'), icon: <Copy />, run: () => void navigator.clipboard?.writeText(rawSel).catch(() => {}) });
    entries.push({ label: t('preview.pdf.find'), hint: keyHint('find.open'), icon: <Search />, run: () => openFind(seed) });
    entries.push('sep');
    entries.push({ label: t('preview.pdf.resetZoom'), icon: <RotateCcw />, run: () => zoom('reset') });
    openMenu(e, entries);
  };

  return (
    <div
      className={PDF_VIEW_CLASS}
      ref={rootRef}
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
      <div className="pdf-toolbar">
        <button
          className="icon"
          title={t('preview.pdf.previousPage')}
          aria-label={t('preview.pdf.previousPage')}
          disabled={page <= 1}
          onClick={() => go(page - 1)}
        >
          <ChevronLeft />
        </button>
        <input
          className="pdf-page"
          value={pageText}
          aria-label={t('preview.pdf.page')}
          inputMode="numeric"
          onChange={(e) => setPageText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') go(Number(pageText) || page);
          }}
          onBlur={() => setPageText(String(page))}
        />
        <span className="muted small">/ {pages || '–'}</span>
        <button
          className="icon"
          title={t('preview.pdf.nextPage')}
          aria-label={t('preview.pdf.nextPage')}
          disabled={page >= pages}
          onClick={() => go(page + 1)}
        >
          <ChevronRight />
        </button>
        <span className="spacer" />
        <button className="icon" title={t('preview.pdf.zoomOut')} aria-label={t('preview.pdf.zoomOut')} onClick={() => zoom('out')}>
          <ZoomOut />
        </button>
        <span className="muted small pdf-scale">{Math.round(scale * 100)}%</span>
        <button className="icon" title={t('preview.pdf.zoomIn')} aria-label={t('preview.pdf.zoomIn')} onClick={() => zoom('in')}>
          <ZoomIn />
        </button>
        <button className="icon" title={t('preview.pdf.fitWidth')} aria-label={t('preview.pdf.fitWidth')} onClick={() => zoom('width')}>
          <MoveHorizontal />
        </button>
        <button className="icon" title={t('preview.pdf.find')} aria-label={t('preview.pdf.find')} onClick={() => openFind()}>
          <Search />
        </button>
      </div>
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
            label={t('preview.pdf.find')}
            previousLabel={t('preview.pdf.findPrevious')}
            nextLabel={t('preview.pdf.findNext')}
            onPrevious={() => stepFind(true)}
            onNext={() => stepFind(false)}
            onClose={closeFind}
          />
        )}
        {loading && !failed && <div className="pad muted pdf-note">{t('preview.loading')}</div>}
        {failed && <div className="pad error pdf-note">{t('preview.pdf.failed')}</div>}
      </div>
    </div>
  );
}

// The body of a preview pane (term/layout.ts PreviewLeaf): a text file or
// directory of the pane's machine, or its media (MediaView.tsx) with the
// media beside it in its directory one step away (← →). Stepping or
// entering a directory shows that path in the same pane.

import { createElement, Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from 'react';
import { ArrowLeft, ArrowRight, Code as CodeIcon, Copy, Download, Eye, FileQuestion, Search } from 'lucide-react';
import { useStore } from '../state/store';
import { terms } from '../state/terms';
import { registerPane } from '../state/panes';
import * as L from '../workbench/layout';
import { errorText, plainFailure, request } from '../lib/api';
import { FileCode, fileUrl, formatSize, listDir, type RemoteStat } from '../lib/files';
import { mediaExt } from '../terminal/links';
import { openMenu, type MenuEntry } from '../contextMenu';
import { canDownload, startDownload } from '../transfers/download';
import { paneFindKey, useFindTarget } from '../findTarget';
import { t } from '../i18n';
import { keyHint } from '../commands/keymap';
import { selectionWithin, singleLineSeedWithin } from '../selectionActions';
import { selectScope } from '../selectionScope';
import { CodeEditorService, useService } from '../plugins/platform';
import { pluginMenuEntries } from '../plugins/registry';
import { Code } from '../highlight/Code';
import { languageOf } from '../highlight/languages';
import { isMarkdownPath } from '../markdown/links';
import { Markdown } from '../markdown/Markdown';
import { compileFindQuery, findTextMatches } from '../vt/find';
import { PaneFindBar } from './FindBar';
import { highlightDomMatches } from './domFind';
import { MediaView } from './MediaView';
import { FileBack, paneHeaderKey, useFollowFile } from './PluginPane';
import { copyWithFeedback } from '../ui/toast';
import {
  createPaneHeaderStore,
  EmptyState,
  ErrorState,
  List,
  LoadingState,
  PaneHeaderActions,
  PaneHeaderSlot,
  registerPaneHeader,
  type ActionBarItem,
} from '../ui';
import { pathRef } from '../objects';
import { usePersistentState } from '../lib/persistentState';
import { defineDocViewKind, docViewState, isNonNegFinite, isRatio, roundNonNeg, roundRatio } from '../lib/docViewState';
import { applyElementScroll, readElementScroll } from '../lib/viewScroll';
import { PathBar } from './PathBar';
import { FileIcon } from '../fileIcons';
import { join, normalizeDir } from '../lib/paths';
import { keepPaneZoom, keptPaneZoom, usePaneZoom, zoomStep } from '../zoom';

/** Where a text file's or directory's preview was scrolled to
 * (lib/docViewState.ts); ratio places it again when its height changed
 * (Markdown rendered or not). */
export interface PreviewDocViewState {
  kind: 'preview';
  scrollTop: number;
  scrollLeft?: number;
  ratio?: number;
}

export const previewDocView = defineDocViewKind<PreviewDocViewState>({
  kind: 'preview',
  valid: (o) =>
    isNonNegFinite(o.scrollTop) &&
    (o.scrollLeft === undefined || isNonNegFinite(o.scrollLeft)) &&
    (o.ratio === undefined || isRatio(o.ratio)),
  isDefault: (s) => s.scrollTop <= 0 && (s.scrollLeft ?? 0) <= 0 && (s.ratio ?? 0) <= 0,
  stored: (s) => ({
    kind: 'preview',
    scrollTop: roundNonNeg(s.scrollTop),
    ...(s.scrollLeft !== undefined && s.scrollLeft > 0 ? { scrollLeft: roundNonNeg(s.scrollLeft) } : {}),
    ...(s.ratio !== undefined ? { ratio: roundRatio(s.ratio) } : {}),
  }),
});

/** A folder's entry's key in its listing: its name. */
const entryKey = (e: RemoteStat) => e.name;

export function dirname(p: string) {
  const i = p.lastIndexOf('/');
  return i > 0 ? p.slice(0, i) : '/';
}

/** The text or directory entries previews showed last, by machine and path
 * (at most KEPT_SHOWN), with the ETag the text was read with: a preview
 * shown again (a tab switch draws it afresh) shows them at once and asks
 * whether the file changed (If-None-Match: 304 keeps them), and one shown
 * while its file is gone keeps showing them, as an editor keeps a deleted
 * file's text, rather than an error. */
interface Shown {
  text?: string;
  etag?: string;
  dirEntries?: RemoteStat[];
}
const shownLast = new Map<string, Shown>();
const KEPT_SHOWN = 32;
function keepShown(key: string, shown: Shown) {
  shownLast.delete(key);
  shownLast.set(key, shown);
  for (const k of shownLast.keys()) {
    if (shownLast.size <= KEPT_SHOWN) break;
    shownLast.delete(k);
  }
}

/** Copies, saying that it did or why it could not. */
const copyText = (value: string) => void copyWithFeedback(value);

/** A preview pane as the workspace draws it: what its body says of its
 * header (its file's actions, a PDF's page and zoom: ui/PaneHeaderSlot.tsx)
 * goes into the pane's header (PaneHeader.tsx), which finds it by the pane,
 * so a preview, Quick Look's PDF included, has one row of controls. */
export function PreviewPaneInHeader(props: ComponentProps<typeof PreviewPane>) {
  const [header] = useState(createPaneHeaderStore);
  useLayoutEffect(() => registerPaneHeader(paneHeaderKey(props.m, props.pane), header), [props.m, props.pane, header]);
  return (
    <PaneHeaderSlot.Provider value={header}>
      <PreviewPane {...props} />
    </PaneHeaderSlot.Provider>
  );
}

export function PreviewPane({
  m,
  pane,
  path,
  focused,
  shown = true,
  onActivate,
}: {
  m: string;
  pane: string;
  path: string;
  focused?: boolean;
  shown?: boolean;
  onActivate?(): void;
}) {
  const viewOnly = useStore((s) => s.viewOnly);
  const codeEditor = useService(CodeEditorService);
  const [siblings, setSiblings] = useState<RemoteStat[]>([]);
  const init = shownLast.get(`${m}\n${path}`);
  const [dirEntries, setDirEntries] = useState<RemoteStat[] | undefined>(() => init?.dirEntries);
  const [error, setError] = useState<string>();
  // Read for the first time (nothing shown before): its loading state.
  const [loading, setLoading] = useState(false);
  // A file of bytes, not text: said with what can be done with it.
  const [binary, setBinary] = useState(false);
  const [text, setText] = useState<string | undefined>(() => init?.text);
  // Whether a Markdown file shows rendered: per file, kept in this window.
  const [rendered, setRendered] = usePersistentState('preview.rendered', true, { backing: 'session', scope: `${m}:${path}` });
  const containerRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const mdRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLPreElement>(null);
  const scrollRestoredRef = useRef('');
  const prevRenderedRef = useRef(rendered);
  // In-pane find state for text and Markdown previews.
  const [finding, setFinding] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [regex, setRegex] = useState(false);
  const [focusSeq, setFocusSeq] = useState(0);
  const [selectedMatch, setSelectedMatch] = useState<number | undefined>(undefined);
  const [mdTotal, setMdTotal] = useState(0);
  const mdMarksRef = useRef<HTMLElement[]>([]);
  // Bumped when the file, gone, is there again or the machine reconnects: it is loaded again.
  const [loads, setLoads] = useState(0);
  const machineStatus = useStore((s) => s.machines[m]?.status);
  const prevMachine = useRef({ m, status: machineStatus });
  useEffect(() => {
    const prev = prevMachine.current;
    prevMachine.current = { m, status: machineStatus };
    if (prev.m === m && prev.status !== 'ready' && machineStatus === 'ready') setLoads((n) => n + 1);
  }, [m, machineStatus]);

  const isMedia = mediaExt.test(path);
  // The pane's own zoom (a pinch, zoom.ts): its content's scale in percent,
  // through the window zoom's levels, kept while the pane is open. A PDF
  // zooms in its own viewer instead.
  const isPdf = /\.pdf$/i.test(path);
  const [scale, setScale] = useState(() => keptPaneZoom(m, pane) ?? 100);
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  usePaneZoom(bodyRef, {
    step: (dir) => setScale((s) => zoomStep(s, dir)),
    zoomed: () => scaleRef.current !== 100,
    reset: () => setScale(100),
  });
  useEffect(() => keepPaneZoom(m, pane, scale === 100 ? undefined : scale), [m, pane, scale]);
  useEffect(
    () => () => {
      // Closed: its zoom goes with it.
      const layout = terms.layout(m);
      if (!layout || !L.findLeaf(layout, pane)) keepPaneZoom(m, pane, undefined);
    },
    [m, pane],
  );
  const url = fileUrl(m, path);
  const show = (next: string) => terms.mutate(m, (l) => L.setPreviewPath(l, pane, next));
  const home = useStore((s) => s.machines[m]?.info?.home);
  const isMarkdown = isMarkdownPath(path);
  const base = useMemo(() => ({ m, dir: dirname(path) }), [m, path]);
  const canFindText = text !== undefined;
  const hasScrollableContent = !isMedia && (text !== undefined || dirEntries !== undefined);
  const hasScrollableContentRef = useRef(hasScrollableContent);
  hasScrollableContentRef.current = hasScrollableContent;

  const onBodyScroll = useCallback(() => {
    const el = bodyRef.current;
    if (!el || isMedia || !hasScrollableContent) return;
    const docKey = `${m}\0${pane}\0${path}`;
    if (scrollRestoredRef.current !== docKey) return;
    const snap = readElementScroll(el);
    docViewState.set({ m, pane, path }, { kind: 'preview', scrollTop: snap.scrollTop, scrollLeft: snap.scrollLeft, ratio: snap.ratio });
  }, [m, pane, path, isMedia, hasScrollableContent]);

  // Flush preview scroll position when switching paths or unmounting.
  useEffect(() => {
    const docKey = `${m}\0${pane}\0${path}`;
    return () => {
      const el = bodyRef.current;
      if (!isMedia && el && hasScrollableContentRef.current && scrollRestoredRef.current === docKey) {
        const snap = readElementScroll(el);
        docViewState.set(
          { m, pane, path },
          { kind: 'preview', scrollTop: snap.scrollTop, scrollLeft: snap.scrollLeft, ratio: snap.ratio },
          { flush: true },
        );
      }
    };
  }, [m, pane, path, isMedia]);

  // Restore saved scroll position once non-media preview content mounts (and
  // keep proportional scroll when toggling rendered Markdown <-> raw source).
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (isMedia || !shown || !hasScrollableContent || !el) return;
    const docKey = `${m}\0${pane}\0${path}`;
    const toggledRendered = prevRenderedRef.current !== rendered;
    prevRenderedRef.current = rendered;
    if (scrollRestoredRef.current === docKey && !toggledRendered) return;
    const saved = docViewState.get({ m, pane, path }, previewDocView);
    scrollRestoredRef.current = docKey;
    if (!saved) {
      if (!toggledRendered) {
        el.scrollTop = 0;
        el.scrollLeft = 0;
      }
      return;
    }
    const apply = () => applyElementScroll(el, saved, { preferRatio: toggledRendered });
    apply();
    if (isMarkdown && rendered && el.querySelector('.markdown-plain') && typeof MutationObserver !== 'undefined') {
      const obs = new MutationObserver(() => {
        if (!el.querySelector('.markdown-plain')) {
          obs.disconnect();
          apply();
        }
      });
      obs.observe(el, { childList: true, subtree: true });
      return () => obs.disconnect();
    }
  }, [m, pane, path, isMedia, shown, hasScrollableContent, isMarkdown, rendered]);
  const showRenderedMd = isMarkdown && rendered && canFindText;
  const compiledFind = useMemo(
    () => (finding && findQuery ? compileFindQuery(findQuery, { caseSensitive, wholeWord, regex }) : {}),
    [finding, findQuery, caseSensitive, wholeWord, regex],
  );
  const plainMatches = useMemo(() => {
    if (!finding || !findQuery || !canFindText || showRenderedMd || compiledFind.error) return [];
    return findTextMatches(text, findQuery, { caseSensitive, wholeWord, regex }, 2000);
  }, [finding, findQuery, canFindText, showRenderedMd, compiledFind.error, text, caseSensitive, wholeWord, regex]);
  const findTotal = showRenderedMd ? mdTotal : plainMatches.length;

  useEffect(() => registerPane(m, pane, { focus: () => containerRef.current?.focus() }), [m, pane]);

  // Close text find when switching to a non-text path (image, PDF, directory).
  useEffect(() => {
    if (!canFindText && finding) setFinding(false);
  }, [canFindText, finding]);

  // Highlight matches in rendered Markdown using React-safe text-node anchors.
  useLayoutEffect(() => {
    mdMarksRef.current = [];
    if (!showRenderedMd || !finding || !findQuery || !compiledFind.re || !mdRef.current) {
      setMdTotal(0);
      return;
    }
    const { marks, clear } = highlightDomMatches(mdRef.current, compiledFind.re);
    mdMarksRef.current = marks;
    setMdTotal(marks.length);
    setSelectedMatch(marks.length > 0 ? 0 : undefined);
    return () => {
      mdMarksRef.current = [];
      clear();
    };
  }, [showRenderedMd, finding, findQuery, compiledFind.re, text, path]);

  // Keep selected match index aligned for plain text / source mode.
  useEffect(() => {
    if (showRenderedMd) return;
    if (!finding || !findQuery || plainMatches.length === 0) {
      setSelectedMatch(undefined);
    } else {
      setSelectedMatch(0);
    }
  }, [showRenderedMd, finding, findQuery, plainMatches]);

  // Apply `.current` marker and scroll active match into view.
  useEffect(() => {
    if (!finding || selectedMatch === undefined) return;
    if (showRenderedMd) {
      const marks = mdMarksRef.current;
      marks.forEach((el, i) => el.classList.toggle('current', i === selectedMatch));
      marks[selectedMatch]?.scrollIntoView?.({ block: 'center', inline: 'nearest' });
    } else {
      const active = textRef.current?.querySelector<HTMLElement>('.preview-find-mark.current');
      active?.scrollIntoView?.({ block: 'center', inline: 'nearest' });
    }
  }, [finding, showRenderedMd, selectedMatch, findTotal]);

  const openFind = useCallback(
    (seed?: string) => {
      if (!canFindText) return;
      setFinding(true);
      setFocusSeq((n) => n + 1);
      if (seed !== undefined && seed !== '') setFindQuery(seed);
    },
    [canFindText],
  );

  const stepFind = useCallback(
    (dir: 1 | -1) => {
      if (!canFindText) return;
      if (!finding || !findQuery) {
        openFind();
        return;
      }
      if (findTotal <= 0) return;
      setSelectedMatch((prev) => {
        const start = prev ?? (dir > 0 ? -1 : 0);
        return (((start + dir) % findTotal) + findTotal) % findTotal;
      });
    },
    [canFindText, finding, findQuery, findTotal, openFind],
  );

  const closeFind = useCallback(() => {
    setFinding(false);
    setSelectedMatch(undefined);
    containerRef.current?.focus({ preventScroll: true });
  }, []);

  useFindTarget(
    paneFindKey(m, pane),
    containerRef,
    {
      open: openFind,
      next: () => stepFind(1),
      previous: () => stepFind(-1),
      close: closeFind,
    },
    canFindText && shown,
  );

  // A text file or directory shown is followed (PluginDef.followFile; media
  // follow their own, MediaView): changed and settled, it is read again
  // (a directory: what it holds changed). For media previews, follow the
  // parent directory so newly generated plots/images enter the ← → carousel.
  const follow = useFollowFile();
  useEffect(() => {
    if (isMedia || !shown || !follow) return;
    let seen: string | undefined;
    return follow(m, path, (s) => {
      const v = s.exists ? `${s.size}:${s.mtime}:${s.rev ?? ''}` : 'gone';
      if (seen !== undefined && seen !== v && s.exists) setLoads((n) => n + 1);
      seen = v;
    });
  }, [m, path, isMedia, shown, follow]);
  const mediaDir = isMedia ? dirname(path) : undefined;
  useEffect(() => {
    if (!mediaDir || !shown || !follow) return;
    let seen: string | undefined;
    return follow(m, mediaDir, (s) => {
      const v = s.exists ? `${s.size}:${s.mtime}:${s.rev ?? ''}` : 'gone';
      if (seen !== undefined && seen !== v && s.exists) setLoads((n) => n + 1);
      seen = v;
    });
  }, [m, mediaDir, shown, follow]);

  useEffect(() => {
    if (!shown) return;
    const ac = new AbortController();
    const key = `${m}\n${path}`;
    const last = shownLast.get(key);
    setError(undefined);
    setBinary(false);
    // Hydrate immediately from cached content (if any) without blanking the view.
    setText(last?.text);
    setDirEntries(last?.dirEntries);
    setLoading(!isMedia && !last);
    (async () => {
      // A path without a media extension may be a text file or a directory.
      // Fetch the file first (single round-trip in the common case) and only
      // list as a directory when the hub reports 400 is a directory.
      if (!isMedia) {
        try {
          const headers: Record<string, string> = { Range: 'bytes=0-2097151' };
          if (last?.text !== undefined && last.etag) headers['If-None-Match'] = last.etag;
          const r = await request(url, { headers, cache: 'no-store', signal: ac.signal });
          // Not changed since it was shown.
          if (r.status === 304) return;
          if (!r.ok && plainFailure(r).code === FileCode.IsDir) {
            const d = await listDir(m, path, ac.signal);
            if (ac.signal.aborted) return;
            setText(undefined);
            setDirEntries(d.entries);
            keepShown(key, { dirEntries: d.entries });
            return;
          }
          if (r.status === 404 && last) {
            // Gone since it was shown: what it showed stays.
            if (ac.signal.aborted) return;
            if (last.text !== undefined) setText(last.text);
            else setDirEntries(last.dirEntries);
            return;
          }
          if (!r.ok) throw plainFailure(r);
          const buf = new Uint8Array(await r.arrayBuffer());
          if (buf.subarray(0, 8000).includes(0)) {
            if (ac.signal.aborted) return;
            shownLast.delete(key);
            setText(undefined);
            setDirEntries(undefined);
            setBinary(true);
            return;
          }
          if (ac.signal.aborted) return;
          const next = new TextDecoder().decode(buf);
          setDirEntries(undefined);
          setText(next);
          keepShown(key, { text: next, etag: r.headers.get('ETag') ?? undefined });
        } catch (e) {
          if (!ac.signal.aborted) setError(errorText(e));
        } finally {
          if (!ac.signal.aborted) setLoading(false);
        }
      }
    })();
    // Sibling media navigation (← →) only applies to media files.
    if (isMedia) {
      listDir(m, dirname(path), ac.signal)
        .then((d) => !ac.signal.aborted && setSiblings(d.entries.filter((e) => !e.is_dir && mediaExt.test(e.name))))
        .catch(() => {});
    } else {
      setSiblings([]);
    }
    return () => {
      ac.abort();
    };
  }, [m, path, url, isMedia, loads, shown]);

  const index = useMemo(() => siblings.findIndex((s) => dirname(path) + '/' + s.name === path), [siblings, path]);
  const go = (step: number) => {
    if (index < 0 || siblings.length < 2) return;
    const next = siblings[(index + step + siblings.length) % siblings.length];
    show(dirname(path) + '/' + next.name);
  };

  const activate = () => {
    if (!shown || focused) return;
    if (onActivate) onActivate();
    else terms.mutate(m, (l) => L.focusPane(l, pane));
  };

  const onBodyContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('.find-bar')) return;
    const rawSel = selectionWithin(e.currentTarget)?.text ?? '';
    const seed = singleLineSeedWithin(e.currentTarget);
    const entries: MenuEntry[] = [];
    if (rawSel) entries.push({ label: t('surface.copy'), icon: <Copy />, run: () => copyText(rawSel) });
    if (canFindText) entries.push({ label: t('preview.find'), hint: keyHint('find.open'), icon: <Search />, run: () => openFind(seed) });
    entries.push('sep', ...fileItems());
    openMenu(e, entries);
  };

  /** What a path offers in its menus: plugin file actions (e.g. Open in VS
   * Code), Copy Path, Download. */
  const itemsOf = (p: string, isDir: boolean): MenuEntry[] => [
    ...(!viewOnly ? pluginMenuEntries(pathRef(m, p, isDir), { line: 1, from: pane, includeMedia: true }) : []),
    { label: t('preview.copyPath'), icon: <Copy />, run: () => copyText(p) },
    ...(canDownload(m) ? [{ label: t('preview.download'), icon: <Download />, run: () => void startDownload(m, [p]) }] : []),
  ];
  /** What the shown file offers in its menus. */
  const fileItems = (): MenuEntry[] => itemsOf(path, dirEntries !== undefined);

  // The header's items (one row, the pane's: PaneHeaderSlot): stepping
  // through the media of the folder, the Markdown view, then Download and
  // Open in VS Code, which the pane's "⋯" offers too and fold first. Its
  // place among the media of the folder is its state, beside the title.
  const stepping = siblings.length > 1 && index >= 0;
  const headerItems: ActionBarItem[] = [];
  if (stepping) {
    headerItems.push(
      { id: 'preview.previous', label: t('preview.previous'), icon: ArrowLeft, shortcut: '←', priority: 30, onPress: () => go(-1) },
      { id: 'preview.next', label: t('preview.next'), icon: ArrowRight, shortcut: '→', priority: 30, onPress: () => go(1) },
    );
  }
  if (isMarkdown && text !== undefined) {
    headerItems.push({
      id: 'preview.view',
      label: rendered ? t('preview.source') : t('preview.rendered'),
      icon: rendered ? CodeIcon : Eye,
      priority: 40,
      onPress: () => setRendered(!rendered),
    });
  }
  if (canDownload(m)) {
    headerItems.push({
      id: 'preview.download',
      label: t('preview.download'),
      icon: Download,
      priority: 10,
      inMenu: true,
      onPress: () => void startDownload(m, [path]),
    });
  }
  if (!viewOnly && codeEditor) {
    headerItems.push({
      id: 'preview.openInCode',
      label: codeEditor.openLabel,
      icon: createElement(codeEditor.icon),
      priority: 5,
      inMenu: true,
      onPress: () => void codeEditor.openFile(m, path, { line: 1, from: pane }),
    });
  }
  const position = stepping ? (
    <span className="preview-position">
      {index + 1}/{siblings.length}
    </span>
  ) : undefined;

  const renderPlainHighlighted = () => {
    if (text === undefined) return null;
    const parts: React.ReactNode[] = [];
    let cursor = 0;
    plainMatches.forEach((hit, i) => {
      if (hit.start > cursor) parts.push(text.slice(cursor, hit.start));
      parts.push(
        <mark key={i} className={`preview-find-mark${i === selectedMatch ? ' current' : ''}`}>
          {text.slice(hit.start, hit.end)}
        </mark>,
      );
      cursor = hit.end;
    });
    if (cursor < text.length) parts.push(text.slice(cursor));
    return (
      <pre className="text-preview" ref={textRef}>
        <code>
          {parts.map((part, i) => (
            <Fragment key={i}>{part}</Fragment>
          ))}
        </code>
      </pre>
    );
  };

  return (
    <div
      className="preview"
      ref={containerRef}
      tabIndex={-1}
      onMouseDownCapture={activate}
      onFocusCapture={activate}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft') go(-1);
        if (e.key === 'ArrowRight') go(1);
      }}
    >
      <FileBack m={m} path={path} onBack={() => setLoads((n) => n + 1)} />
      <PaneHeaderActions config={{ status: position, actions: headerItems, order: 1 }} label={t('pane.actions')} />
      {finding && canFindText && (
        <PaneFindBar
          className="preview-find-bar"
          query={findQuery}
          onQueryChange={setFindQuery}
          total={findTotal}
          selected={selectedMatch}
          focusSeq={focusSeq}
          caseSensitive={caseSensitive}
          onToggleCaseSensitive={() => setCaseSensitive((v) => !v)}
          wholeWord={wholeWord}
          onToggleWholeWord={() => setWholeWord((v) => !v)}
          regex={regex}
          onToggleRegex={() => setRegex((v) => !v)}
          invalid={!!compiledFind.error}
          label={t('preview.find')}
          onPrevious={() => stepFind(-1)}
          onNext={() => stepFind(1)}
          onClose={closeFind}
        />
      )}
      <div
        className="preview-body"
        ref={bodyRef}
        style={scale === 100 || isPdf ? undefined : { zoom: scale / 100 }}
        {...(!isMedia || error ? selectScope : undefined)}
        onScroll={onBodyScroll}
        onContextMenu={onBodyContextMenu}
      >
        {loading && !error && text === undefined && !dirEntries && <LoadingState>{t('preview.loading')}</LoadingState>}
        {error && (
          <div className="preview-note">
            <ErrorState onRetry={() => setLoads((n) => n + 1)}>{error}</ErrorState>
          </div>
        )}
        {binary && (
          <div className="preview-note" data-preview-binary="">
            <EmptyState
              icon={<FileQuestion />}
              action={canDownload(m) ? { label: t('preview.download'), onPress: () => void startDownload(m, [path]) } : undefined}
              secondary={
                !viewOnly && codeEditor
                  ? { label: codeEditor.openLabel, onPress: () => void codeEditor.openFile(m, path, { line: 1, from: pane }) }
                  : undefined
              }
            >
              {t('preview.binary')}
            </EmptyState>
          </div>
        )}
        {isMedia && <MediaView m={m} path={path} pane={pane} shown={shown} menu={fileItems} />}
        {text !== undefined &&
          (isMarkdown && rendered ? (
            <div className="markdown-preview" ref={mdRef} key={`${path}:md:${text.length}`}>
              <Markdown text={text} variant="document" base={base} onOpenPath={show} />
            </div>
          ) : finding && plainMatches.length > 0 ? (
            renderPlainHighlighted()
          ) : (
            <Code className="text-preview" text={text} lang={languageOf(path, text.split('\n', 1)[0])} />
          ))}
        {dirEntries && (
          <div className="dir-list">
            <List<RemoteStat>
              label={t('preview.folderList', { path })}
              items={dirEntries}
              getKey={entryKey}
              textValue={entryKey}
              refOf={(e) => pathRef(m, join(normalizeDir(path), e.name), e.is_dir)}
              onAction={(_key, e) => show(join(normalizeDir(path), e.name))}
              rowMenu={(tg) => (tg.items[0] ? itemsOf(join(normalizeDir(path), tg.items[0].name), tg.items[0].is_dir) : [])}
              header={<PathBar path={path} home={home} onGo={show} />}
              empty={t('preview.emptyFolder')}
              renderRow={(e) => (
                <>
                  <FileIcon name={e.name} kind={e.is_dir ? 'dir' : 'file'} />
                  <span className="ellipsis dir-entry-name">{e.name}</span>
                  <span className="dir-entry-size">{e.is_dir ? '' : formatSize(e.size)}</span>
                </>
              )}
            />
          </div>
        )}
      </div>
    </div>
  );
}

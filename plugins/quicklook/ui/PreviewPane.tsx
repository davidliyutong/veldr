// The body of a preview pane (core/layout.ts PreviewLeaf): a text file or
// directory of the pane's machine, or its media (MediaView.tsx) with the
// media beside it in its directory one step away (← →). Stepping or
// entering a directory shows that path in the same pane.

import { useFileGeneration } from '@host/mediaCache';
import { lastShown, keepShown, beginRead } from './cache';
import type { PreviewPaneProps } from '@host/previewView';
import './preview.css';
import { createElement, Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from 'react';
import { ArrowLeft, ArrowRight, Code as CodeIcon, Copy, Download, Eye, FileQuestion, Search } from 'lucide-react';
import { useStore } from '@host/windowState';
import { terms } from '@host/terminals';
import { actions, usePaneNavHistory } from '@host/workspace';
import { registerPane } from '@workspace/terminal/panes';
import * as L from '@host/layout';
import { errorText, plainFailure, request } from '@host/http';
import { FileCode, fileUrl, formatSize, listDir, type RemoteStat } from '@host/files';
import { mediaExt } from '@workspace/terminal/links';
import { openMenu, type MenuEntry } from '@workspace/ui/contextMenu';
import { canDownload, startDownload } from '@host/transfers';
import { t } from '@host/i18n';
import { keyHint } from '@host/keymap';
import { selectionWithin, singleLineSeedWithin } from '@host/selectionActions';
import { selectScope } from '@workspace/session-views/selectionScope';
import { CodeEditorService, useService } from '@host/services';
import { pluginMenuEntries } from '@host/registry';
import { Code } from '@workspace/session-views/highlight/Code';
import { languageOf } from '@workspace/session-views/highlight/languages';
import { isMarkdownPath } from '@workspace/session-views/markdown/links';
import { Markdown } from '@workspace/session-views/markdown/Markdown';
import { PaneFindBar } from '@host/findBar';
import { useDocumentFind } from '@host/documentFind';
import { MediaView } from '@host/media';
import { FileBack, paneHeaderKey, useFollowFile } from '@host/pluginPane';
import { copyWithFeedback } from '@workspace/ui/toast';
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
} from '@workspace/ui';
import { pathRef } from '@workspace/ui/objects';
import { usePersistentState } from '@workspace/ui/persistentState';
import { defineDocViewKind, docViewState, isNonNegFinite, isRatio, roundNonNeg, roundRatio } from '@host/docViewState';
import { applyElementScroll, readElementScroll } from '@host/viewScroll';
import { PathBar } from '@host/pathBar';
import { FileIcon } from '@workspace/session-views/fileIcons';
import { join, normalizeDir } from '@host/paths';
import { keepPaneZoom, keptPaneZoom, usePaneZoom, zoomStep } from '@host/zoom';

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

export function PreviewPane(props: PreviewPaneProps) {
  const generation = useFileGeneration(props.m);
  return <PreviewContent key={generation} {...props} generation={generation} />;
}
function PreviewContent({ generation, m, pane, path, focused, shown = true, onActivate }: PreviewPaneProps & { generation: number }) {
  const codeEditor = useService(CodeEditorService);
  const [siblings, setSiblings] = useState<RemoteStat[]>([]);
  const init = lastShown(`${m}\n${path}`, generation);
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
    percent: () => scaleRef.current,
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
  const { canBack, canForward } = usePaneNavHistory(m, pane, path);
  const home = useStore((s) => s.machines[m]?.info?.home);
  const isMarkdown = isMarkdownPath(path);
  const base = useMemo(() => ({ m, dir: dirname(path), home }), [m, path, home]);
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
  const {
    bar,
    open: openFind,
    plainMatches,
    selected: selectedMatch,
  } = useDocumentFind({
    m,
    pane,
    path,
    shown,
    text,
    scope: containerRef,
    focus: containerRef,
    rendered: showRenderedMd ? mdRef : undefined,
    plain: textRef,
  });
  useEffect(() => registerPane(m, pane, { focus: () => containerRef.current?.focus() }), [m, pane]);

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
    const ac = beginRead(m, generation);
    if (!ac) return;
    const key = `${m}\n${path}`;
    const last = lastShown(key, generation);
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
          if (ac.signal.aborted) return;
          // Not changed since it was shown.
          if (r.status === 304) return;
          if (!r.ok && plainFailure(r).code === FileCode.IsDir) {
            const d = await listDir(m, path, ac.signal);
            if (ac.signal.aborted) return;
            setText(undefined);
            setDirEntries(d.entries);
            keepShown(key, { machine: m, generation, dirEntries: d.entries });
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
            keepShown(key);
            setText(undefined);
            setDirEntries(undefined);
            setBinary(true);
            return;
          }
          if (ac.signal.aborted) return;
          const next = new TextDecoder().decode(buf);
          setDirEntries(undefined);
          setText(next);
          keepShown(key, { machine: m, generation, text: next, etag: r.headers.get('ETag') ?? undefined });
        } catch (e) {
          if (!ac.signal.aborted) setError(errorText(e));
        } finally {
          if (!ac.signal.aborted) setLoading(false);
        }
      }
    })();
    // Sibling media navigation (← →) only applies to media files.
    setSiblings([]);
    if (isMedia) {
      listDir(m, dirname(path), ac.signal)
        .then((d) => !ac.signal.aborted && setSiblings(d.entries.filter((e) => !e.is_dir && mediaExt.test(e.name))))
        .catch(() => {});
    }
    return ac.release;
  }, [m, path, url, isMedia, loads, shown, generation]);

  const index = useMemo(() => siblings.findIndex((s) => dirname(path) + '/' + s.name === path), [siblings, path]);
  const go = (step: number) => {
    if (index < 0 || siblings.length < 2) return;
    const next = siblings[(index + step + siblings.length) % siblings.length];
    show(dirname(path) + '/' + next.name);
  };

  const activate = () => {
    if (!shown || focused) return;
    if (onActivate) onActivate();
    else terms.navigate(m, { pane });
  };

  const onBodyContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('.find-bar')) return;
    const rawSel = selectionWithin(e.currentTarget)?.text ?? '';
    const seed = singleLineSeedWithin(e.currentTarget);
    const entries: MenuEntry[] = [];
    if (rawSel) entries.push({ label: t('surface.copy'), icon: <Copy />, run: () => copyText(rawSel) });
    if (canFindText) entries.push({ label: t('quicklook.find'), hint: keyHint('find.open'), icon: <Search />, run: () => openFind(seed) });
    entries.push('sep', ...fileItems());
    openMenu(e, entries);
  };

  /** What a path offers in its menus: plugin file actions (e.g. Open in VS
   * Code), Copy Path, Download. */
  const itemsOf = (p: string, isDir: boolean): MenuEntry[] => [
    ...pluginMenuEntries(pathRef(m, p, isDir), { line: 1, from: pane, includeMedia: true }),
    { label: t('quicklook.copyPath'), icon: <Copy />, run: () => copyText(p) },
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
  if (canBack || canForward) {
    headerItems.push(
      {
        id: 'preview.back',
        label: t('quicklook.nav.back'),
        icon: ArrowLeft,
        command: 'pane.back',
        priority: 45,
        disabledReason: canBack ? undefined : { text: t('quicklook.nav.noBack') },
        onPress: () => actions.goPaneInPane(m, pane, -1),
      },
      {
        id: 'preview.forward',
        label: t('quicklook.nav.forward'),
        icon: ArrowRight,
        command: 'pane.forward',
        priority: 45,
        disabledReason: canForward ? undefined : { text: t('quicklook.nav.noForward') },
        onPress: () => actions.goPaneInPane(m, pane, 1),
      },
    );
  }
  if (stepping) {
    headerItems.push(
      { id: 'preview.previous', label: t('quicklook.previous'), icon: ArrowLeft, shortcut: '←', priority: 30, onPress: () => go(-1) },
      { id: 'preview.next', label: t('quicklook.next'), icon: ArrowRight, shortcut: '→', priority: 30, onPress: () => go(1) },
    );
  }
  if (isMarkdown && text !== undefined) {
    headerItems.push({
      id: 'preview.view',
      label: rendered ? t('preview.source') : t('quicklook.rendered'),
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
  if (codeEditor) {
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
      {bar && <PaneFindBar {...bar} className="preview-find-bar" label={t('quicklook.find')} />}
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
            <ErrorState
              onRetry={() => setLoads((n) => n + 1)}
              action={
                canBack
                  ? { label: t('quicklook.nav.back'), onPress: () => actions.goPaneInPane(m, pane, -1), 'data-action': 'back' }
                  : undefined
              }
            >
              {error}
            </ErrorState>
          </div>
        )}
        {binary && (
          <div className="preview-note" data-preview-binary="">
            <EmptyState
              icon={<FileQuestion />}
              action={canDownload(m) ? { label: t('preview.download'), onPress: () => void startDownload(m, [path]) } : undefined}
              secondary={
                codeEditor
                  ? { label: codeEditor.openLabel, onPress: () => void codeEditor.openFile(m, path, { line: 1, from: pane }) }
                  : undefined
              }
            >
              {t('quicklook.binary')}
            </EmptyState>
          </div>
        )}
        {isMedia && (
          <MediaView
            m={m}
            path={path}
            pane={pane}
            shown={shown}
            menu={fileItems}
            errorAction={
              canBack
                ? { label: t('quicklook.nav.back'), onPress: () => actions.goPaneInPane(m, pane, -1), 'data-action': 'back' }
                : undefined
            }
          />
        )}
        {text !== undefined &&
          (isMarkdown && rendered ? (
            <div className="markdown-preview" ref={mdRef} key={`${path}:md:${text.length}`}>
              <Markdown text={text} variant="document" base={base} onOpenPath={show} />
            </div>
          ) : bar && plainMatches.length > 0 ? (
            renderPlainHighlighted()
          ) : (
            <Code className="text-preview" text={text} lang={languageOf(path, text.split('\n', 1)[0])} />
          ))}
        {dirEntries && (
          <div className="dir-list">
            <List<RemoteStat>
              label={t('quicklook.folderList', { path })}
              items={dirEntries}
              getKey={entryKey}
              textValue={entryKey}
              refOf={(e) => pathRef(m, join(normalizeDir(path), e.name), e.is_dir)}
              onAction={(_key, e) => show(join(normalizeDir(path), e.name))}
              rowMenu={(tg) => (tg.items[0] ? itemsOf(join(normalizeDir(path), tg.items[0].name), tg.items[0].is_dir) : [])}
              header={<PathBar path={path} home={home} onGo={show} />}
              empty={t('quicklook.emptyFolder')}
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

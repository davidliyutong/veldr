// Markdown preview/split/source mode state, persistence, and bidirectional
// editor <-> preview scroll synchronization for EditorPane.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import {
  createPreviewScrollSync,
  DEFAULT_SYNC_LOCK_MS,
  getEditorTopLine,
  lineToPreviewScrollTop,
  previewScrollTopToLine,
  setEditorTopLine,
  type PreviewScrollSync,
} from '@workspace/session-views/editor/scrollSync';
import type { EditorPreview } from '@host/preview';
import type { CodeEditor } from '@host/editor';
import { defaultMdMode, keepMarkdownState, keptMarkdownState, nowMs, type EditorInstance, type PendingMdSync } from './model';
import type { MarkdownMode } from './viewState';

export interface UseMarkdownStateOptions {
  m: string;
  pane: string;
  path: string;
  provider?: EditorPreview;
  hasLineTarget: boolean;
  initialHasKept: boolean;
  edRef: RefObject<EditorInstance | undefined>;
  previewRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<string>;
  setContent: (text: string) => void;
}

/** Manages Markdown view mode (preview/split/source), scroll-anchor refs,
 * persistence across pane switches, and mode-switch helpers. */
export function useMarkdownState({
  m,
  pane,
  path,
  provider,
  hasLineTarget,
  initialHasKept,
  edRef,
  previewRef,
  contentRef,
  setContent,
}: UseMarkdownStateOptions) {
  const isMarkdown = !!provider;
  const [mdMode, setMdMode] = useState<MarkdownMode>(() =>
    isMarkdown ? defaultMdMode(m, pane, path, hasLineTarget, initialHasKept) : 'source',
  );
  const mdModeRef = useRef(mdMode);
  /** The mode PREVIEW_KEY goes back to from the preview: the last one with
   * the source shown. */
  const editModeRef = useRef<MarkdownMode>(mdMode === 'preview' ? 'source' : mdMode);
  const hasLineTargetRef = useRef(hasLineTarget);
  const previewScrollTopRef = useRef(0);
  const mdTopLineRef = useRef(1);
  const mdSyncRef = useRef<PreviewScrollSync | undefined>(undefined);
  const pendingMdSyncRef = useRef<PendingMdSync | undefined>(undefined);
  const suppressPreviewUntilRef = useRef(0);
  const suppressSourceUntilRef = useRef(0);

  useLayoutEffect(() => {
    mdModeRef.current = mdMode;
    if (mdMode !== 'preview') editModeRef.current = mdMode;
    hasLineTargetRef.current = hasLineTarget;
  });

  const totalSourceLines = useCallback(
    () => Math.max(1, edRef.current?.editor.getModel?.()?.getLineCount?.() ?? contentRef.current.split('\n').length),
    [edRef, contentRef],
  );

  const persistMd = useCallback(
    (mode: MarkdownMode, flush = false) => {
      if (!isMarkdown) return;
      const scrollTop = edRef.current?.editor.getScrollTop?.();
      const prevTop = previewRef.current ? previewRef.current.scrollTop : previewScrollTopRef.current;
      keepMarkdownState(
        m,
        pane,
        path,
        {
          mode,
          topLine: mdTopLineRef.current,
          ...(typeof scrollTop === 'number' && Number.isFinite(scrollTop) && scrollTop >= 0 ? { scrollTop } : {}),
          ...(Number.isFinite(prevTop) && prevTop >= 0 ? { previewScrollTop: prevTop } : {}),
        },
        flush,
      );
    },
    [isMarkdown, m, pane, path, edRef, previewRef],
  );

  const initForFile = useCallback((fileM: string, filePane: string, filePath: string, fileIsMd: boolean, hasKept: boolean) => {
    pendingMdSyncRef.current = undefined;
    const savedMd = fileIsMd ? keptMarkdownState(fileM, filePane, filePath) : undefined;
    previewScrollTopRef.current = savedMd?.previewScrollTop ?? 0;
    mdTopLineRef.current = savedMd?.topLine ?? 1;
    const lineTarget = hasLineTargetRef.current;
    if (savedMd && !lineTarget) {
      pendingMdSyncRef.current = {
        preview: true,
        source: true,
        line: savedMd.topLine,
        fallbackPreviewScrollTop: savedMd.previewScrollTop,
        fallbackSourceScrollTop: savedMd.scrollTop,
      };
    }
    const nextMdMode = fileIsMd ? defaultMdMode(fileM, filePane, filePath, lineTarget, hasKept) : 'source';
    setMdMode(nextMdMode);
    mdModeRef.current = nextMdMode;
    if (nextMdMode !== 'preview') editModeRef.current = nextMdMode;
  }, []);

  const flushOnCleanup = useCallback(
    (fileM: string, filePane: string, filePath: string, fileIsMd: boolean) => {
      if (!fileIsMd) return;
      const prevEl = previewRef.current;
      if (mdModeRef.current === 'preview' && prevEl && prevEl.scrollHeight > prevEl.clientHeight) {
        const anchors = provider?.anchors(prevEl) ?? [];
        mdTopLineRef.current = previewScrollTopToLine(
          prevEl.scrollTop,
          anchors,
          totalSourceLines(),
          prevEl.scrollHeight,
          prevEl.clientHeight,
        );
      } else if (mdModeRef.current !== 'preview' && edRef.current) {
        mdTopLineRef.current = getEditorTopLine(edRef.current.editor);
      }
      const scrollTop = edRef.current?.editor.getScrollTop?.();
      const prevTop = prevEl ? prevEl.scrollTop : previewScrollTopRef.current;
      keepMarkdownState(
        fileM,
        filePane,
        filePath,
        {
          mode: mdModeRef.current,
          topLine: mdTopLineRef.current,
          ...(typeof scrollTop === 'number' && Number.isFinite(scrollTop) && scrollTop >= 0 ? { scrollTop } : {}),
          ...(Number.isFinite(prevTop) && prevTop >= 0 ? { previewScrollTop: prevTop } : {}),
        },
        true,
      );
    },
    [provider, edRef, previewRef, totalSourceLines],
  );

  const applySourceSync = useCallback((editor: CodeEditor) => {
    const req = pendingMdSyncRef.current;
    if (!req?.source) return;
    req.source = false;
    if (!req.preview) pendingMdSyncRef.current = undefined;
    suppressSourceUntilRef.current = nowMs() + DEFAULT_SYNC_LOCK_MS;
    if (mdSyncRef.current) {
      mdSyncRef.current.syncSourceToLine(req.line);
    } else if (req.line > 1) {
      setEditorTopLine(editor, req.line);
    } else if (req.fallbackSourceScrollTop && req.fallbackSourceScrollTop > 0) {
      editor.setScrollTop?.(req.fallbackSourceScrollTop);
    }
  }, []);

  const switchMdMode = useCallback(
    (next: MarkdownMode) => {
      const curMode = mdModeRef.current;
      if (curMode !== next) {
        if (curMode === 'preview' && previewRef.current) {
          const el = previewRef.current;
          if (el.scrollHeight > el.clientHeight) {
            const anchors = provider?.anchors(el) ?? [];
            mdTopLineRef.current = previewScrollTopToLine(el.scrollTop, anchors, totalSourceLines(), el.scrollHeight, el.clientHeight);
          }
        } else if (edRef.current) {
          mdTopLineRef.current = getEditorTopLine(edRef.current.editor);
        }
        pendingMdSyncRef.current = {
          preview: next !== 'source',
          source: next !== 'preview',
          line: mdTopLineRef.current,
        };
        persistMd(next, false);
      }
      if (edRef.current) setContent(edRef.current.editor.getValue());
      mdModeRef.current = next;
      if (next !== 'preview') editModeRef.current = next;
      setMdMode(next);
    },
    [provider, edRef, persistMd, previewRef, setContent, totalSourceLines],
  );

  /** PREVIEW_KEY: the preview, or back from it to the source as it was shown. */
  const togglePreview = useCallback(() => switchMdMode(mdModeRef.current === 'preview' ? editModeRef.current : 'preview'), [switchMdMode]);
  const togglePreviewRef = useRef(togglePreview);
  useLayoutEffect(() => {
    togglePreviewRef.current = togglePreview;
  });

  const handlePreviewScroll = useCallback(
    (el: HTMLDivElement) => {
      previewScrollTopRef.current = el.scrollTop;
      if (mdModeRef.current !== 'preview') return;
      if (nowMs() < suppressPreviewUntilRef.current) return;
      if (el.scrollHeight > el.clientHeight) {
        const anchors = provider?.anchors(el) ?? [];
        mdTopLineRef.current = previewScrollTopToLine(el.scrollTop, anchors, totalSourceLines(), el.scrollHeight, el.clientHeight);
      }
      persistMd('preview', false);
    },
    [provider, persistMd, totalSourceLines],
  );

  return {
    mdMode,
    setMdMode,
    mdModeRef,
    previewScrollTopRef,
    mdTopLineRef,
    mdSyncRef,
    pendingMdSyncRef,
    suppressPreviewUntilRef,
    suppressSourceUntilRef,
    totalSourceLines,
    persistMd,
    initForFile,
    flushOnCleanup,
    applySourceSync,
    switchMdMode,
    togglePreview,
    togglePreviewRef,
    handlePreviewScroll,
  };
}

export interface UseMarkdownScrollEffectsOptions {
  m: string;
  pane: string;
  path: string;
  provider?: EditorPreview;
  mdMode: MarkdownMode;
  showPreview: boolean;
  isTextReady: boolean;
  paneShown: boolean;
  editorTick: number;
  edRef: RefObject<EditorInstance | undefined>;
  previewRef: RefObject<HTMLDivElement | null>;
  previewScrollTopRef: RefObject<number>;
  mdTopLineRef: RefObject<number>;
  mdSyncRef: RefObject<PreviewScrollSync | undefined>;
  pendingMdSyncRef: RefObject<PendingMdSync | undefined>;
  suppressPreviewUntilRef: RefObject<number>;
  suppressSourceUntilRef: RefObject<number>;
  totalSourceLines: () => number;
  persistMd: (mode: MarkdownMode, flush?: boolean) => void;
}

/** Restores preview scroll position on mode switches/reopen and wires
 * bidirectional split-mode scroll synchronization. */
export function useMarkdownScrollEffects({
  m,
  pane,
  path,
  provider,
  mdMode,
  showPreview,
  isTextReady,
  paneShown,
  editorTick,
  edRef,
  previewRef,
  previewScrollTopRef,
  mdTopLineRef,
  mdSyncRef,
  pendingMdSyncRef,
  suppressPreviewUntilRef,
  suppressSourceUntilRef,
  totalSourceLines,
  persistMd,
}: UseMarkdownScrollEffectsOptions) {
  const isMarkdown = !!provider;
  // Restore Markdown preview scroll position / topLine anchor when switching
  // modes (`source <-> preview <-> split`) or reopening a saved document.
  useLayoutEffect(() => {
    if (!showPreview || !paneShown || !previewRef.current) return;
    const el = previewRef.current;
    const apply = (): boolean => {
      const req = pendingMdSyncRef.current;
      if (!req?.preview) {
        suppressPreviewUntilRef.current = nowMs() + DEFAULT_SYNC_LOCK_MS;
        el.scrollTop = previewScrollTopRef.current;
        return true;
      }
      if (!provider?.ready(el)) return false;
      const anchors = provider?.anchors(el) ?? [];
      const totalLines = totalSourceLines();
      let targetTop: number;
      if (el.scrollHeight > el.clientHeight && (anchors.length > 0 || req.line > 1)) {
        targetTop = lineToPreviewScrollTop(req.line, anchors, totalLines, el.scrollHeight, el.clientHeight);
      } else if (req.fallbackPreviewScrollTop !== undefined) {
        targetTop = req.fallbackPreviewScrollTop;
      } else {
        targetTop = previewScrollTopRef.current;
      }
      suppressPreviewUntilRef.current = nowMs() + DEFAULT_SYNC_LOCK_MS;
      el.scrollTop = targetTop;
      previewScrollTopRef.current = el.scrollTop;
      req.preview = false;
      if (!req.source) pendingMdSyncRef.current = undefined;
      return true;
    };
    if (apply() || typeof MutationObserver === 'undefined') return;
    const obs = new MutationObserver(() => {
      if (apply()) obs.disconnect();
    });
    obs.observe(el, { childList: true, subtree: true });
    return () => obs.disconnect();
  }, [
    provider,
    showPreview,
    paneShown,
    mdMode,
    isTextReady,
    m,
    pane,
    path,
    previewRef,
    pendingMdSyncRef,
    previewScrollTopRef,
    suppressPreviewUntilRef,
    totalSourceLines,
  ]);

  // Bidirectional Markdown editor <-> preview scroll sync in split mode,
  // plus source-mode topLine tracking for mode-switch and Tier 2 persistence.
  useEffect(() => {
    if (!isMarkdown || !isTextReady || !paneShown) return;
    const editor = edRef.current?.editor;
    if (mdMode === 'split' && editor && previewRef.current) {
      const previewEl = previewRef.current;
      const sync = createPreviewScrollSync(
        {
          getSourceTopLine: () => getEditorTopLine(editor),
          setSourceTopLine: (line) => setEditorTopLine(editor, line),
          getTotalLines: () => totalSourceLines(),
          getPreviewMetrics: () => ({
            scrollTop: previewEl.scrollTop,
            scrollHeight: previewEl.scrollHeight,
            clientHeight: previewEl.clientHeight,
          }),
          setPreviewScrollTop: (top) => {
            previewEl.scrollTop = top;
            previewScrollTopRef.current = previewEl.scrollTop;
          },
          getAnchors: () => provider?.anchors(previewEl) ?? [],
        },
        {
          onSync: (_driver, line) => {
            mdTopLineRef.current = line;
            persistMd('split', false);
          },
        },
      );
      mdSyncRef.current = sync;
      const edSub = editor.onDidScrollChange?.((e) => {
        if (!e.scrollTopChanged) return;
        if (nowMs() < suppressSourceUntilRef.current) return;
        sync.onSourceScroll();
      });
      const onPreviewScroll = () => {
        previewScrollTopRef.current = previewEl.scrollTop;
        if (nowMs() < suppressPreviewUntilRef.current) return;
        sync.onPreviewScroll();
      };
      previewEl.addEventListener('scroll', onPreviewScroll, { passive: true });
      return () => {
        edSub?.dispose();
        previewEl.removeEventListener('scroll', onPreviewScroll);
        sync.dispose();
        if (mdSyncRef.current === sync) mdSyncRef.current = undefined;
      };
    }
    if (mdMode === 'source' && editor) {
      const edSub = editor.onDidScrollChange?.((e) => {
        if (!e.scrollTopChanged) return;
        if (nowMs() < suppressSourceUntilRef.current) return;
        mdTopLineRef.current = getEditorTopLine(editor);
        persistMd('source', false);
      });
      return () => edSub?.dispose();
    }
  }, [
    provider,
    isMarkdown,
    mdMode,
    isTextReady,
    paneShown,
    editorTick,
    m,
    pane,
    path,
    edRef,
    previewRef,
    mdSyncRef,
    mdTopLineRef,
    previewScrollTopRef,
    suppressPreviewUntilRef,
    suppressSourceUntilRef,
    totalSourceLines,
    persistMd,
  ]);
}

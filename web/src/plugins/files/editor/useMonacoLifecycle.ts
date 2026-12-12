// Lazy Monaco editor lifecycle, view-state restoration, line/range reveal
// decorations, option updates, and keyboard focus management for EditorPane.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { APP_SLUG } from '../../../brand';
import { restoreEols, type MixedLineEndings } from '../../../eol';
import { t } from '../../../i18n';
import { docViewState } from '../../../lib/docViewState';
import { useStore } from '../../../state/store';
import { keepEdit } from '../../../unsaved';
import type { PaneViewProps } from '../../api';
import { createEditor, setLanguage, type CodeEditor, type EditorViewState, type Monaco, type TextModel } from '../../monaco';
import { addEditorMenuItems } from '../../monacoMenu';
import type { saveHandlers } from '../../saveKey';
import { errorText, filesApi } from '../api';
import { noteFile } from '../gone';
import { movedTo } from '../moved';
import { openFileMenu } from '../ops';
import {
  applyText,
  BOM,
  dropViewState,
  keepViewState,
  paneGone,
  readLiveCodeState,
  revealAt,
  setWordWrap,
  takeViewState,
  type EditorInstance,
  type EditorStatus,
  type KeptText,
  type Version,
} from './model';
import { codeDocView, type CodeDocViewState, type MarkdownMode } from './viewState';

export interface UseMonacoLifecycleOptions {
  m: string;
  pane: string;
  path: string;
  view: PaneViewProps['view'];
  currentKey: string;
  loadedKey: string | null;
  statusKind: EditorStatus['kind'];
  isTextReady: boolean;
  isMarkdown: boolean;
  mdMode: MarkdownMode;
  setMdMode: (mode: MarkdownMode) => void;
  showEditor: boolean;
  paneShown: boolean;
  focused: boolean;
  locked: boolean;
  wordWrap: boolean;
  hasLineTarget: boolean;
  rootRef: RefObject<HTMLDivElement | null>;
  hostRef: RefObject<HTMLDivElement | null>;
  edRef: RefObject<EditorInstance | undefined>;
  editorCleanupRef: RefObject<(() => void) | undefined>;
  versionRef: RefObject<Version | undefined>;
  savedAtRef: RefObject<number>;
  rawRef: RefObject<string>;
  shownRef: RefObject<TextModel | undefined>;
  pendingKeptRef: RefObject<KeptText | undefined>;
  loadKeyRef: RefObject<string>;
  eolModeRef: RefObject<MixedLineEndings>;
  paneShownRef: RefObject<boolean>;
  pendingViewStateRef: RefObject<EditorViewState | undefined>;
  pendingCodeFallbackRef: RefObject<CodeDocViewState | undefined>;
  togglePreviewRef: RefObject<() => void>;
  saveKeys: ReturnType<typeof saveHandlers>;
  applySourceSync: (editor: CodeEditor) => void;
  setStatus: (status: EditorStatus) => void;
  setDirty: (dirty: boolean) => void;
  setContent: (text: string) => void;
}

export function useMonacoLifecycle({
  m,
  pane,
  path,
  view,
  currentKey,
  loadedKey,
  statusKind,
  isTextReady,
  isMarkdown,
  mdMode,
  setMdMode,
  showEditor,
  paneShown,
  focused,
  locked,
  wordWrap,
  hasLineTarget,
  rootRef,
  hostRef,
  edRef,
  editorCleanupRef,
  versionRef,
  savedAtRef,
  rawRef,
  shownRef,
  pendingKeptRef,
  loadKeyRef,
  eolModeRef,
  paneShownRef,
  pendingViewStateRef,
  pendingCodeFallbackRef,
  togglePreviewRef,
  saveKeys,
  applySourceSync,
  setStatus,
  setDirty,
  setContent,
}: UseMonacoLifecycleOptions) {
  /** Bumped whenever Monaco attaches for the current file so hooks (quick diff, reveal) sync. */
  const [editorTick, setEditorTick] = useState(0);
  const wordWrapRef = useRef(wordWrap);
  const focusedRef = useRef(focused);
  const hasLineTargetRef = useRef(hasLineTarget);
  const applySourceSyncRef = useRef(applySourceSync);

  useLayoutEffect(() => {
    wordWrapRef.current = wordWrap;
    focusedRef.current = focused;
    hasLineTargetRef.current = hasLineTarget;
    applySourceSyncRef.current = applySourceSync;
  });

  const canFocusEditor = useCallback(() => {
    const active = document.activeElement;
    return !active || active === document.body || active === document.documentElement || !!rootRef.current?.contains(active);
  }, [rootRef]);

  // The place the view asks for (openEditor's line, col and optional endLine /
  // endCol), once the text is shown, and again each time it is asked for (reveal).
  const place =
    typeof view.line === 'number'
      ? `${m}\n${path}\n${view.line}:${String(view.col)}:${String(view.endLine)}:${String(view.endCol)}:${String(view.reveal)}`
      : undefined;
  const revealedRef = useRef<string | undefined>(undefined);
  const rangeHighlightRef = useRef<{ clear(): void } | undefined>(undefined);
  const clearRangeSubRef = useRef<{ dispose(): void } | undefined>(undefined);

  const clearRangeHighlight = useCallback(() => {
    clearRangeSubRef.current?.dispose();
    clearRangeSubRef.current = undefined;
    rangeHighlightRef.current?.clear();
    rangeHighlightRef.current = undefined;
  }, []);

  // Effect 2: Mount Monaco lazily when needed (immediately for code/text files,
  // or on first switch to Source / Split for Markdown files). Toggling back to
  // Preview hides Monaco without disposing it so switching modes is instant and
  // keeps undo history and dirty state.
  useEffect(() => {
    if (!isTextReady || !showEditor || edRef.current || editorCleanupRef.current) return;
    const el = hostRef.current;
    if (!el) return;
    let cancelled = false;
    let created: { editor: CodeEditor; monaco: Monaco } | undefined;
    let sub: { dispose(): void } | undefined;
    let keys: { dispose(): void } | undefined;
    let wrapAction: { dispose(): void } | undefined;
    let scrollSub: { dispose(): void } | undefined;
    let cursorSub: { dispose(): void } | undefined;
    let fileItems: (() => void) | undefined;
    const myKey = currentKey;

    const cleanup = () => {
      cancelled = true;
      const c = created ?? edRef.current;
      edRef.current = undefined;
      sub?.dispose();
      keys?.dispose();
      wrapAction?.dispose();
      scrollSub?.dispose();
      cursorSub?.dispose();
      fileItems?.();
      const viewState = pendingViewStateRef.current ?? c?.editor.saveViewState?.() ?? null;
      pendingViewStateRef.current = undefined;
      pendingCodeFallbackRef.current = undefined;
      if (c && !isMarkdown) {
        if (viewState) {
          keepViewState(m, pane, path, viewState, true);
        } else {
          if (paneGone(m, pane)) dropViewState(m, pane);
          docViewState.set({ m, path }, readLiveCodeState(c.editor), { tier1: false, tier2: true, flush: true });
        }
      }
      const model = c?.editor.getModel();
      c?.editor.dispose();
      if (!model) return;
      if (model.getAlternativeVersionId() === savedAtRef.current) return model.dispose();
      const base = versionRef.current;
      const loaded = rawRef.current;
      const keep = eolModeRef.current === 'keep';
      keepEdit<KeptText>(m, pane, {
        name: path.slice(path.lastIndexOf('/') + 1) || path,
        path,
        model,
        version: base,
        savedAt: savedAtRef.current,
        raw: loaded,
        save: async () => {
          // Where the file is now, should the explorer have moved it since.
          const at = movedTo(m, path) ?? path;
          try {
            const body = keep ? restoreEols(loaded, model.getValue()) : model.getValue();
            await filesApi.write(m, at, (base?.bom ? BOM : '') + body, base ?? 'new');
            noteFile(m, at, true);
            return true;
          } catch (err) {
            useStore.getState().toast(t('files.saveFailed', { error: errorText(err) }), undefined, undefined, 'error');
            return false;
          }
        },
        dispose: () => model.dispose(),
      });
    };
    editorCleanupRef.current = cleanup;

    (async () => {
      try {
        created = await createEditor(el, {
          readOnly: useStore.getState().viewOnly,
          wordWrap: wordWrapRef.current ? 'on' : 'off',
        });
      } catch (err) {
        if (editorCleanupRef.current === cleanup) editorCleanupRef.current = undefined;
        if (!cancelled && loadKeyRef.current === myKey) {
          setStatus({ kind: 'error', message: errorText(err) });
        }
        return;
      }
      if (cancelled || loadKeyRef.current !== myKey) {
        created.editor.dispose();
        return;
      }
      const { monaco, editor } = created;
      if (!isMarkdown) {
        const savedView = takeViewState(m, pane, path);
        if (savedView) {
          pendingViewStateRef.current = savedView;
          pendingCodeFallbackRef.current = undefined;
        } else if (!hasLineTargetRef.current) {
          pendingCodeFallbackRef.current = docViewState.get({ m, pane, path }, codeDocView);
        }
      }
      const fileUri = monaco.Uri.from({ scheme: 'file', path, query: `m=${m}` });
      const uri = monaco.editor.getModel(fileUri) ? monaco.Uri.from({ scheme: 'file', path, query: `m=${m}&pane=${pane}` }) : fileUri;
      const kept = pendingKeptRef.current;
      pendingKeptRef.current = undefined;
      const model = kept?.model ?? monaco.editor.getModel(uri) ?? monaco.editor.createModel(rawRef.current, undefined, uri);
      editor.setModel(model);
      edRef.current = created;
      setLanguage(monaco, model, path);
      shownRef.current = model;
      if (kept) {
        savedAtRef.current = kept.savedAt;
        setDirty(model.getAlternativeVersionId() !== kept.savedAt);
        setContent(model.getValue());
      } else {
        savedAtRef.current = model.getAlternativeVersionId();
        setDirty(false);
        // If disk reloaded while Monaco was initializing, sync the latest text.
        if (model.getValue() !== rawRef.current.replace(/\r\n|\r|\n/g, model.getEOL())) {
          applyText(monaco, model, rawRef.current, false);
          savedAtRef.current = model.getAlternativeVersionId();
        }
      }
      const previewChord =
        isMarkdown && monaco.KeyMod.Shift && monaco.KeyCode.KeyV ? monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyV : 0;
      keys = editor.onKeyDown((e) => {
        saveKeys.editor(e, monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS);
        if (previewChord && e.equals(previewChord)) {
          e.preventDefault();
          e.stopPropagation();
          if (!e.browserEvent.repeat) togglePreviewRef.current();
        }
      });
      if (monaco.KeyMod?.Alt && monaco.KeyCode?.KeyZ) {
        wrapAction = editor.addAction?.({
          id: `${APP_SLUG}.toggleWordWrap`,
          label: t('files.wordWrap'),
          keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.KeyZ],
          run: () => setWordWrap(!wordWrapRef.current),
        });
      }
      // The file's own menu (its tab's) in the text's menu too.
      fileItems = addEditorMenuItems(editor, () => ['sep', { label: t('files.fileMenu'), submenu: openFileMenu(m, path) }]);
      sub = model.onDidChangeContent(() => {
        setDirty(model.getAlternativeVersionId() !== savedAtRef.current);
        if (isMarkdown) setContent(model.getValue());
      });
      if (!isMarkdown) {
        const persistCode = () => {
          if (pendingViewStateRef.current || pendingCodeFallbackRef.current) return;
          docViewState.set({ m, pane, path }, readLiveCodeState(editor), { tier1: false, tier2: true });
        };
        scrollSub = editor.onDidScrollChange?.((e) => {
          if (e.scrollTopChanged || e.scrollLeftChanged) persistCode();
        });
        cursorSub = editor.onDidChangeCursorPosition?.(() => persistCode());
      }
      setEditorTick((n) => n + 1);
      if (focusedRef.current && paneShownRef.current && canFocusEditor()) editor.focus();
    })();
    // Cleanup is driven by Effect 1 on (m, pane, path) change or unmount, NOT when
    // toggling mdMode between preview / split / source.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isTextReady, showEditor, loadedKey, currentKey, m, pane, path]);

  // Restore saved view state (Tier 1 EditorViewState or Tier 2 scroll/cursor)
  // and Markdown source line anchor once the editor host is visible and laid out.
  useLayoutEffect(() => {
    if (!isTextReady || !showEditor || !paneShown || !edRef.current) return;
    if (hostRef.current && hostRef.current.clientHeight > 0) edRef.current.editor.layout?.();
    if (pendingViewStateRef.current) {
      const state = pendingViewStateRef.current;
      pendingViewStateRef.current = undefined;
      pendingCodeFallbackRef.current = undefined;
      edRef.current.editor.restoreViewState?.(state);
    } else if (pendingCodeFallbackRef.current) {
      const saved = pendingCodeFallbackRef.current;
      pendingCodeFallbackRef.current = undefined;
      const editor = edRef.current.editor;
      const model = editor.getModel?.();
      const maxLine = Math.max(1, model?.getLineCount?.() ?? 1);
      if (saved.line !== undefined) {
        const line = Math.min(Math.max(1, saved.line), maxLine);
        const maxCol = Math.max(1, model?.getLineMaxColumn?.(line) ?? 1);
        const col = Math.min(Math.max(1, saved.col ?? 1), maxCol);
        editor.setPosition?.({ lineNumber: line, column: col });
      }
      if (saved.scrollTop > 0) editor.setScrollTop?.(saved.scrollTop);
      if (saved.scrollLeft > 0) editor.setScrollLeft?.(saved.scrollLeft);
    } else if (isMarkdown && (!place || revealedRef.current === place)) {
      applySourceSyncRef.current(edRef.current.editor);
    }
  }, [
    isTextReady,
    showEditor,
    paneShown,
    editorTick,
    mdMode,
    m,
    pane,
    path,
    isMarkdown,
    place,
    edRef,
    hostRef,
    pendingViewStateRef,
    pendingCodeFallbackRef,
  ]);

  useEffect(() => {
    edRef.current?.editor.updateOptions({ readOnly: locked, wordWrap: wordWrap ? 'on' : 'off' });
  }, [locked, wordWrap, editorTick, edRef]);

  // Clear range highlight when switching file/machine or unmounting.
  useEffect(() => {
    revealedRef.current = undefined;
    clearRangeHighlight();
    return clearRangeHighlight;
  }, [m, pane, path, clearRangeHighlight]);

  useEffect(() => {
    if (!place) {
      clearRangeHighlight();
      return;
    }
    if (revealedRef.current === place) return;
    // If a Markdown file is currently in Preview-only mode and the user clicked a
    // line/range link (e.g. README.md:17-20), switch to Source so the line shows.
    if (isMarkdown && mdMode === 'preview') {
      setMdMode('source');
      return;
    }
    const c = edRef.current;
    if (!c || statusKind !== 'ready') return;
    revealedRef.current = place;
    const startLine = Math.max(1, Math.floor(Number(view.line)));
    const startCol = Math.max(1, Math.floor(Number(view.col) || 1));
    const endLine = typeof view.endLine === 'number' && view.endLine >= startLine ? Math.floor(view.endLine) : undefined;
    const endCol = typeof view.endCol === 'number' && view.endCol > 0 ? Math.floor(view.endCol) : undefined;
    revealAt(c.editor, startLine, startCol, endLine, endCol);
    clearRangeHighlight();
    if (endLine !== undefined && c.editor.createDecorationsCollection) {
      const model = c.editor.getModel();
      const maxLine = model?.getLineCount?.();
      const clampedEnd = maxLine ? Math.min(endLine, maxLine) : endLine;
      rangeHighlightRef.current = c.editor.createDecorationsCollection([
        {
          range: new c.monaco.Range(startLine, 1, Math.max(startLine, clampedEnd), 1),
          options: { isWholeLine: true, className: 'files-target-range' },
        },
      ]);
      clearRangeSubRef.current = c.editor.onDidChangeModelContent?.(() => clearRangeHighlight());
    }
  }, [
    place,
    statusKind,
    editorTick,
    isMarkdown,
    mdMode,
    view.line,
    view.col,
    view.endLine,
    view.endCol,
    clearRangeHighlight,
    edRef,
    setMdMode,
  ]);

  useEffect(() => {
    if (focused && paneShown && showEditor && canFocusEditor()) edRef.current?.editor.focus();
    else if (focused && paneShown && !showEditor && canFocusEditor()) {
      // The editor hidden under the keyboard (the Markdown preview shown):
      // the pane keeps it, for PREVIEW_KEY back.
      const active = document.activeElement;
      if (!active || !rootRef.current?.contains(active) || hostRef.current?.contains(active))
        rootRef.current?.focus({ preventScroll: true });
    }
  }, [focused, paneShown, showEditor, canFocusEditor, edRef, hostRef, rootRef]);

  return { editorTick };
}

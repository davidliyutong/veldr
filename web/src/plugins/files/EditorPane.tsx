// The file explorer's editor pane ({view: {plugin: 'files', kind: 'editor',
// path, preview}}): a text file of the pane's machine in Monaco, a first-class
// Markdown preview/split/source view for .md/.mdx/.markdown files, or an
// image, video, audio file or PDF as Quick Look shows it. A preview (a single
// click in the tree, or Cmd/Ctrl+click on a terminal link) is replaced by the
// next one until it is kept: by a double click, the pin button or the first
// edit. Cmd+S (Ctrl+S) saves it, with the size and modification time it was
// loaded with: a file changed since (by a program, another page) is not
// overwritten; the pane offers to load it again or to overwrite it. While the
// text has no unsaved changes, a change on disk loads it again by itself, as
// an edit that undo takes back; typing meanwhile keeps the text and offers the
// change. Binary files, text that is not UTF-8 and files over MAX_SIZE offer a
// download, and a SQLite database (by its header) the database viewer in the
// pane's place; a UTF-8 byte order mark is kept. A view-only page edits nothing.
//
// Loaded files are cached (fileCache.ts) and kept panes stay mounted across
// tab switches (keptPanes.ts) so returning to an already-opened file never
// flashes "Loading..." and only revalidates silently in the background.

import { useDeferredValue, useLayoutEffect, useRef } from 'react';
import { isMediaPath } from '../../components/MediaView';
import { useMixedLineEndings } from '../../eol';
import { isMarkdownPath } from '../../markdown/links';
import { useStore } from '../../state/store';
import { terms } from '../../state/terms';
import * as L from '../../term/layout';
import { keptEdit } from '../../unsaved';
import type { PaneViewProps } from '../api';
import type { EditorViewState } from '../monaco';
import { monacoFindKey, useMonacoFind } from '../monacoFind';
import { CursorStatus } from './CursorStatus';
import { EditorStatusBanners, MediaFile, TextEditorHeader } from './editor/EditorToolbar';
import { MarkdownPreview, useMarkdownFind } from './editor/MarkdownPreview';
import { useMarkdownScrollEffects, useMarkdownState } from './editor/useMarkdownSync';
import { isPreviewChord, useWordWrap, type EditorInstance, type KeptText } from './editor/model';
import { useFileSync, type FileLifecycleCallbacks } from './editor/useFileSync';
import { useMonacoLifecycle } from './editor/useMonacoLifecycle';
import { useQuickDiff } from './editor/useQuickDiff';
import type { CodeDocViewState } from './editor/viewState';
import { resetFileCache } from './fileCache';
import { t } from '../../i18n';
import { undoToast } from '../../ui';
import { sameFile } from './moved';
import './files.css';

export { isMarkdownPath, resetFileCache };
export { versionOf } from '../../lib/files';
export {
  applyText,
  CHECK_MS,
  dropGoneViewStates,
  dropViewState,
  eolOf,
  isPreviewChord,
  keepViewState,
  keptMarkdownMode,
  keptViewState,
  loadText,
  MAX_SIZE,
  MAX_VIEW_STATES,
  PREVIEW_KEY,
  resetViewStates,
  resetWordWrapPref,
  revealAt,
  setWordWrap,
  takeViewState,
  type Loaded,
  type Version,
} from './editor/model';
export type { MarkdownMode } from './editor/viewState';

export function EditorPane(props: PaneViewProps) {
  const path = String(props.view.path ?? '');
  // Another component for media, so that the text editor's state starts
  // afresh when a preview pane turns from one kind to the other.
  return isMediaPath(path) ? <MediaFile {...props} /> : <TextEditor {...props} />;
}

function TextEditor({ m, pane, view, focused, shown: paneShown = true }: PaneViewProps) {
  const path = String(view.path ?? '');
  const isMarkdown = isMarkdownPath(path);
  const hasLineTarget = typeof view.line === 'number' && view.line > 0;
  const viewOnly = useStore((s) => s.viewOnly);
  const wordWrap = useWordWrap();
  // A file that mixes line endings (eol.ts): Monaco shows one kind; a
  // save keeps each line's own (keep), writes Monaco's (unify), or the
  // file is not edited (readOnly).
  const eolMode = useMixedLineEndings();
  const currentKey = `${m}\n${pane}\n${path}`;

  const rootRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const edRef = useRef<EditorInstance | undefined>(undefined);
  const editorCleanupRef = useRef<(() => void) | undefined>(undefined);
  const pendingViewStateRef = useRef<EditorViewState | undefined>(undefined);
  const pendingCodeFallbackRef = useRef<CodeDocViewState | undefined>(undefined);
  const lifecycleRef = useRef<FileLifecycleCallbacks>({});

  const initialKept = keptEdit<KeptText>(m, pane);
  const initialMatchingKept = initialKept && sameFile(m, initialKept.path, path) ? initialKept : undefined;

  const file = useFileSync({
    m,
    pane,
    view,
    path,
    currentKey,
    isMarkdown,
    paneShown,
    viewOnly,
    eolMode,
    initialKept: initialMatchingKept,
    edRef,
    editorCleanupRef,
    lifecycleRef,
  });

  const deferredContent = useDeferredValue(file.content);

  /** Load Again (and Load Theirs): the file as it is on disk, an edit undo
   * takes back; text not saved that it replaced is offered back with Undo. */
  const reload = async () => {
    const wasDirty = file.dirty;
    const r = await file.reload();
    if (!wasDirty || r.kind !== 'text') return;
    const name = path.slice(path.lastIndexOf('/') + 1) || path;
    undoToast(t('files.reloadedFromDisk', { name }), () => {
      const e = edRef.current?.editor;
      if (!e) return;
      e.focus();
      e.trigger('files.reload', 'undo', null);
    });
  };

  const md = useMarkdownState({
    m,
    pane,
    path,
    isMarkdown,
    hasLineTarget,
    initialHasKept: !!initialMatchingKept,
    edRef,
    previewRef,
    contentRef: file.contentRef,
    setContent: file.setContent,
  });

  useLayoutEffect(() => {
    lifecycleRef.current = {
      onBeforeLoad: (fileM, filePane, filePath, fileIsMd, hasKept) => {
        pendingViewStateRef.current = undefined;
        pendingCodeFallbackRef.current = undefined;
        md.initForFile(fileM, filePane, filePath, fileIsMd, hasKept);
      },
      onBeforeCleanup: (fileM, filePane, filePath, fileIsMd) => {
        md.flushOnCleanup(fileM, filePane, filePath, fileIsMd);
      },
    };
  });

  const showEditor = !isMarkdown || md.mdMode !== 'preview';
  const showPreview = isMarkdown && md.mdMode !== 'source';

  const { editorTick } = useMonacoLifecycle({
    m,
    pane,
    path,
    view,
    currentKey,
    loadedKey: file.loadedKey,
    statusKind: file.status.kind,
    isTextReady: file.isTextReady,
    isMarkdown,
    mdMode: md.mdMode,
    setMdMode: md.setMdMode,
    showEditor,
    paneShown,
    focused,
    locked: file.locked,
    wordWrap,
    hasLineTarget,
    rootRef,
    hostRef,
    edRef,
    editorCleanupRef,
    versionRef: file.versionRef,
    savedAtRef: file.savedAtRef,
    rawRef: file.rawRef,
    shownRef: file.shownRef,
    pendingKeptRef: file.pendingKeptRef,
    loadKeyRef: file.loadKeyRef,
    eolModeRef: file.eolModeRef,
    paneShownRef: file.paneShownRef,
    pendingViewStateRef,
    pendingCodeFallbackRef,
    togglePreviewRef: md.togglePreviewRef,
    saveKeys: file.saveKeys,
    applySourceSync: md.applySourceSync,
    setStatus: file.setStatus,
    setDirty: file.setDirty,
    setContent: file.setContent,
  });

  useMarkdownScrollEffects({
    m,
    pane,
    path,
    isMarkdown,
    mdMode: md.mdMode,
    showPreview,
    isTextReady: file.isTextReady,
    paneShown,
    editorTick,
    edRef,
    previewRef,
    previewScrollTopRef: md.previewScrollTopRef,
    mdTopLineRef: md.mdTopLineRef,
    mdSyncRef: md.mdSyncRef,
    pendingMdSyncRef: md.pendingMdSyncRef,
    suppressPreviewUntilRef: md.suppressPreviewUntilRef,
    suppressSourceUntilRef: md.suppressSourceUntilRef,
    totalSourceLines: md.totalSourceLines,
    persistMd: md.persistMd,
  });

  const changed = useQuickDiff(m, path, edRef, file.isTextReady && showEditor, editorTick);

  // Find and replace in the text (the app's find bar, not Monaco's).
  const editorFind = useMonacoFind({
    id: monacoFindKey(m, pane),
    container: hostRef,
    source: () => (edRef.current ? { monaco: edRef.current.monaco, editors: [edRef.current.editor] } : undefined),
    replace: !viewOnly && !file.locked,
    active: file.isTextReady && showEditor && paneShown,
  });

  const mdFind = useMarkdownFind({
    m,
    pane,
    path,
    mdMode: md.mdMode,
    showPreview,
    isTextReady: file.isTextReady,
    paneShown,
    deferredContent,
    rootRef,
    previewRef,
  });

  return (
    <div
      ref={rootRef}
      className="files-editor"
      data-autofocus
      tabIndex={-1}
      onMouseDown={() => !focused && terms.mutate(m, (l) => L.focusPane(l, pane))}
      onFocus={(e) => {
        if (e.target === e.currentTarget && showEditor) edRef.current?.editor.focus();
      }}
      onKeyDown={(e) => {
        file.saveKeys.root(e);
        // PREVIEW_KEY outside Monaco (the preview, the toolbar), which
        // takes its own.
        if (!isMarkdown || !file.isTextReady || e.defaultPrevented || !isPreviewChord(e.nativeEvent)) return;
        if (e.target instanceof Element && e.target.closest('.monaco-editor, input, textarea')) return;
        e.preventDefault();
        if (!e.nativeEvent.repeat) md.togglePreview();
      }}
    >
      <TextEditorHeader
        m={m}
        pane={pane}
        view={view}
        path={path}
        dirty={file.dirty}
        locked={file.locked}
        viewOnly={viewOnly}
        saving={file.saving}
        isCurrentLoaded={file.isCurrentLoaded}
        isTextReady={file.isTextReady}
        statusKind={file.status.kind}
        isMarkdown={isMarkdown}
        mdMode={md.mdMode}
        showEditor={showEditor}
        wordWrap={wordWrap}
        changed={changed}
        onSwitchMdMode={md.switchMdMode}
        onReload={() => void reload()}
        onSave={() => void file.save()}
      />
      <EditorStatusBanners
        m={m}
        pane={pane}
        path={path}
        status={file.status}
        locked={file.locked}
        mixed={file.mixed}
        eolMode={eolMode}
        isTextReady={file.isTextReady}
        showEditor={showEditor}
        onReload={() => void reload()}
        onOverwrite={() => void file.save(true)}
        onDismissConflict={file.dismissConflict}
      />
      <div className={`files-editor-body ${isMarkdown && md.mdMode === 'split' ? 'split' : ''}`} hidden={!file.isTextReady}>
        <div ref={hostRef} className="files-editor-host" hidden={!file.isTextReady || !showEditor} />
        {file.isTextReady && showPreview && (
          <MarkdownPreview
            m={m}
            path={path}
            mdMode={md.mdMode}
            deferredContent={deferredContent}
            previewRef={previewRef}
            onScroll={md.handlePreviewScroll}
            onSwitchMdMode={md.switchMdMode}
            find={mdFind}
          />
        )}
      </div>
      <CursorStatus ed={edRef} active={file.isTextReady && showEditor} tick={editorTick} />
      {editorFind}
    </div>
  );
}

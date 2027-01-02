import { isDomElement } from '@workspace/ui/window';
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
// pane's place; a UTF-8 byte order mark is kept.
//
// Loaded files are cached (fileCache.ts) and kept panes stay mounted across
// tab switches (keptPanes.ts) so returning to an already-opened file never
// flashes "Loading..." and only revalidates silently in the background.

import { saveAs } from './writeReceipt';
import { bindEditor } from './editorService';
import { useDeferredValue, useLayoutEffect, useRef } from 'react';
import { isMediaPath } from '@host/media';
import { fileCopyUri, workingCopies } from '@host/documents';
import { useMixedLineEndings } from '@host/eol';
import { useEditorPreview } from '@host/registry';
import { PluginBoundary } from '@host/pluginBoundary';

import { terms } from '@host/terminals';
import { actions, usePaneNavHistory } from '@host/workspace';
import type { PaneViewProps } from '@host/contributions';
import type { EditorViewState } from '@host/editor';
import { monacoFindKey, useMonacoFind } from '@host/editorFind';
import { CursorStatus } from './CursorStatus';
import { EditorStatusBanners, MediaFile, TextEditorHeader } from './editor/EditorToolbar';
import { DocumentPreview } from './editor/DocumentPreview';
import { useDocumentFind } from '@host/documentFind';
import { useMarkdownScrollEffects, useMarkdownState } from './editor/useMarkdownSync';
import { isPreviewChord, useWordWrap, type EditorInstance } from './editor/model';
import { useFileSync, type FileLifecycleCallbacks } from './editor/useFileSync';
import { useMonacoLifecycle } from './editor/useMonacoLifecycle';
import { useQuickDiff } from './editor/useQuickDiff';
import type { CodeDocViewState } from './editor/viewState';
import { resetFileCache } from './fileCache';
import { t } from '@host/i18n';
import { undoToast } from '@workspace/ui';
import './files.css';

export { resetFileCache };
export { versionOf } from '@host/files';
export {
  applyText,
  CHECK_MS,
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
  const preview = useEditorPreview(m, path);
  const provider = preview?.provider;
  const isMarkdown = !!provider;
  const hasLineTarget = typeof view.line === 'number' && view.line > 0;
  const { canBack, canForward } = usePaneNavHistory(m, pane, path);
  const onBack = view.preview === true && canBack ? () => actions.goPaneInPane(m, pane, -1) : undefined;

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

  const initialCopy = workingCopies.get(fileCopyUri(m, path));

  const file = useFileSync({
    m,
    pane,
    path,
    currentKey,
    isMarkdown,
    paneShown,
    eolMode,
    initialCopy,
    edRef,
    editorCleanupRef,
    lifecycleRef,
  });

  const deferredContent = useDeferredValue(file.content);

  /** Load Again (and Load Theirs): the file as it is on disk, an edit undo
   * takes back; text not saved that it replaced is offered back with Undo. */
  const reload = async () => {
    const copy = file.copyRef.current;
    const model = copy?.model;
    const wasDirty = copy?.dirty;
    const at = model?.getAlternativeVersionId();
    const r = await file.reload();
    if (
      !copy ||
      !wasDirty ||
      r?.kind !== 'text' ||
      !model ||
      file.copyRef.current !== copy ||
      copy.model !== model ||
      model.getAlternativeVersionId() === at
    )
      return;
    const revision = copy.revision;
    const name = path.slice(path.lastIndexOf('/') + 1) || path;
    undoToast(t('files.reloadedFromDisk', { name }), () => {
      const e = edRef.current?.editor;
      if (!e || e.getModel() !== model || copy.disposed || file.copyRef.current !== copy || copy.revision !== revision) return;
      e.focus();
      e.trigger('files.reload', 'undo', null);
    });
  };

  const md = useMarkdownState({
    m,
    pane,
    path,
    provider,
    hasLineTarget,
    initialHasKept: !!(initialCopy && initialCopy.dirty),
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
    copyRef: file.copyRef,
    loadKeyRef: file.loadKeyRef,
    paneShownRef: file.paneShownRef,
    pendingViewStateRef,
    pendingCodeFallbackRef,
    togglePreviewRef: md.togglePreviewRef,
    saveKeys: file.saveKeys,
    applySourceSync: md.applySourceSync,
    onEditorError: file.onEditorError,
    setContent: file.setContent,
  });

  useMarkdownScrollEffects({
    m,
    pane,
    path,
    provider,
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

  useLayoutEffect(() => {
    const editor = edRef.current?.editor;
    if (!editor || !file.isTextReady || !showEditor || !paneShown || !focused) return;
    return bindEditor({ machine: m, path, pane, editor, readOnly: () => file.locked, save: file.save });
  }, [m, path, pane, file.isTextReady, showEditor, paneShown, focused, file.locked, file.save, editorTick]);

  const changed = useQuickDiff(m, path, edRef, file.isTextReady && showEditor, editorTick, paneShown);

  // Find and replace in the text (the app's find bar, not Monaco's).
  const editorFind = useMonacoFind({
    id: monacoFindKey(m, pane),
    container: hostRef,
    source: () => (edRef.current ? { monaco: edRef.current.monaco, editors: [edRef.current.editor] } : undefined),
    replace: !file.locked,
    active: file.isTextReady && showEditor && paneShown,
  });

  const { bar: previewFind } = useDocumentFind({
    m,
    pane,
    path,
    shown: paneShown,
    text: showPreview && file.isTextReady ? deferredContent : undefined,
    provider,
    scope: md.mdMode === 'preview' ? rootRef : previewRef,
    focus: previewRef,
    rendered: previewRef,
  });

  return (
    <div
      ref={rootRef}
      className="files-editor"
      data-autofocus
      tabIndex={-1}
      onMouseDown={() => !focused && terms.navigate(m, { pane })}
      onFocus={(e) => {
        if (e.target === e.currentTarget && showEditor) edRef.current?.editor.focus();
      }}
      onKeyDown={(e) => {
        file.saveKeys.root(e);
        // PREVIEW_KEY outside Monaco (the preview, the toolbar), which
        // takes its own.
        if (!isMarkdown || !file.isTextReady || e.defaultPrevented || !isPreviewChord(e.nativeEvent)) return;
        if (isDomElement(e.target) && e.target.closest('.monaco-editor, input, textarea')) return;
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
        canBack={canBack}
        canForward={canForward}
        saving={file.saving}
        isTextReady={file.isTextReady}
        statusKind={file.status.kind}
        previewLabels={provider?.labels}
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
        onBack={onBack}
        onCreateMissing={() => {
          if (file.createMissing() && isMarkdown) md.switchMdMode('source');
        }}
        onReload={() => void reload()}
        onOverwrite={() => void file.save(true)}
        onSaveAs={() => {
          const copy = file.copyRef.current;
          if (copy) void saveAs(copy);
        }}
        onDismissConflict={file.dismissConflict}
      />
      <div className={`files-editor-body ${isMarkdown && md.mdMode === 'split' ? 'split' : ''}`} hidden={!file.isTextReady}>
        <div ref={hostRef} className="files-editor-host" hidden={!file.isTextReady || !showEditor} />
        {file.isTextReady && showPreview && preview && provider && (
          <PluginBoundary key={preview.owner.id} plugin={t(preview.owner.title)} pluginId={preview.owner.id} resetKey={currentKey}>
            <DocumentPreview
              provider={provider}
              current={preview.current}
              m={m}
              path={path}
              mdMode={md.mdMode}
              deferredContent={deferredContent}
              previewRef={previewRef}
              onScroll={md.handlePreviewScroll}
              onSwitchMdMode={md.switchMdMode}
              find={previewFind}
            />
          </PluginBoundary>
        )}
      </div>
      <CursorStatus ed={edRef} active={file.isTextReady && showEditor} tick={editorTick} shown={paneShown} />
      {editorFind}
    </div>
  );
}

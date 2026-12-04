// Editor toolbar, media file shell, conflict bar, EOL callout, and non-text
// file notes for the file explorer's editor pane (EditorPane.tsx).

import { useEffect, type ReactNode } from 'react';
import { Code as CodeIcon, Columns2, Download, Eye, FileDiff, FolderTree, Pin, RotateCcw, Save, WrapText } from 'lucide-react';
import { MediaView } from '../../../components/PreviewPane';
import { canDownload, startDownload } from '../../../download';
import type { MixedLineEndings } from '../../../eol';
import { t } from '../../../i18n';
import { keyLabel } from '../../../keys';
import { useStore } from '../../../state/store';
import { terms } from '../../../state/terms';
import * as L from '../../../term/layout';
import type { PaneViewProps } from '../../api';
import { keepEditor, loadRevealable, reveal } from '../ops';
import { quickDiff } from '../quickDiff';
import { SqliteNote } from '../SqliteNote';
import { PREVIEW_KEY, setWordWrap, type EditorStatus, type MarkdownMode } from './model';

/** The editor bar: the file's state and the pane's tools, a pin for a
 * preview (the pane's header has the file's name and path). */
export function EditorBar({ m, pane, view, children }: Pick<PaneViewProps, 'm' | 'pane' | 'view'> & { children?: ReactNode }) {
  const path = String(view.path ?? '');
  const viewOnly = useStore((s) => s.viewOnly);
  // Whether the pane's menus offer Reveal in Finder.
  useEffect(() => loadRevealable(m), [m]);
  return (
    <div className="files-editor-bar">
      {children}
      {view.preview === true && !viewOnly && (
        <button className="icon" title={t('files.keep')} aria-label={t('files.keep')} onClick={() => keepEditor(m, pane)}>
          <Pin />
        </button>
      )}
      <button className="icon" title={t('files.reveal')} aria-label={t('files.reveal')} onClick={() => reveal(m, path)}>
        <FolderTree />
      </button>
    </div>
  );
}

/** An image, video, audio file or PDF. */
export function MediaFile({ m, pane, view, focused, shown = true }: PaneViewProps) {
  const path = String(view.path ?? '');
  return (
    <div className="files-editor" data-autofocus tabIndex={-1} onMouseDown={() => !focused && terms.mutate(m, (l) => L.focusPane(l, pane))}>
      <EditorBar m={m} pane={pane} view={view}>
        <span className="spacer" />
        {canDownload(m) && (
          <button
            className="icon"
            title={t('preview.download')}
            aria-label={t('preview.download')}
            onClick={() => startDownload(m, [path])}
          >
            <Download />
          </button>
        )}
      </EditorBar>
      <div className="preview-body">
        <MediaView m={m} path={path} pane={pane} shown={shown} />
      </div>
    </div>
  );
}

export interface TextEditorToolbarProps extends Pick<PaneViewProps, 'm' | 'pane' | 'view'> {
  path: string;
  dirty: boolean;
  locked: boolean;
  viewOnly: boolean;
  saving: boolean;
  isCurrentLoaded: boolean;
  isTextReady: boolean;
  statusKind: EditorStatus['kind'];
  isMarkdown: boolean;
  mdMode: MarkdownMode;
  showEditor: boolean;
  wordWrap: boolean;
  changed: number;
  onSwitchMdMode: (mode: MarkdownMode) => void;
  onReload: () => void;
  onSave: () => void;
}

/** Toolbar for a text/Markdown editor pane: dirty dot, read-only tag,
 * Markdown view modes, git diff shortcut, word wrap, revert, and save. */
export function TextEditorToolbar({
  m,
  pane,
  view,
  path,
  dirty,
  locked,
  viewOnly,
  saving,
  isCurrentLoaded,
  isTextReady,
  statusKind,
  isMarkdown,
  mdMode,
  showEditor,
  wordWrap,
  changed,
  onSwitchMdMode,
  onReload,
  onSave,
}: TextEditorToolbarProps) {
  const openChanges = quickDiff()?.openChanges;
  return (
    <EditorBar m={m} pane={pane} view={view}>
      {dirty && (
        <span className="files-dirty" title={t('files.unsaved')} aria-label={t('files.unsaved')}>
          ●
        </span>
      )}
      {locked && <span className="tag">{t('files.readOnly')}</span>}
      <span className="spacer" />
      {isMarkdown && isTextReady && (
        <div className="files-md-modes" role="group" aria-label={t('files.markdown.modes')}>
          <button
            type="button"
            className={`icon ${mdMode === 'preview' ? 'on' : ''}`}
            title={`${t('files.markdown.preview')} (${keyLabel(PREVIEW_KEY)})`}
            aria-label={t('files.markdown.preview')}
            aria-pressed={mdMode === 'preview'}
            onClick={() => onSwitchMdMode('preview')}
          >
            <Eye />
          </button>
          <button
            type="button"
            className={`icon ${mdMode === 'split' ? 'on' : ''}`}
            title={t('files.markdown.split')}
            aria-label={t('files.markdown.split')}
            aria-pressed={mdMode === 'split'}
            onClick={() => onSwitchMdMode('split')}
          >
            <Columns2 />
          </button>
          <button
            type="button"
            className={`icon ${mdMode === 'source' ? 'on' : ''}`}
            title={t('files.markdown.source')}
            aria-label={t('files.markdown.source')}
            aria-pressed={mdMode === 'source'}
            onClick={() => onSwitchMdMode('source')}
          >
            <CodeIcon />
          </button>
        </div>
      )}
      {changed > 0 && openChanges && (
        <button
          className="icon"
          title={t('files.openChanges', { n: changed })}
          aria-label={t('files.openChanges', { n: changed })}
          onClick={() => openChanges(m, path)}
        >
          <FileDiff />
        </button>
      )}
      {isTextReady && showEditor && (
        <button
          type="button"
          className={`icon ${wordWrap ? 'on' : ''}`}
          title={`${t('files.wordWrap')} (${keyLabel('alt+z')})`}
          aria-label={t('files.wordWrap')}
          aria-pressed={wordWrap}
          onClick={() => setWordWrap(!wordWrap)}
        >
          <WrapText />
        </button>
      )}
      <button className="icon" title={t('files.revert')} aria-label={t('files.revert')} onClick={onReload}>
        <RotateCcw />
      </button>
      {!viewOnly && (
        <button
          className="icon"
          title={t('files.save')}
          aria-label={t('files.save')}
          disabled={saving || !isCurrentLoaded || statusKind !== 'ready' || !dirty || locked}
          onClick={onSave}
        >
          <Save />
        </button>
      )}
    </EditorBar>
  );
}

export interface EditorStatusBannersProps {
  m: string;
  pane: string;
  path: string;
  status: EditorStatus;
  locked: boolean;
  mixed: boolean;
  eolMode: MixedLineEndings;
  isTextReady: boolean;
  showEditor: boolean;
  onReload: () => void;
  onOverwrite: () => void;
  onDismissConflict: (disk: string | undefined) => void;
}

/** Conflict alert, mixed-EOL callout, and non-text / error / loading notes. */
export function EditorStatusBanners({
  m,
  pane,
  path,
  status,
  locked,
  mixed,
  eolMode,
  isTextReady,
  showEditor,
  onReload,
  onOverwrite,
  onDismissConflict,
}: EditorStatusBannersProps) {
  const name = path.split('/').pop() || path;
  const download = canDownload(m) && (
    <button className="btn" onClick={() => startDownload(m, [path])}>
      <Download /> {t('preview.download')}
    </button>
  );
  const note = (key: Parameters<typeof t>[0]) => (
    <div className="files-editor-note muted">
      <p>{t(key, { name })}</p>
      {download}
    </div>
  );

  return (
    <>
      {status.kind === 'conflict' && (
        <div className="files-conflict" role="alert">
          <span>{t(status.removed ? 'files.conflict.removed' : 'files.conflict.changed', { name })}</span>
          <span className="spacer" />
          <button className="btn" onClick={onReload}>
            {t('files.conflict.reload')}
          </button>
          {!locked && (
            <button className="primary danger" onClick={onOverwrite}>
              {t('files.conflict.overwrite')}
            </button>
          )}
          <button className="btn" onClick={() => onDismissConflict(status.disk)}>
            {t('files.conflict.keep')}
          </button>
        </div>
      )}
      {mixed && isTextReady && showEditor && (
        <div className="callout eol-note" role="note">
          {t(eolMode === 'readOnly' ? 'eol.readOnly' : eolMode === 'unify' ? 'eol.unify' : 'eol.keep', { name })}
        </div>
      )}
      {(status.kind === 'binary' || status.kind === 'tooLarge') &&
        (status.sqlite ? (
          <SqliteNote m={m} pane={pane} path={path}>
            {download}
          </SqliteNote>
        ) : (
          note(status.kind === 'binary' ? 'files.binary' : 'files.tooLarge')
        ))}
      {status.kind === 'notUtf8' && note('files.notUtf8')}
      {status.kind === 'isDir' && (
        <div className="files-editor-note muted">
          <p>{t('files.isDir', { name })}</p>
          <button className="btn" onClick={() => reveal(m, path)}>
            <FolderTree /> {t('files.reveal')}
          </button>
        </div>
      )}
      {status.kind === 'error' && <div className="files-editor-note error">{status.message}</div>}
      {status.kind === 'loading' && <div className="files-editor-note muted">{t('files.loading')}</div>}
    </>
  );
}

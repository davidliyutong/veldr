// What an editor pane (EditorPane.tsx) says in its pane's header, the
// media file's body, the conflict notice, the line endings' notice and the
// notes in place of a file that is not text.
//
// The header is one row (docs/features/28-file-explorer.md#the-editors-header):
// the file's state beside its title (unsaved, read only), then its actions
// before the pane's own, each with its priority (EDITOR_PRIORITY): what does
// not fit folds into the header's "⋯".

import { useEffect } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Download,
  FileDiff,
  FilePlus,
  FileQuestion,
  FolderTree,
  Pin,
  RotateCcw,
  Save,
  WrapText,
} from 'lucide-react';
import { MediaView } from '@host/media';
import { canDownload, startDownload } from '@host/transfers';
import type { MixedLineEndings } from '@host/eol';
import type { EditorPreview } from '@host/preview';
import { t } from '@host/i18n';
import { isMac, keyLabel } from '@workspace/input/keys';

import { terms } from '@host/terminals';
import { actions, usePaneNavHistory } from '@host/workspace';
import * as L from '@host/layout';
import type { PaneViewProps } from '@host/contributions';
import { keepEditor, loadRevealable, openFileMenu, reveal } from '../ops';
import { quickDiff } from '../quickDiff';
import { SqliteNote } from '../SqliteNote';
import {
  Badge,
  EmptyState,
  ErrorState,
  LoadingState,
  NoticeBar,
  PaneHeaderActions,
  Segmented,
  Tooltip,
  type ActionBarItem,
  type DisabledReason,
} from '@workspace/ui';
import { PREVIEW_KEY, setWordWrap, type EditorStatus } from './model';
import type { MarkdownMode } from './viewState';

/** How long an editor's actions stay as its header narrows, against the
 * pane's own (split 20, maximize 30, move 40): Save and the Markdown view
 * longest, then a preview's Keep Open, Download, Open Changes, word wrap,
 * Load Again, Show in Explorer (the file's menu has these too). */
export const EDITOR_PRIORITY = { save: 50, mode: 45, nav: 42, keep: 15, download: 14, changes: 12, wrap: 8, revert: 4, reveal: 2 } as const;

/** The editor's Save key, as shown. */
export const SAVE_KEY = () => keyLabel(isMac ? 'cmd+s' : 'ctrl+s');

/** Back/Forward controls shown only on unpinned preview panes that have
 * navigation history along the single pane-history stack. */
function navItems(m: string, pane: string, view: PaneViewProps['view'], canBack: boolean, canForward: boolean): ActionBarItem[] {
  if (view.preview !== true || (!canBack && !canForward)) return [];
  return [
    {
      id: 'files.back',
      label: t('files.nav.back'),
      icon: ArrowLeft,
      command: 'pane.back',
      priority: EDITOR_PRIORITY.nav,
      disabledReason: canBack ? undefined : { text: t('files.nav.noBack') },
      onPress: () => actions.goPaneInPane(m, pane, -1),
    },
    {
      id: 'files.forward',
      label: t('files.nav.forward'),
      icon: ArrowRight,
      command: 'pane.forward',
      priority: EDITOR_PRIORITY.nav,
      disabledReason: canForward ? undefined : { text: t('files.nav.noForward') },
      onPress: () => actions.goPaneInPane(m, pane, 1),
    },
  ];
}

/** What every editor of a file offers: Keep Open for a preview, Show in
 * Explorer. */
function fileItems(m: string, pane: string, view: PaneViewProps['view']): ActionBarItem[] {
  const path = String(view.path ?? '');
  const items: ActionBarItem[] = [];
  if (view.preview === true) {
    items.push({ id: 'files.keep', label: t('files.keep'), icon: Pin, priority: EDITOR_PRIORITY.keep, onPress: () => keepEditor(m, pane) });
  }
  items.push({
    id: 'files.reveal',
    label: t('files.reveal'),
    icon: FolderTree,
    priority: EDITOR_PRIORITY.reveal,
    onPress: () => reveal(m, path),
  });
  return items;
}

/** An image, video, audio file or PDF; a PDF's pages and zoom go to the
 * header before the file's own actions. */
export function MediaFile({ m, pane, view, focused, shown = true }: PaneViewProps) {
  const path = String(view.path ?? '');
  const { canBack, canForward } = usePaneNavHistory(m, pane, path);
  const onBack = view.preview === true && canBack ? () => actions.goPaneInPane(m, pane, -1) : undefined;

  // Whether the pane's menus offer Reveal in Finder.
  useEffect(() => loadRevealable(m), [m]);
  const items: ActionBarItem[] = [...navItems(m, pane, view, canBack, canForward)];
  if (canDownload(m)) {
    items.push({
      id: 'files.download',
      label: t('preview.download'),
      icon: Download,
      priority: EDITOR_PRIORITY.download,
      onPress: () => startDownload(m, [path]),
    });
  }
  items.push(...fileItems(m, pane, view));
  return (
    <div className="files-editor" data-autofocus tabIndex={-1} onMouseDown={() => !focused && terms.navigate(m, { pane })}>
      <PaneHeaderActions config={{ actions: items, order: 1 }} label={t('pane.actions')} />
      <div className="preview-body">
        <MediaView
          m={m}
          path={path}
          pane={pane}
          shown={shown}
          menu={() => openFileMenu(m, path)}
          errorAction={onBack ? { label: t('files.nav.back'), onPress: onBack, 'data-action': 'back' } : undefined}
        />
      </div>
    </div>
  );
}

export interface TextEditorHeaderProps extends Pick<PaneViewProps, 'm' | 'pane' | 'view'> {
  path: string;
  dirty: boolean;
  locked: boolean;
  canBack?: boolean;
  canForward?: boolean;
  saving: boolean;
  isTextReady: boolean;
  statusKind: EditorStatus['kind'];
  previewLabels?: EditorPreview['labels'];
  mdMode: MarkdownMode;
  showEditor: boolean;
  wordWrap: boolean;
  changed: number;
  onSwitchMdMode: (mode: MarkdownMode) => void;
  onReload: () => void;
  onSave: () => void;
}

/** A text or Markdown editor's part of its pane's header: the unsaved dot
 * and the read-only tag beside the title; Keep Open, Open Changes, word
 * wrap, Load Again, Show in Explorer, the Markdown view (Preview, Split,
 * Source: a fixed set, so a segmented control with its words) and Save. */
export function TextEditorHeader({
  m,
  pane,
  view,
  path,
  dirty,
  locked,
  canBack = false,
  canForward = false,
  saving,
  isTextReady,
  statusKind,
  previewLabels,
  mdMode,
  showEditor,
  wordWrap,
  changed,
  onSwitchMdMode,
  onReload,
  onSave,
}: TextEditorHeaderProps) {
  // Whether the pane's menus offer Reveal in Finder.
  useEffect(() => loadRevealable(m), [m]);
  const openChanges = quickDiff()?.openChanges;
  const items: ActionBarItem[] = [...navItems(m, pane, view, canBack, canForward)];
  const own = fileItems(m, pane, view);
  const keep = own.find((i) => i.id === 'files.keep');
  const revealItem = own.find((i) => i.id === 'files.reveal')!;
  if (keep) items.push(keep);
  if (changed > 0 && openChanges) {
    items.push({
      id: 'files.changes',
      label: t('files.openChanges', { n: changed }),
      icon: FileDiff,
      priority: EDITOR_PRIORITY.changes,
      onPress: () => openChanges(m, path),
    });
  }
  if (isTextReady && showEditor) {
    items.push({
      id: 'files.wrap',
      label: t('files.wordWrap'),
      icon: WrapText,
      pressed: wordWrap,
      shortcut: keyLabel('alt+z'),
      priority: EDITOR_PRIORITY.wrap,
      onPress: () => setWordWrap(!wordWrap),
    });
  }
  items.push({ id: 'files.revert', label: t('files.revert'), icon: RotateCcw, priority: EDITOR_PRIORITY.revert, onPress: onReload });
  items.push(revealItem);
  if (previewLabels && isTextReady) {
    items.push({
      id: 'files.mode',
      kind: 'custom',
      label: t(previewLabels.modes),
      priority: EDITOR_PRIORITY.mode,
      render: () => (
        <Segmented<MarkdownMode>
          size="sm"
          aria-label={t(previewLabels.modes)}
          data-md-modes=""
          value={mdMode}
          onChange={onSwitchMdMode}
          options={[
            {
              value: 'preview',
              label: t(previewLabels.previewShort),
              title: `${t(previewLabels.preview)} (${keyLabel(PREVIEW_KEY)})`,
            },
            { value: 'split', label: t(previewLabels.splitShort), title: t(previewLabels.split) },
            { value: 'source', label: t(previewLabels.sourceShort), title: t(previewLabels.source) },
          ]}
        />
      ),
    });
  }
  {
    const why: DisabledReason | undefined = saving
      ? 'running'
      : locked
        ? { text: t('files.readOnly') }
        : !isTextReady || statusKind !== 'ready' || !dirty
          ? { text: t('files.saveNothing') }
          : undefined;
    items.push({
      id: 'files.save',
      label: t('files.save'),
      icon: Save,
      shortcut: SAVE_KEY(),
      priority: EDITOR_PRIORITY.save,
      disabledReason: why,
      busy: saving,
      onPress: onSave,
    });
  }
  const status =
    dirty || locked ? (
      <>
        {dirty && (
          <Tooltip content={t('files.unsaved')}>
            <span className="files-dirty" role="img" aria-label={t('files.unsaved')}>
              ●
            </span>
          </Tooltip>
        )}
        {locked && <Badge>{t('files.readOnly')}</Badge>}
      </>
    ) : undefined;
  return (
    <PaneHeaderActions
      config={{ status, actions: L.isHeld(pane) ? items.filter((a) => a.id === 'files.save') : items }}
      label={t('pane.actions')}
    />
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
  onBack?: () => void;
  onCreateMissing?: () => void;
  onReload: () => void;
  onOverwrite: () => void;
  onSaveAs: () => void;
  onDismissConflict: (disk?: string) => void;
}

/** The conflict and line endings' notices (the kit's NoticeBar, one line
 * under the header), and the notes in place of a file that is not text. */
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
  onBack,
  onCreateMissing,
  onReload,
  onOverwrite,
  onSaveAs,
  onDismissConflict,
}: EditorStatusBannersProps) {
  const name = path.split('/').pop() || path;
  const download = canDownload(m) && (
    <button type="button" className="btn" onClick={() => startDownload(m, [path])}>
      <Download /> {t('preview.download')}
    </button>
  );
  const backButton = onBack && (
    <button type="button" className="btn primary" data-action="back" onClick={onBack}>
      <ArrowLeft /> {t('files.nav.back')}
    </button>
  );
  const secondaryBack = onBack && (
    <button type="button" className="btn" data-action="back" onClick={onBack}>
      <ArrowLeft /> {t('files.nav.back')}
    </button>
  );
  const note = (key: Parameters<typeof t>[0]) => (
    <div className="files-editor-note" data-note={status.kind}>
      <EmptyState
        action={
          backButton ? (
            <div className="files-editor-actions">
              {backButton}
              {download}
            </div>
          ) : (
            download
          )
        }
      >
        {t(key, { name })}
      </EmptyState>
    </div>
  );

  return (
    <>
      {status.kind === 'saveAs' && (
        <NoticeBar
          tone="warning"
          text={t('files.conflict.unavailable', { name })}
          actions={locked ? [] : [{ label: t('files.conflict.saveAs'), onPress: onSaveAs, 'data-action': 'save-as' }]}
          onDismiss={() => onDismissConflict()}
          dismissLabel={t('files.conflict.keep')}
          data-notice="conflict"
        />
      )}
      {status.kind === 'conflict' && (
        // The file changed on the machine: its version (Load Theirs) or
        // this one written over it (Overwrite), or keep editing and decide
        // at the next save.
        <NoticeBar
          tone="warning"
          text={t('files.conflict.changed', { name })}
          actions={[
            { label: t('files.conflict.reload'), onPress: onReload, 'data-action': 'theirs' },
            ...(locked ? [] : [{ label: t('files.conflict.overwrite'), onPress: onOverwrite, 'data-action': 'mine' }]),
          ]}
          onDismiss={() => onDismissConflict(status.disk)}
          dismissLabel={t('files.conflict.keep')}
          data-notice="conflict"
        />
      )}
      {mixed && isTextReady && showEditor && (
        <NoticeBar
          text={t(eolMode === 'readOnly' ? 'eol.readOnly' : eolMode === 'unify' ? 'eol.unify' : 'eol.keep', { name })}
          data-notice="eol"
        />
      )}
      {status.kind === 'missing' && (
        <div className="files-editor-note" data-note="missing">
          <EmptyState
            icon={<FileQuestion />}
            action={
              <div className="files-editor-actions">
                {backButton}
                {!locked && onCreateMissing && (
                  <button type="button" className={onBack ? 'btn' : 'btn primary'} data-action="create" onClick={onCreateMissing}>
                    <FilePlus /> {t('files.createFile')}
                  </button>
                )}
                <button type="button" className="btn" data-action="retry" onClick={onReload}>
                  <RotateCcw /> {t('ui.retry')}
                </button>
              </div>
            }
          >
            {t('files.missing', { name })}
          </EmptyState>
        </div>
      )}
      {(status.kind === 'binary' || status.kind === 'tooLarge') &&
        (status.sqlite ? (
          <SqliteNote m={m} pane={pane} path={path}>
            {secondaryBack}
            {download}
          </SqliteNote>
        ) : (
          note(status.kind === 'binary' ? 'files.binary' : 'files.tooLarge')
        ))}
      {status.kind === 'notUtf8' && note('files.notUtf8')}
      {status.kind === 'isDir' && (
        <div className="files-editor-note" data-note="isDir">
          <EmptyState
            action={
              backButton ? (
                <div className="files-editor-actions">
                  {backButton}
                  <button type="button" className="btn" onClick={() => reveal(m, path)}>
                    <FolderTree /> {t('files.reveal')}
                  </button>
                </div>
              ) : (
                <button type="button" className="btn" onClick={() => reveal(m, path)}>
                  <FolderTree /> {t('files.reveal')}
                </button>
              )
            }
          >
            {t('files.isDir', { name })}
          </EmptyState>
        </div>
      )}
      {status.kind === 'error' && (
        <div className="files-editor-note" data-note="error">
          <ErrorState
            onRetry={onReload}
            action={onBack ? { label: t('files.nav.back'), onPress: onBack, 'data-action': 'back' } : undefined}
          >
            {status.message}
          </ErrorState>
        </div>
      )}
      {status.kind === 'loading' && (
        <div className="files-editor-note" data-note="loading">
          <LoadingState>{t('files.loading')}</LoadingState>
        </div>
      )}
    </>
  );
}

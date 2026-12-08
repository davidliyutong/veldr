// The file explorer (docs/features/28-file-explorer.md): a panel of the
// right sidebar with the shown machine's files, and an editor pane for
// text files. The hub's side is backend/features/files, the machine's
// backend/features/files/machine.ts.
import { FileDiff, FilePen, Files, StickyNote } from 'lucide-react';
import { useEffect } from 'react';
import { NewTabGroup, type PluginDef } from '../api';
import { activateByEvent, FileDecorationsService, FileExplorerService, QuickDiffService } from '../platform';
import type { PluginView } from '../../term/layout';
import { t } from '../../i18n';
import { fileDecorationsApi } from './decorations';
import { FilesPanel } from './FilesPanel';
import { ComparePane } from './ComparePane';
import { EditorPane } from './EditorPane';
import { followFile, useFileGone, watchMessage } from './gone';
import { fileExplorerApi, openFileMenu, openFolder } from './ops';
import { FileProperties } from './PropertiesDialog';
import { quickDiffApi } from './quickDiff';
import { ScratchPane } from './ScratchPane';
import { followScratches, openScratchpad } from './scratch';
import { baseName, parentOf } from './tree';
import { COMPARE_VIEW, compareTitle, EDITOR_VIEW, FILES_PLUGIN, SCRATCH_KIND } from './view';

export { registerFileDecorations, refreshDecorations } from './decorations';
export type { DecorationProvider, FileDecoration } from './decorations';

const pathOf = (v: PluginView) => (typeof v.path === 'string' ? v.path : '');

/** What a title says of a file gone from its machine (a hook, gone.ts). */
const goneNote = (m: string, path: string) => (useFileGone(m, path) ? t('files.gone') : undefined);

/** Keeps the scratchpads' texts with their panes while the page runs. */
function ScratchKeeper() {
  useEffect(() => followScratches(), []);
  return null;
}

export const filesPlugin: PluginDef = {
  id: FILES_PLUGIN,
  title: 'files.title',
  description: 'files.description',
  icon: Files,
  settings: { section: 'files' },
  activationEvents: ['onService:files.decorations', 'onService:files.quickDiff', 'onService:files.explorer'],
  activate(ctx) {
    ctx.services.provide(FileDecorationsService, fileDecorationsApi);
    ctx.services.provide(QuickDiffService, quickDiffApi);
    ctx.services.provide(FileExplorerService, fileExplorerApi);
    // Notify plugins contributing explorer decorations or editor quick-diff
    // providers (e.g. Git declaring activationEvents: ['onView:files']).
    void activateByEvent('onView:files');
  },
  // The previews' titles too, with the editors' checks (gone.ts).
  useFileGone: goneNote,
  // What the previews show, followed as the editors' files are (gone.ts).
  followFile: (m, path, listener) => followFile(m, path, listener),
  // The hub's watches of the files the page follows (gone.ts).
  onMessage: watchMessage,
  // A link to a folder expands it in the tree instead of an editor.
  openFolder,
  panels: [{ id: 'files', title: 'files.title', icon: Files, component: FilesPanel, command: 'view.panel.files' }],
  // A scratchpad: notes saved as a file when they are worth it (scratch.ts).
  newTabItems: () => [
    { id: SCRATCH_KIND, title: 'files.scratch.title', icon: StickyNote, group: NewTabGroup.Notes, run: (m) => void openScratchpad(m) },
  ],
  // Background scratchpad persistence and the Properties dialog.
  overlays: [
    { id: 'files.scratchKeeper', component: ScratchKeeper },
    { id: 'files.properties', component: FileProperties },
  ],
  paneViews: {
    [EDITOR_VIEW]: {
      icon: FilePen,
      title: (_m, v) => baseName(pathOf(v)) || 'editor',
      path: (_m, v) => pathOf(v) || undefined,
      directory: (_m, v) => (pathOf(v) ? parentOf(pathOf(v)) : undefined),
      preview: (_m, v) => v.preview === true,
      // A file deleted or moved away since: struck through, as in VS Code.
      useGone: (m, v) => goneNote(m, pathOf(v)),
      // An open file's own menu, in the pane's header and on its tab.
      menu: (m, v) => openFileMenu(m, pathOf(v)),
      component: EditorPane,
    },
    [SCRATCH_KIND]: {
      icon: StickyNote,
      title: () => t('files.scratch.title'),
      component: ScratchPane,
    },
    // Two files compared (compare.ts).
    [COMPARE_VIEW]: {
      icon: FileDiff,
      title: (_m, v) => compareTitle(v),
      path: (_m, v) => (typeof v.right === 'string' && v.right) || undefined,
      directory: (_m, v) => (typeof v.right === 'string' && v.right ? parentOf(v.right) : undefined),
      component: ComparePane,
    },
  },
};

// The menu of a diff pane's header and tab (PaneViewDef.menu): what the
// Git panel's row of the file offers, for the file the diff shows — Stage
// or Unstage the whole file, Discard its changes (after asking), then the
// explorer's own entries for the file of the working tree (Open, Open in
// VS Code, Open in Terminal, Copy Path, Copy Relative Path, Download,
// Reveal…), which a file deleted from it has none of.
import { createElement } from 'react';
import { Undo2 } from 'lucide-react';
import { commandItem } from '../../commands/commandItem';
import type { MenuEntry } from '../../contextMenu';
import { t } from '../../i18n';
import type { GitChangeRef } from '../../objects';
import { useStore } from '../../state/store';
import * as L from '../../workbench/layout';
import type { StatusFile } from './api';
import { fileEntries } from './fileMenu';
import { dirtyDiffs, discard, join } from './ops';
import { repoKey, useGit } from './state';
import type { DiffView } from './ops';

/** The status of the diff's file in its repository, as the panel read it last. */
function statusOf(m: string, d: DiffView): StatusFile | undefined {
  return useGit.getState().repos[repoKey(m, d.repo)]?.status?.files.find((f) => f.path === d.path);
}

export function diffMenu(m: string, view: L.PluginView, d: DiffView): MenuEntry[] {
  if (!d.repo || !d.path) return [];
  const ro = useStore.getState().viewOnly;
  const pane = L.viewKey(view.id);
  const f = statusOf(m, d);
  const out: MenuEntry[] = [];
  // Unsaved text of the pane would not be what is discarded: saved first, there.
  const saved = (run: () => unknown) => () => (dirtyDiffs.has(pane) ? useStore.getState().toast(t('git.diff.saveFirst')) : void run());
  if (!ro && d.mode === 'worktree') {
    const ref: GitChangeRef[] = [{ kind: 'gitChange', m, repo: d.repo, path: d.path, staged: false }];
    out.push(commandItem('git.stage', ref, { label: t('git.diff.stageFile') }));
    out.push({
      label: t('git.discard'),
      icon: createElement(Undo2),
      danger: true,
      run: saved(() => discard(m, d.repo, [f ?? { path: d.path, x: '.', y: 'M', kind: d.untracked ? 'untracked' : 'changed' }])),
    });
  }
  if (!ro && d.mode === 'staged') {
    const ref: GitChangeRef[] = [{ kind: 'gitChange', m, repo: d.repo, path: d.path, staged: true }];
    out.push(commandItem('git.unstage', ref, { label: t('git.diff.unstageFile') }));
  }
  const abs = join(d.repo, d.path);
  const gone = f?.y === 'D' || (d.mode === 'staged' && f?.x === 'D');
  out.push('sep', ...fileEntries(m, { paths: [abs], root: d.repo, gone: gone ? new Set([abs]) : undefined }));
  return out;
}

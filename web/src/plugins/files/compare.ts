// Two files of one machine compared (ComparePane.tsx), as VS Code's
// explorer offers it: Select for Compare keeps a file, Compare with
// Selected compares another with it, and two files selected together are
// compared at once. The file kept is the page's, never stored.

import { createElement } from 'react';
import { FileDiff } from 'lucide-react';
import { create } from 'zustand';
import { actions } from '../../actions';
import type { MenuEntry } from '../../contextMenu';
import { t } from '../../i18n';
import { baseName } from '../../lib/paths';
import { COMPARE_VIEW, FILES_PLUGIN } from './view';

/** The file Select for Compare kept. */
export const useCompareBase = create<{ base?: { m: string; path: string } }>(() => ({}));

/** Opens left and right of machine m compared, in a tab of their own; a
 * pane comparing the same two shows again. */
export function openCompare(m: string, left: string, right: string) {
  return actions.openView(
    m,
    { plugin: FILES_PLUGIN, kind: COMPARE_VIEW, left, right },
    { tab: true, reuse: (v) => v.kind === COMPARE_VIEW && v.left === left && v.right === right },
  );
}

/** The compare entries of the tree's menu for paths (files only). */
export function compareEntries(m: string, paths: readonly string[], isDir: (p: string) => boolean): MenuEntry[] {
  if (!paths.length || paths.some(isDir)) return [];
  const icon = createElement(FileDiff);
  if (paths.length === 2) {
    const [left, right] = paths;
    return [{ label: t('files.compare.selected'), icon, run: () => void openCompare(m, left, right) }];
  }
  if (paths.length !== 1) return [];
  const path = paths[0];
  const base = useCompareBase.getState().base;
  const out: MenuEntry[] = [{ label: t('files.compare.select'), run: () => useCompareBase.setState({ base: { m, path } }) }];
  if (base && base.m === m && base.path !== path)
    out.push({ label: t('files.compare.with', { name: baseName(base.path) }), icon, run: () => void openCompare(m, base.path, path) });
  return out;
}

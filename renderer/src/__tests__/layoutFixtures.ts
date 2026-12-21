// Composable layout, workspace, and tab builders for UI tests so scenarios
// declare only what differs from a minimal layout view.

import * as L from '../core/layout';

/** A single-terminal tab focused on that terminal. */
export function termTab(terminal: string, extra: Partial<Omit<L.Tab, 'root' | 'focused'>> = {}): L.Tab {
  return { id: terminal, root: { terminal }, focused: terminal, ...extra };
}

/** A single-plugin-view tab focused on `view:<id>`. */
export function viewTab(view: L.PluginView, extra: Partial<Omit<L.Tab, 'root' | 'focused'>> = {}): L.Tab {
  return { id: L.viewKey(view.id), root: { view }, focused: L.viewKey(view.id), ...extra };
}

/** A two-pane split tab; defaults to horizontal 50/50 focused on the first pane. */
export function splitTab(
  left: L.Node,
  right: L.Node,
  opts: {
    split?: 'horizontal' | 'vertical';
    ratio?: number;
    focused?: string;
    name?: string;
  } = {},
): L.Tab {
  const { split = 'horizontal', ratio = 0.5, focused, name } = opts;
  const id = L.panesOf(left)[0] ?? L.newId();
  const root: L.Split = { id: 'split-' + id, split, ratio, children: [left, right] };
  return { id, root, focused: focused ?? id, ...(name === undefined ? {} : { name }) };
}

/** A workspace with sensible defaults; callers declare only what differs. */
export function workspaceOf(tabs: L.Tab[], opts: Partial<Omit<L.Workspace, 'tabs'>> = {}): L.Workspace {
  return { id: 'wwwwwwww', name: 'w', cwd: '', selected: 0, ...opts, tabs };
}

/** A layout view from one or more workspaces. */
export function layoutOf(workspaces: L.Workspace | L.Workspace[], selected = 0): L.Layout {
  return {
    workspaces: Array.isArray(workspaces) ? workspaces : [workspaces],
    selected,
  };
}

/** A single-workspace layout with one split tab (default: t1 | t2, focused on t1). */
export function splitLayout(
  left: L.Node = { terminal: 't1' },
  right: L.Node = { terminal: 't2' },
  opts: {
    id?: string;
    name?: string;
    cwd?: string;
    split?: 'horizontal' | 'vertical';
    ratio?: number;
    focused?: string;
  } = {},
): L.Layout {
  const { id = 'wwwwwwww', name = 'w', cwd = '', split, ratio, focused } = opts;
  return layoutOf(workspaceOf([splitTab(left, right, { split, ratio, focused })], { id, name, cwd }));
}

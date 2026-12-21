// @state layout-view | Browser partition and machine | Navigation, resize or shared revision | Match ids, falling back to the old slot | Only complete layouts retire preferences | Device view
// @state-input terminal-layout | Shared changes can move an object without changing its identity
// @state-input machine-preferences | A device remembers its own choices across launches
import * as z from 'zod/mini';
import * as L from '../core/layout';
import { machinePreferences } from './machinePreferences';

// Index is only a fallback for removal, including while the device was away.
const choice = z.object({ id: z.string(), index: z.int().check(z.nonnegative()) });
const schema = z.object({
  workspace: z.optional(choice),
  tabs: z.record(z.string(), choice),
  panes: z.record(z.string(), choice),
  ratios: z.record(z.string(), z.number()),
});
type View = z.infer<typeof schema>;
const saved = machinePreferences('layout.view', (raw) => schema.safeParse(raw).data);

function capture(layout: L.Layout): View {
  const workspace = layout.workspaces[layout.selected];
  const tabs: View['tabs'] = Object.create(null);
  const panes: View['panes'] = Object.create(null);
  const ratios: View['ratios'] = Object.create(null);
  function visit(node: L.Node) {
    if (!L.isSplit(node)) return;
    ratios[node.id] = node.ratio;
    node.children.forEach(visit);
  }
  for (const ws of layout.workspaces) {
    const current = ws.tabs[ws.selected];
    if (current) tabs[ws.id] = { id: current.id, index: ws.selected };
    for (const tab of ws.tabs) {
      const index = L.tabPanes(tab).indexOf(tab.focused);
      if (index >= 0) panes[tab.id] = { id: tab.focused, index };
      visit(tab.root);
    }
  }
  return { workspace: workspace && { id: workspace.id, index: layout.selected }, tabs, panes, ratios };
}

function selected(ids: string[], previous: View['workspace'], fallback: number) {
  if (!previous || !ids.length) return fallback;
  const at = ids.indexOf(previous.id);
  return at < 0 ? Math.min(previous.index, ids.length - 1) : at;
}

function project(layout: L.Layout, view: View): L.Layout {
  const tree = (node: L.Node): L.Node => {
    if (!L.isSplit(node)) return node;
    const ratio = view.ratios[node.id];
    return {
      ...node,
      ratio: typeof ratio === 'number' ? L.clampRatio(ratio) : node.ratio,
      children: [tree(node.children[0]), tree(node.children[1])],
    };
  };
  const next: L.Layout = {
    ...layout,
    selected: selected(
      layout.workspaces.map((w) => w.id),
      view.workspace,
      layout.selected,
    ),
    workspaces: layout.workspaces.map((ws) => ({
      ...ws,
      selected: selected(
        ws.tabs.map((t) => t.id),
        Object.hasOwn(view.tabs, ws.id) ? view.tabs[ws.id] : undefined,
        ws.selected,
      ),
      tabs: ws.tabs.map((tab) => {
        const keys = L.tabPanes(tab);
        const previous = Object.hasOwn(view.panes, tab.id) ? view.panes[tab.id] : undefined;
        const focused = previous ? keys[selected(keys, previous, 0)] : tab.focused;
        return { ...tab, root: tree(tab.root), focused: focused ?? '' };
      }),
    })),
  };
  // A move can take the active pane to a different tab or workspace.
  // Follow that pane, never a background tab arriving in this workspace.
  const workspace = view.workspace?.id;
  const tab = workspace && view.tabs[workspace]?.id;
  const pane = tab && view.panes[tab]?.id;
  return pane && pane !== L.focusedPane(next) ? L.focusPane(next, pane) : next;
}

/** Kept in memory across connection changes, also when storage is unavailable. */
export class LayoutView {
  private view?: View;
  constructor(private readonly machine: string) {
    this.view = saved.get(machine);
  }
  restore(layout: L.Layout) {
    return this.view ? project(layout, this.view) : layout;
  }
  remember(layout: L.Layout, optimisticBefore?: L.Layout) {
    const view = capture(layout);
    // A rejected edit can bring back a whole subtree. While its fate
    // is unknown, persist just the choices the user actually changed.
    if (optimisticBefore && this.view) {
      const before = capture(optimisticBefore);
      if (L.jsonEqual(view.workspace, before.workspace)) view.workspace = this.view.workspace;
      for (const field of ['tabs', 'panes', 'ratios'] as const) {
        const changed = Object.entries(view[field]).filter(([id, choice]) => !L.jsonEqual(choice, before[field][id]));
        view[field] = { ...this.view[field], ...Object.fromEntries(changed) };
      }
    }
    if (L.jsonEqual(view, this.view)) return;
    this.view = view;
    saved.update(this.machine, () => view);
  }
  forget() {
    saved.update(this.machine, () => undefined);
  }
}

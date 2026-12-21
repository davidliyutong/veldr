import * as L from '../core/layout';
import { documentGuard, documentOf, draftPanes, unsavedPanes } from './panes';
import { tabWindows, useDetachedTabs } from './tabWindows';
import { LayoutView } from './layoutView';
import type { WriteOutcome } from './layoutSession';

interface Position {
  key: string;
  ws: L.Workspace;
  workspace: number;
  tab: L.Tab;
  index: number;
  view: L.PluginView;
  uri: string;
}
interface Held extends Position {
  id: string;
  owner?: string;
}
interface Binding {
  from: string;
  to: string;
  fields: Record<string, unknown>;
}
function position(m: string, layout: L.Layout, key: string): Position | undefined {
  const at = L.locate(layout, key);
  if (!at) return;
  const ws = layout.workspaces[at.workspace],
    tab = ws.tabs[at.tab];
  const leaf = L.leafOf(tab.root, key);
  if (!leaf || !L.isPluginLeaf(leaf)) return;
  const uri = documentOf(m, leaf.view);
  if (uri) return { key, workspace: at.workspace, ws, tab, index: at.tab, view: leaf.view, uri };
}

// One local overlay per machine. Only the layout from the session may be
// edited or sent to the hub. Rebuilding a display never starts a write.
export class Presentations {
  private readonly held = new Map<string, Held>();
  private readonly pending = new Set<string>();
  private readonly bindings = new Map<string, Binding[]>();
  private source?: L.Layout;
  private confirmed = false;
  private local?: L.Layout;
  private selection?: string;
  get closingPanes() {
    return this.pending.size > 0;
  }
  matches(layout: L.Layout, key: string, shown: L.Leaf) {
    if (L.samePane(shown, L.findLeaf(layout, key))) return true;
    // A successful local move can bind the displayed view to a new
    // resource before the shared layout reflects that same change.
    return this.bindings.has(key) && layout === this.source && !!this.layout && L.samePane(shown, L.findLeaf(this.layout, key));
  }
  layout?: L.Layout;
  readonly view: LayoutView;
  constructor(private readonly m: string) {
    this.view = new LayoutView(m);
  }
  private hold(p: Position, owner?: string) {
    if (this.findHeld(p.key, owner)) return;
    const id = 'held:' + L.newId();
    this.held.set(id, { ...p, id, owner });
  }
  private findHeld(key: string, owner?: string) {
    return [...this.held.values()].find((h) => h.key === key && h.owner === owner);
  }
  replacement(key: string, windowId?: string) {
    if (!this.held.size || L.isHeld(key)) return key;
    if (windowId) return this.findHeld(key, windowId)?.id ?? key;
    if (this.layout && L.locate(this.layout, key)) return key;
    return [...this.held.values()].find((h) => h.key === key)?.id ?? key;
  }
  private bind(layout: L.Layout, confirmed: boolean) {
    for (const [key, moves] of this.bindings) {
      const leaf = L.findLeaf(layout, key);
      const uri = leaf && L.isPluginLeaf(leaf) && documentOf(this.m, leaf.view);
      // A → B and B → C may both complete before the first layout
      // reply. A snapshot at B confirms only the first move.
      const start = moves.findLastIndex((move) => move.from === uri);
      if (start < 0 || uri === moves.at(-1)?.to) {
        if (confirmed) this.bindings.delete(key);
        continue;
      }
      for (let i = start; i < moves.length; ++i) layout = L.retargetView(layout, key, moves[i].fields);
      if (confirmed && start) moves.splice(0, start);
    }
    return layout;
  }
  follow(key: string, from: string, to: string, fields: Record<string, unknown>) {
    const held = this.held.get(key);
    if (held) {
      held.view = { ...held.view, ...fields };
      held.uri = to;
    } else {
      const moves = this.bindings.get(key);
      const step = { from, to, fields };
      if (moves?.at(-1)?.to === from) moves.push(step);
      else this.bindings.set(key, [step]);
    }
    this.source = undefined;
  }
  changing(before: L.Layout, after: L.Layout) {
    this.local = after;
    if (L.focusedPane(before) !== L.focusedPane(after)) this.selection = undefined;
  }
  select(key?: string) {
    if (!this.held.size || this.selection === key) return false;
    this.selection = key;
    this.source = undefined;
    return true;
  }
  project(source: L.Layout | undefined, confirmed: boolean, force = false) {
    if (!force && source === this.source && source && (this.confirmed === confirmed || !this.bindings.size)) return this.layout;
    const previous = this.layout;
    const local = this.local === source && !!source;
    this.local = undefined;
    this.source = source;
    this.confirmed = confirmed;
    let next = source && this.bind(source, confirmed);
    const oldWindows = tabWindows(this.m, previous);
    const newWindows = tabWindows(this.m, next);
    for (const h of this.held.values()) {
      if (h.owner && !useDetachedTabs.getState().records[h.owner]) h.owner = undefined;
    }
    if (previous) {
      for (const { key, view } of L.layoutViews(previous)) {
        if (L.isHeld(key) || this.pending.has(key)) continue;
        const uri = documentOf(this.m, view);
        if (!uri || !documentGuard(uri)) continue;
        const after = next && position(this.m, next, key);
        const before = position(this.m, previous, key);
        if (!before) continue;
        if (after?.uri === uri && local) continue;
        const owner = oldWindows.get(key);
        if (after?.uri === uri && before.ws.id === after.ws.id && newWindows.get(key) === owner) continue;
        this.hold(before, owner);
      }
    }
    // Restore a whole split at once. A later loss can include panes already
    // held, so take their current slots from the last displayed tree.
    const groups = new Map<L.Tab, { at: Position; owner?: string; restored: Map<string, L.Leaf> }>();
    for (const h of this.held.values()) {
      // A merge into another window can leave a live shared pane with
      // exactly this key. It must stay visible there.
      const destination = newWindows.get(h.key);
      if (!destination || destination === h.owner) next = L.closePane(next ?? L.emptyLayout, h.key);
      const at = (previous && position(this.m, previous, h.id)) ?? h;
      let group = groups.get(at.tab);
      if (!group) groups.set(at.tab, (group = { at, owner: h.owner, restored: new Map() }));
      group.restored.set(at.key, { view: h.view, [L.presentation]: h.id });
    }
    const selected = previous && L.focusedPane(previous);
    const focus = this.selection ?? (selected && !L.isHeld(selected) ? this.findHeld(selected, oldWindows.get(selected))?.id : undefined);
    const sourceFocus = next && L.focusedPane(next);
    for (const { at, restored, owner } of groups.values()) {
      if (!next) continue;
      if (!L.hasWorkspace(next, at.ws.id)) {
        const workspaces = next.workspaces.slice();
        workspaces.splice(at.workspace, 0, { ...at.ws, tabs: [], selected: 0 });
        next = { ...next, workspaces };
      }
      const closed = L.tabPanes(at.tab).filter((key) => {
        const pos = L.locate(next!, key);
        return restored.has(key) || !pos || next!.workspaces[pos.workspace].id !== at.ws.id || newWindows.get(key) !== owner;
      });
      next = L.reopen(next, { ws: at.ws.id, index: at.index, tab: at.tab, closed }, restored);
    }
    if (next && this.held.size) {
      if (focus && L.isHeld(focus) && L.locate(next, focus)) this.selection = focus;
      else if (this.selection && !L.locate(next, this.selection)) this.selection = undefined;
      const key = focus && (this.selection || L.isHeld(focus)) && L.locate(next, focus) ? focus : sourceFocus;
      if (key) next = L.focusPane(next, key);
    } else this.selection = undefined;
    this.layout = next;
    return next;
  }

  // Capture the actual instances before optimistic removal. A second edit
  // while doc.set is outstanding must survive even a successful receipt.
  closing(layout: L.Layout, keys: string[]) {
    const guards = new Set(unsavedPanes(this.m, keys));
    const owners = tabWindows(this.m, layout);
    const positions = keys.flatMap((key) => {
      const p = position(this.m, layout, key);
      if (!p) return [];
      const guard = documentGuard(p.uri);
      if (!L.isHeld(key)) this.pending.add(key);
      return [{ p, guard, revision: guard?.revision?.() }];
    });
    return (result: WriteOutcome) => {
      for (const { p, guard, revision } of positions) {
        this.pending.delete(p.key);
        const now = documentGuard(p.uri);
        const changed = now && (now !== guard || now.revision?.() !== revision);
        if (result !== 'committed' || changed) {
          if (now && !L.isHeld(p.key)) this.hold(p, owners.get(p.key));
          continue;
        }
        if (L.isHeld(p.key)) this.held.delete(p.key);
        // The shared removal was optimistic. A document opened again
        // during the write owns the draft, even at the very same key.
        if (now && guards.has(now) && !draftPanes(this.m, p.uri).some((key) => !L.isHeld(key) || !keys.includes(key))) now.discard?.();
      }
    };
  }
}

// What a panel acts on (docs/features/52-ui-components.md): a machine, and on
// it a workspace, directory or repository. A panel follows the pane: in the
// right sidebar the machine shown (where the focused pane is) and its
// workspace; opened in a pane, that pane's machine and workspace, so two task
// managers or explorers side by side can each watch their own. Pinned (the
// kit's ScopeSelector), it keeps to what it was pinned to, each panel instance
// its own (the sidebar's, each pane's), in this browser (store.ts
// panelScopes); a pin whose machine is gone follows again.
//
// `useWorkbenchTarget` extends `usePanelScope` with cross-machine `(m, ws, cwd)`
// resolution sliced strictly to the target machine's Zustand branch (so panels
// locked to a background machine still track that machine's active workspace
// directory without subscribing to unrelated store updates).
import { useContext, useEffect, useState } from 'react';
import { useWhenShown } from '@workspace/ui/PanelHeader';
import { getDetachedCurrent, isDetachedWindow, shownTabs } from './detachedWindow';
import { recentSpots } from '../core/paneHistory';
import { describeView, getViewChangeVersion, leafView, onViewChange } from '../plugin-host/registry';
import * as L from '../core/layout';
import { PanelInstance, SIDEBAR, panelScopeKey } from '../state/panelInstance';
import { useStore, type PanelScopePin } from '../state/store';
import { terms, useTerms, type MachineTerms } from '../state/terms';

const appStore = useStore;
const termsStore = useTerms;
const viewChangeStore = {
  getState: getViewChangeVersion,
  subscribe: onViewChange,
};

export { PanelInstance, SIDEBAR, panelScopeKey } from '../state/panelInstance';
export type { PanelScopePin } from '../state/store';

export interface PanelScope {
  /** Whether it follows the pane (it is not pinned, or its pin is gone). */
  following: boolean;
  /** What it acts on now. */
  m: string | undefined;
  ws: string | undefined;
  /** A repository it is pinned to; none while following (the panel finds
   * the pane's). */
  repo: string | undefined;
  /** What following acts on now. */
  followed: { m: string | undefined; ws: string | undefined };
  /** What it is pinned to, kept even while its machine is gone. */
  pinned: PanelScopePin | undefined;
  /** Pins it, or (undefined) lets it follow again. */
  pin(scope: PanelScopePin | undefined): void;
}

/** Which panes count as directory-bearing when resolving a target directory:
 * - `'workspace'`: terminals and VS Code panes (editors/previews keep the
 *   current directory stable for Files and Search).
 * - `'any'`: terminals, VS Code panes, preview panes, and any plugin pane that
 *   reports a directory via `PaneViewDef.directory` (e.g. editors, diffs,
 *   graphs, chat sessions). */
export type TargetPaneKinds = 'workspace' | 'any';

export interface WorkbenchTargetScope extends PanelScope {
  /** Effective workspace id on the target machine (pinned/pane ws, else selected ws). */
  wsId: string | undefined;
  /** Directory of the focused directory-bearing pane on the target machine
   * (undefined when a non-directory pane has focus in `'workspace'` mode). */
  focusedDir: string | undefined;
  /** Directory of the most recently focused directory-bearing pane in `(m, wsId)`
   * from pane focus history, else the workspace's `cwd`. */
  recentDir: string | undefined;
  /** Resolved working directory: focusedDir -> last stable focusedDir in
   * `(m, wsId)` -> recentDir -> target machine's home. */
  cwd: string | undefined;
  /** Home directory of the target machine. */
  home: string | undefined;
  /** Stable `${m}\0${wsId}` key identifying the target machine and workspace. */
  place: string;
}

export interface WorkbenchTargetOptions {
  /** Explicit panel instance key (defaults to `PanelInstance` context). */
  instance?: string;
  /** Which panes supply a focused/recent directory (defaults to `'workspace'`). */
  paneKinds?: TargetPaneKinds;
  /** When true, resolves directory against `scope.followed` rather than
   * `scope.m` (used by GitPanel when pinned to a repo while still discovering
   * followed repos on the active machine). */
  followOnly?: boolean;
  /** When false, freezes internal store reads and suppresses state updates
   * while the enclosing `keepMounted` panel is hidden (defaults to `true`). */
  enabled?: boolean;
}

const nonEmpty = (s: unknown): string | undefined => (typeof s === 'string' && s ? s : undefined);

function parentDir(p: string): string {
  const i = p.lastIndexOf('/');
  return i > 0 ? p.slice(0, i) : '/';
}

/** Where a pane is: its machine and workspace ("m\0ws"), none for a pane
 * no layout has. */
function paneHome(machines: ReturnType<typeof useTerms.getState>['machines'], pane: string): string | undefined {
  for (const [m, st] of Object.entries(machines)) {
    const w = st.layout?.workspaces.find((x) => x.tabs.some((tb) => L.tabPanes(tb).includes(pane)));
    if (w) return `${m}\0${w.id}`;
  }
  return undefined;
}

/** Resolves a leaf's working directory on machine `m`, reading settled
 * terminal places first and falling back to the raw terminal record in state. */
function leafDirectory(m: string, ms: MachineTerms | undefined, leaf: L.Leaf, paneKinds: TargetPaneKinds): string | undefined {
  if (L.isTerminalLeaf(leaf)) {
    return nonEmpty(terms.directory(m, leaf.terminal)) ?? nonEmpty(ms?.terminals[leaf.terminal]?.cwd);
  }
  if (L.isCodeLeaf(leaf)) {
    return nonEmpty(leaf.code.folder);
  }
  if (paneKinds === 'workspace') return undefined;
  const view = leafView(leaf);
  if (view) {
    const dir = nonEmpty(describeView(m, view).directory);
    if (dir) return dir;
    // Structural fallback for declarative view payloads when a plugin isn't
    // registered (for instance in isolated unit tests).
    if (typeof view.repo === 'string' && view.repo) return view.repo;
    if (typeof view.path === 'string' && view.path.startsWith('/')) return parentDir(view.path);
  }
  return L.isPreviewLeaf(leaf) ? parentDir(leaf.preview.path) : undefined;
}

/** Resolves the active workspace, focused directory and recent directory for
 * ANY machine `m` (whether currently shown or in the background). Pure over
 * `ms` + `recentSpots()`, suitable for precision Zustand slice selectors. */
export function resolveMachineTarget(
  ms: MachineTerms | undefined,
  m: string | undefined,
  wsId?: string,
  paneKinds: TargetPaneKinds = 'workspace',
): { wsId: string | undefined; focusedDir: string | undefined; recentDir: string | undefined } {
  if (!m || !ms?.layout) return { wsId, focusedDir: undefined, recentDir: undefined };
  const layout = ms.layout;

  let ws: L.Workspace | undefined;
  let tab: L.Tab | undefined;
  if (isDetachedWindow()) {
    const det = getDetachedCurrent();
    if (det && det.m === m && (!wsId || det.wsId === wsId)) {
      ws = layout.workspaces.find((w) => w.id === det.wsId);
      tab = ws?.tabs[det.tabIndex];
    }
  }
  if (!ws) {
    ws = (wsId ? layout.workspaces.find((w) => w.id === wsId) : undefined) ?? L.selectedWorkspace(layout);
    if (ws) {
      const visible = shownTabs(m, ws);
      const entry = visible.find((x) => x.i === ws!.selected) ?? visible[0];
      tab = entry?.tb;
    }
  }
  if (!ws) return { wsId: undefined, focusedDir: undefined, recentDir: undefined };

  const wsCwd = nonEmpty(ws.cwd);
  const focused = tab?.focused || undefined;
  const leaf = tab && focused ? L.leafOf(tab.root, focused) : null;

  let focusedDir: string | undefined;
  if (!leaf) {
    focusedDir = wsCwd;
  } else if (L.isTerminalLeaf(leaf) || L.isCodeLeaf(leaf)) {
    focusedDir = leafDirectory(m, ms, leaf, paneKinds) ?? wsCwd;
  } else if (paneKinds !== 'workspace') {
    focusedDir = leafDirectory(m, ms, leaf, paneKinds);
  }

  let recentDir: string | undefined;
  for (const s of recentSpots()) {
    if (s.m !== m) continue;
    const recentLeaf = ws.tabs.map((tb) => L.leafOf(tb.root, s.pane)).find(Boolean);
    if (!recentLeaf) continue;
    const dir = leafDirectory(m, ms, recentLeaf, paneKinds);
    if (dir) {
      recentDir = dir;
      break;
    }
  }
  if (!recentDir) recentDir = wsCwd;

  return { wsId: ws.id, focusedDir, recentDir };
}

/** Imperative snapshot of the currently shown machine's focused terminal/VS Code
 * directory (undefined when a non-directory pane has focus). */
export function followedDir(
  m = useStore.getState().machineId,
  wsId?: string,
  paneKinds: TargetPaneKinds = 'workspace',
): string | undefined {
  if (!m) return undefined;
  return resolveMachineTarget(useTerms.getState().machines[m], m, wsId, paneKinds).focusedDir;
}

/** Imperative snapshot of the directory of the pane focused last in machine `m`'s
 * active workspace, else the workspace's `cwd`. */
export function recentDirectory(
  m = useStore.getState().machineId,
  wsId?: string,
  paneKinds: TargetPaneKinds = 'workspace',
): string | undefined {
  if (!m) return undefined;
  return resolveMachineTarget(useTerms.getState().machines[m], m, wsId, paneKinds).recentDir;
}

/** What panel's instance acts on now (see the header); the instance is the
 * one the body is drawn as (PanelInstance) unless given. When `enabled` is
 * false, store subscriptions freeze until shown again. */
export function usePanelScope(panel: string, given?: string, enabled?: boolean): PanelScope;
export function usePanelScope(panel: string, enabled: boolean): PanelScope;
export function usePanelScope(panel: string, givenOrEnabled?: string | boolean, enabledArg?: boolean): PanelScope {
  const given = typeof givenOrEnabled === 'string' ? givenOrEnabled : undefined;
  const enabled = typeof givenOrEnabled === 'boolean' ? givenOrEnabled : (enabledArg ?? true);
  const drawn = useContext(PanelInstance);
  const instance = given ?? drawn;
  const key = panelScopeKey(panel, instance);
  const pinned = useWhenShown(appStore, (s) => s.panelScopes[key], enabled);
  const shownMachine = useWhenShown(appStore, (s) => s.machineId, enabled);
  const known = useWhenShown(appStore, (s) => (pinned ? !!s.machines[pinned.m] : false), enabled);
  // The pane's machine and workspace, for a panel in a pane; else the
  // workspace selected on this device.
  const home = useWhenShown(termsStore, (s) => (instance === SIDEBAR ? undefined : paneHome(s.machines, instance)), enabled);
  const selected = useWhenShown(
    termsStore,
    (s) => {
      const layout = shownMachine ? s.machines[shownMachine]?.layout : undefined;
      return layout ? L.selectedWorkspace(layout)?.id : undefined;
    },
    enabled,
  );
  const followed = home
    ? { m: home.slice(0, home.indexOf('\0')), ws: home.slice(home.indexOf('\0') + 1) }
    : { m: shownMachine, ws: selected };
  const following = !pinned || !known;
  return {
    following,
    m: following ? followed.m : pinned.m,
    ws: following ? followed.ws : pinned.ws,
    repo: following ? undefined : pinned.repo,
    followed,
    pinned,
    pin: (scope) => useStore.getState().setPanelScope(key, scope),
  };
}

/** Encodes a resolved target triple into a primitive string so Zustand's
 * `Object.is` check avoids re-rendering when unrelated machines update. */
function targetKey(ms: MachineTerms | undefined, m: string | undefined, wsId: string | undefined, paneKinds: TargetPaneKinds): string {
  const r = resolveMachineTarget(ms, m, wsId, paneKinds);
  return `${r.wsId ?? ''}\0${r.focusedDir ?? ''}\0${r.recentDir ?? ''}`;
}

function decodeTargetKey(encoded: string): { wsId: string | undefined; focusedDir: string | undefined; recentDir: string | undefined } {
  const [wsId, focusedDir, recentDir] = encoded.split('\0');
  return { wsId: wsId || undefined, focusedDir: focusedDir || undefined, recentDir: recentDir || undefined };
}

/** Subscribes to a specific machine's active workspace directory with precision
 * Zustand slicing (no full-store subscription). */
export function useMachineDirectory(
  m: string | undefined,
  opts: { wsId?: string; paneKinds?: TargetPaneKinds; enabled?: boolean } = {},
): string | undefined {
  const paneKinds = opts.paneKinds ?? 'any';
  const enabled = opts.enabled ?? true;
  const encoded = useWhenShown(termsStore, (s) => (enabled && m ? targetKey(s.machines[m], m, opts.wsId, paneKinds) : ''), enabled);
  const viewEncoded = useWhenShown(
    viewChangeStore,
    () => (enabled && paneKinds === 'any' && m ? targetKey(useTerms.getState().machines[m], m, opts.wsId, paneKinds) : ''),
    enabled && paneKinds === 'any',
  );
  if (!enabled || !m) return undefined;
  const { focusedDir, recentDir } = decodeTargetKey((paneKinds === 'any' ? viewEncoded : '') || encoded);
  return focusedDir ?? recentDir;
}

/** Unified platform target scope for panels: combines `usePanelScope` with
 * cross-machine `(m, ws, cwd)` resolution sliced strictly to the target
 * machine in `useTerms` and `useStore`. Even when locked to a background
 * machine B, tracks machine B's selected workspace and focused/recent pane
 * directory instead of falling back to `~`. */
export function useWorkbenchTarget(panel: string, opts: WorkbenchTargetOptions = {}): WorkbenchTargetScope {
  const enabled = opts.enabled ?? true;
  const scope = usePanelScope(panel, opts.instance, enabled);
  const paneKinds = opts.paneKinds ?? 'workspace';
  const targetM = opts.followOnly ? scope.followed.m : scope.m;
  const targetWs = opts.followOnly ? scope.followed.ws : scope.ws;
  const home = useWhenShown(appStore, (s) => (targetM ? s.machines[targetM]?.info?.home : undefined), enabled);
  const encoded = useWhenShown(
    termsStore,
    (s) => targetKey(targetM ? s.machines[targetM] : undefined, targetM, targetWs, paneKinds),
    enabled,
  );
  const viewEncoded = useWhenShown(
    viewChangeStore,
    () => (paneKinds === 'any' && targetM ? targetKey(useTerms.getState().machines[targetM], targetM, targetWs, paneKinds) : ''),
    enabled && paneKinds === 'any',
  );
  const { wsId, focusedDir, recentDir } = decodeTargetKey((paneKinds === 'any' ? viewEncoded : '') || encoded);
  const place = targetM ? `${targetM}\0${wsId ?? ''}` : '';
  const [last, setLast] = useState<{ place: string; dir: string }>();
  useEffect(() => {
    if (enabled && focusedDir && place) setLast({ place, dir: focusedDir });
  }, [enabled, focusedDir, place]);
  const stable = focusedDir ?? (last?.place === place ? last.dir : undefined) ?? recentDir ?? home;
  return {
    ...scope,
    wsId,
    focusedDir,
    recentDir,
    cwd: stable,
    home,
    place,
  };
}

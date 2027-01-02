// @state machine-list | Hub and connected window | full list, replacement or individual update | reconcile selection against visible machines | forget absent targets only on authoritative updates | Hub machine stream
// @state-input machine-catalog | Saved changes reach windows through the hub machine stream
import { create } from 'zustand';
import { mainWindow, windowStore } from '@workspace/ui/window';
import type { MachineState } from '../lib/machine';
import { storage } from '@workspace/client-core/brand';
import { setToastDismiss, setToastSink, type KitToastKind } from '@workspace/ui/toast';
import { markToastLeaving } from '@workspace/ui/notifyHistory';

// A fresh machines snapshot starts a new chain. When overlapping moves fail,
// skip already rejected predecessors without undoing a later publication.
const rejectedOrders = new WeakMap<string[], string[]>();

// The edit owns its commit callback. A stale blur cannot finish a newer edit.
export type Renaming = { m: string; id: string; save(name: string): void } & (
  { kind: 'tab'; ws: string } | { kind: 'pane' | 'workspace' | 'machine' }
);

/** A button on a toast; the click also dismisses the toast. */
export interface ToastAction {
  label: string;
  run(): void;
  /** Stays until clicked or dismissed. */
  sticky?: boolean;
  /** Closes after this many milliseconds instead of the default. */
  ttl?: number;
  /** Told when the toast's time stops (the pointer or the keyboard is on
   * the toasts) and when it runs again, with the time it has left: what
   * ends with the toast (a closed pane's terminals) waits with it. */
  hold?(paused: boolean, leftMs: number): void;
}

/** How a toast looks (ui/toast.ts): plain, a success, a warning, a failure,
 * or something done its action takes back. */
export type ToastKind = KitToastKind;

/** A toast of the window's notification area (ui/notifications.tsx). */
export interface Toast {
  id: number;
  msg: string;
  kind?: ToastKind;
  action?: ToastAction;
}

/** A pane shown alone in its tab: its machine and key (core/layout.ts paneKey). */
export interface PaneRef {
  m: string;
  pane: string;
}

export interface SettingsView {
  page?: string;
  machine?: string;
  /** A row of the page to bring into view. */
  row?: string;
  /** The search typed in the page. */
  query?: string;
}

// Navigation must name a destination. Undo may restore a previously open
// tab with no explicit page, independent of the current global page.
export type SettingsIntent =
  | 'global'
  | false
  | { restore: SettingsView }
  | (SettingsView & ({ page: string } | { machine: string } | { row: string } | { query: string }));

/** The settings tab: this client's own tab after the layout's tabs, never in
 * the machine's shared layout document (other clients do not see it, and a
 * viewer can open it). It stays as machines are switched (the settings are
 * the hub's) and across reloads (savePref). */
export interface SettingsTab {
  view: SettingsView;
  /** Shown in place of the layout's selected tab. */
  active: boolean;
}

const SETTINGS_TAB_KEY = 'settingsTab';
/** The page and scope the settings tab showed last, kept when it closes, so
 * Settings opened again without a place lands where the user left it. */
const SETTINGS_LAST_KEY = 'settingsLast';

/** The settings tab as saved: its page and scope and whether it was shown;
 * anything else (a deep link's row, a search) is the page's while open. */
function saveSettingsTab(tab: SettingsTab | undefined) {
  const saved = tab ? { view: { page: tab.view.page, machine: tab.view.machine }, active: tab.active } : null;
  // A search typed changes nothing saved.
  if (storage.get(SETTINGS_TAB_KEY) !== JSON.stringify(saved)) savePref(SETTINGS_TAB_KEY, saved);
  if (saved && !saved.view.machine && storage.get(SETTINGS_LAST_KEY) !== JSON.stringify(saved.view))
    savePref(SETTINGS_LAST_KEY, saved.view);
  // The page each machine's settings showed last: the machine's menu opens
  // them there again (lastMachinePage); a link to a machine's settings
  // without a page still shows their first page.
  const { page, machine } = tab?.view ?? {};
  if (page && machine) {
    const pages = preferenceMap(SETTINGS_MACHINE_PAGES_KEY);
    if (pages[machine] !== page) savePref(SETTINGS_MACHINE_PAGES_KEY, { ...pages, [machine]: page });
  }
}

const SETTINGS_MACHINE_PAGES_KEY = 'settingsMachinePages';

/** The page a machine's settings showed last, none when never shown. */
export function lastMachinePage(machine: string): string | undefined {
  const page = preferenceMap(SETTINGS_MACHINE_PAGES_KEY)[machine];
  return typeof page === 'string' && page ? page : undefined;
}

// A malformed scope cannot become a writable global target. A missing
// page is valid: it means the first page for the original scope.
export function savedSettingsView(raw: unknown): SettingsView | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const { page, machine } = raw as Record<string, unknown>;
  if (Object.hasOwn(raw, 'machine') && (typeof machine !== 'string' || !machine || machine.includes('\0'))) return;
  return { ...(typeof page === 'string' && page ? { page } : {}), ...(typeof machine === 'string' ? { machine } : {}) };
}

/** Only the last global page. Older records can name a machine. */
export function lastSettingsView(): SettingsView {
  const view = savedSettingsView(loadPref<unknown>(SETTINGS_LAST_KEY, null));
  return view && !view.machine ? view : {};
}

/** The settings tab saved last, when what is saved is one. */
export function loadSettingsTab(): SettingsTab | undefined {
  const raw = loadPref<unknown>(SETTINGS_TAB_KEY, null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const { view, active } = raw as { view?: unknown; active?: unknown };
  const saved = savedSettingsView(view);
  if (!saved && (active === true || (view && typeof view === 'object'))) return;
  return { view: saved ?? {}, active: active === true };
}

/** The sidebar's default width and the range it can be dragged in. */
export const SIDEBAR_WIDTH = { def: 260, min: 180, max: 520 };
/** The right sidebar's (plugins' panels), one width for every panel: each
 * panel lays out at the least. */
export const PANEL_WIDTH = { def: 320, min: 260, max: 720 };
/** The dock's (the panel under the panes) default height and the range it
 * can be dragged in; the page keeps room for the panes above it besides. */
export const DOCK_HEIGHT = { def: 240, min: 120, max: 1200 };

/** Where a panel is shown: in the right sidebar, in the dock under the
 * panes, or as a section of the left sidebar under the machines, which a
 * panel opts into (PanelDef.places). */
export type PanelPlace = 'left' | 'right' | 'bottom';
/** The places of the rail's groups, each showing one panel at a time
 * (the left sidebar shows each of its panels in a section of its own). */
export type RailPlace = Exclude<PanelPlace, 'left'>;
const PLACES: readonly PanelPlace[] = ['left', 'right', 'bottom'];
/** Where a panel may be (allowed, in this order) and where it is until the
 * user moves it (home, one of them). */
export interface PanelPlacement {
  home: PanelPlace;
  allowed: readonly PanelPlace[];
}
const RAIL_PLACEMENT: PanelPlacement = { home: 'right', allowed: ['right', 'bottom'] };

type PaletteMode = 'commands' | 'workspaces';
export const useWindowUI = windowStore((owner) =>
  create<{ mode?: PaletteMode; zoomed?: PaneRef; setZoomed(z?: PaneRef): void }>((set) => ({
    zoomed: owner === mainWindow() ? loadZoomed() : undefined,
    setZoomed(zoomed) {
      if (owner === mainWindow()) savePref('zoomed', zoomed ?? null);
      set({ zoomed });
    },
  })),
);

export interface UIState {
  connected: boolean;
  order: string[];
  machines: Record<string, MachineState>;
  /** The first full list distinguishes an empty hub from a window still starting. */
  machinesLoaded: boolean;

  /** This device's selected machine in the current hub partition. */
  machineId?: string;

  sidebarOpen: boolean;
  /** The settings tab when open: its page and scope (a machine's id, or
   * none for the user's settings), and whether it is the tab shown. */
  settingsTab?: SettingsTab;
  /** The sidebar's width in pixels. */
  sidebarWidth: number;
  /** The panel the right sidebar shows (renderer/src/plugin-host), none while it is hidden. */
  panel?: string;
  /** The last panel shown, which showing the right sidebar again brings back. */
  lastPanel?: string;
  /** The right sidebar's width, the same whichever panel it shows. */
  panelWidth: number;
  /** The panel the dock under the panes shows (one placed at the bottom),
   * none while it is hidden. */
  dock?: string;
  /** The last panel the dock showed, which showing it again brings back. */
  lastDock?: string;
  /** The dock's height in pixels. */
  dockHeight: number;
  /** The dock takes the whole of the panes' area (until it is hidden). */
  dockMaximized: boolean;
  /** The panels placed elsewhere than their default. Kept in this browser. */
  panelPlaces: Record<string, PanelPlace>;
  /** Where a panel was shown last: the group of the rail a swipe steps
   * through. */
  lastPlace: RailPlace;
  /** The left sidebar's sections folded to their header. Kept in this
   * browser. */
  foldedPanels: string[];
  /** What each panel instance (`<panel>#<instance>`: the sidebar's, or a
   * pane's) is pinned to; one not listed follows the pane
   * (workbench/panelScope.ts). Kept in this browser. */
  panelScopes: Record<string, PanelScopePin>;
  renaming?: Renaming;
  toasts: Toast[];
  /** The hub can hold an interactive ssh login (not on Windows, whose ssh
   * shares no connections): the sidebar offers Sign in. */
  sshLogin: boolean;

  setConnected(c: boolean): void;
  setMachines(list: MachineState[]): void;
  stageMachineOrder(order: readonly string[]): () => void;
  upsertMachine(st: MachineState): void;
  replaceMachine(oldId: string, next: MachineState): void;
  selectMachine(m: string): void;
  setZoomed(z: PaneRef | undefined): void;
  toggleSidebar(): void;
  setPalette(p: PaletteMode | undefined): void;
  /** Opens a destination or restores a closed tab. False closes the tab. */
  openSettings(view: SettingsIntent): void;
  /** Shows the open settings tab (true), or the layout's selected tab again
   * (false), leaving the settings tab in the bar. */
  showSettingsTab(active: boolean): void;
  /** Changes what the open settings tab shows (its page, scope, search). */
  setSettingsView(patch: Partial<SettingsView>): void;
  setSidebarWidth(w: number): void;
  /** Shows a panel where it is placed: in the right sidebar, in the dock
   * when it is at the bottom, or unfolded in the left sidebar (shown too);
   * undefined hides the right sidebar. */
  setPanel(id: string | undefined): void;
  /** Folds a section of the left sidebar to its header, or unfolds it. */
  setPanelFolded(id: string, folded: boolean): void;
  setPanelWidth(w: number): void;
  /** Shows a panel placed at the bottom in the dock (one at the right goes
   * to the right sidebar), or hides the dock (undefined). */
  setDock(id: string | undefined): void;
  setDockHeight(h: number): void;
  setDockMaximized(on: boolean): void;
  /** Places a panel; shown, it goes along. */
  setPanelPlace(id: string, place: PanelPlace): void;
  /** Pins a panel instance's scope, or (undefined) lets it follow again. */
  setPanelScope(key: string, pin: PanelScopePin | undefined): void;
  setRenaming(r: Renaming | undefined): void;
  /** Shows a toast for ttl ms (default: 5 s, 15 s with an action, or the
   * action's own) and returns its id. */
  toast(msg: string, action?: ToastAction, ttl?: number, kind?: ToastKind): number;
  /** Status bar widget ids hidden in this browser. */
  hiddenStatusWidgets: string[];
  setStatusWidgetVisible(id: string, visible: boolean): void;
  toggleStatusWidget(id: string): void;
  showAllStatusWidgets(): void;
  /** Right sidebar rail panel order (ids) and hidden panel ids in this browser
   * (independent of enabling/disabling plugins). */
  railOrder: string[];
  hiddenRailPanels: string[];
  setRailOrder(order: string[]): void;
  setRailPanelVisible(id: string, visible: boolean): void;
  toggleRailPanel(id: string): void;
  showAllRailPanels(): void;
  resetRailOrder(): void;
}

let toastSeq = 0;

/** Keys of earlier versions that nothing reads, removed at load: the VS Code
 * panel beside the panes (docks, dockWidth), which VS Code panes replaced,
 * and a width per panel of the right sidebar (panelWidths), which one width
 * for every panel replaced. (dockHeight, a height in pixels too, is the
 * dock's own key.) */
const DROPPED_PREFS = ['docks', 'dockWidth', 'panelWidths'];

function dropOldPrefs() {
  try {
    for (const key of DROPPED_PREFS) storage.remove(key);
  } catch {
    /* no storage */
  }
}

export function loadPref<T>(key: string, fallback: T): T {
  try {
    const v = storage.get(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}

function preferenceMap(key: string): Record<string, unknown> {
  const raw = loadPref<unknown>(key, null);
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

/** Validate persisted identifiers without dropping unfamiliar plugins. */
export function loadIds(key: string): string[] {
  const raw = loadPref<unknown>(key, null);
  return Array.isArray(raw) ? [...new Set(raw.filter((id): id is string => typeof id === 'string' && !!id && !id.includes('\0')))] : [];
}

function savedId(key: string) {
  const id = loadPref<unknown>(key, null);
  return typeof id === 'string' && id ? id : undefined;
}

export function savePref(key: string, v: unknown) {
  storage.set(key, JSON.stringify(v));
}

dropOldPrefs();

const PANEL_WIDTH_KEY = 'panelWidth';
const PANEL_SCOPES_KEY = 'panelScopes';
const PANEL_PLACES_KEY = 'panelPlaces';
const DOCK_KEY = 'dock';
const DOCK_HEIGHT_KEY = 'dockHeight';
const FOLDED_KEY = 'foldedPanels';

let placementFn: (id: string) => PanelPlacement = () => RAIL_PLACEMENT;

/** Where panel id may be and is by default (PanelDef.places, defaultPlace). */
export const panelPlacement = (id: string): PanelPlacement => placementFn(id);

/** Registers the lookup of the panels' placements (set by plugin-host/catalog.ts)
 * and reconciles any persisted panel/dock state against the resolved placements. */
export function setPanelPlacements(fn: (id: string) => PanelPlacement): void {
  placementFn = fn;
  if (typeof useStore === 'undefined') return;
  const s = useStore.getState();
  const nextPanel = s.panel && panelPlace(s.panel, s.panelPlaces) === 'right' ? s.panel : undefined;
  const nextDock = s.dock && panelPlace(s.dock, s.panelPlaces) === 'bottom' ? s.dock : undefined;
  const nextLastDock = s.lastDock && panelPlace(s.lastDock, s.panelPlaces) === 'bottom' ? s.lastDock : undefined;
  if (nextPanel === s.panel && nextDock === s.dock && nextLastDock === s.lastDock) return;
  const patch: Partial<UIState> = {};
  if (nextPanel !== s.panel) patch.panel = nextPanel;
  if (nextDock !== s.dock) {
    patch.dock = nextDock;
    if (!nextDock) patch.dockMaximized = false;
  }
  if (nextLastDock !== s.lastDock) patch.lastDock = nextLastDock;
  if (nextDock && !nextPanel) patch.lastPlace = 'bottom';
  else if (nextPanel && !nextDock) patch.lastPlace = 'right';
  else if (!nextDock && s.lastPlace === 'bottom') patch.lastPlace = 'right';
  useStore.setState(patch);
}

const isPlace = (place: unknown): place is PanelPlace => PLACES.includes(place as PanelPlace);

/** Where a panel is placed: the user's choice if stored and allowed, else its home. */
export function panelPlace(id: string, places: Readonly<Record<string, PanelPlace>> = useStore.getState().panelPlaces): PanelPlace {
  const explicit = places[id];
  const { home, allowed } = placementFn(id);
  return isPlace(explicit) && allowed.includes(explicit) ? explicit : home;
}

/** Whether a panel is shown: in the right sidebar, in the dock, or
 * unfolded in the left sidebar while that is open. */
export function panelShown(
  id: string,
  s: Pick<UIState, 'panel' | 'dock' | 'sidebarOpen' | 'foldedPanels' | 'panelPlaces'> = useStore.getState(),
): boolean {
  if (panelPlace(id, s.panelPlaces) === 'left') return s.sidebarOpen && !s.foldedPanels.includes(id);
  return s.panel === id || s.dock === id;
}

/** Explicit panel placement overrides as saved (panel id → place). */
function loadPlaces(): Record<string, PanelPlace> {
  const raw = loadPref<unknown>(PANEL_PLACES_KEY, {});
  const out: Record<string, PanelPlace> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [id, place] of Object.entries(raw)) {
      if (id && isPlace(place)) out[id] = place;
    }
  }
  return out;
}

const clampDock = (h: number) => Math.round(Math.min(DOCK_HEIGHT.max, Math.max(DOCK_HEIGHT.min, h)));

function loadDockHeight(): number {
  const h = loadPref<unknown>(DOCK_HEIGHT_KEY, DOCK_HEIGHT.def);
  return clampDock(typeof h === 'number' && Number.isFinite(h) ? h : DOCK_HEIGHT.def);
}

/** The panels shown as saved, each where it is placed now. */
function loadShown(places: Record<string, PanelPlace>): { panel?: string; dock?: string } {
  const panel = savedId('panel');
  const dock = savedId(DOCK_KEY);
  return {
    panel: panel && (places[panel] ?? 'right') === 'right' ? panel : undefined,
    dock: dock && (places[dock] ?? 'bottom') === 'bottom' ? dock : undefined,
  };
}

const placesAtLoad = loadPlaces();
const shownAtLoad = loadShown(placesAtLoad);

/** What a panel is pinned to: a machine, and on it a workspace or a
 * repository (a folder of it). */
export interface PanelScopePin {
  m: string;
  ws?: string;
  repo?: string;
}

// A corrupt workspace or repository must not become a broader machine pin.
// Keep well-formed pins even before the first complete machine list arrives.
export function loadPanelScopes(): Record<string, PanelScopePin> {
  const pins: Record<string, PanelScopePin> = {};
  const valid = (value: unknown): value is string => typeof value === 'string' && !!value && !value.includes('\0');
  for (const [key, pin] of Object.entries(preferenceMap(PANEL_SCOPES_KEY))) {
    if (!key.includes('#') || !pin || typeof pin !== 'object' || Array.isArray(pin)) continue;
    const { m, ws, repo } = pin as Record<string, unknown>;
    if (!valid(m) || (ws !== undefined && !valid(ws)) || (repo !== undefined && !valid(repo))) continue;
    pins[key] = { m, ...(ws ? { ws } : {}), ...(repo ? { repo } : {}) };
  }
  return pins;
}

const clampSidebar = (w: unknown) =>
  typeof w === 'number' && Number.isFinite(w) ? Math.round(Math.min(SIDEBAR_WIDTH.max, Math.max(SIDEBAR_WIDTH.min, w))) : SIDEBAR_WIDTH.def;
const clampPanel = (w: number) => Math.round(Math.min(PANEL_WIDTH.max, Math.max(PANEL_WIDTH.min, w)));

/** The right sidebar's width as saved, within its range. */
function loadPanelWidth(): number {
  const w = loadPref<unknown>(PANEL_WIDTH_KEY, PANEL_WIDTH.def);
  return clampPanel(typeof w === 'number' && Number.isFinite(w) ? w : PANEL_WIDTH.def);
}

function loadZoomed(): PaneRef | undefined {
  const z = loadPref<PaneRef | null>('zoomed', null);
  return z && typeof z.m === 'string' && typeof z.pane === 'string' ? { m: z.m, pane: z.pane } : undefined;
}

function sameMachineValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const ba = b as unknown[];
    if (a.length !== ba.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameMachineValue(a[i], ba[i])) return false;
    return true;
  }
  const oa = a as Record<string, unknown>;
  const ob = b as Record<string, unknown>;
  const ka = Object.keys(oa);
  if (ka.length !== Object.keys(ob).length) return false;
  for (const k of ka) if (!Object.hasOwn(ob, k) || !sameMachineValue(oa[k], ob[k])) return false;
  return true;
}

export const useStore = create<UIState>((set, get) => ({
  connected: false,
  order: [],
  machines: {},
  machinesLoaded: false,
  sidebarOpen: loadPref<unknown>('sidebarOpen', true) !== false,
  sidebarWidth: clampSidebar(loadPref('sidebarWidth', SIDEBAR_WIDTH.def)),
  panel: shownAtLoad.panel,
  lastPanel: savedId('lastPanel'),
  panelWidth: loadPanelWidth(),
  dock: shownAtLoad.dock,
  lastDock: shownAtLoad.dock,
  dockHeight: loadDockHeight(),
  dockMaximized: false,
  panelPlaces: placesAtLoad,
  lastPlace: shownAtLoad.dock && !shownAtLoad.panel ? 'bottom' : 'right',
  foldedPanels: loadIds(FOLDED_KEY),
  panelScopes: loadPanelScopes(),
  hiddenStatusWidgets: loadIds('hiddenStatusWidgets'),
  railOrder: loadIds('railOrder'),
  hiddenRailPanels: loadIds('hiddenRailPanels'),
  toasts: [],

  setConnected: (connected) => set((s) => (s.connected === connected ? s : { connected })),
  setMachines: (list) => {
    const s = get();
    const machines: Record<string, MachineState> = {};
    let sameMachines = Object.keys(s.machines).length === list.length;
    for (const m of list) {
      const prev = s.machines[m.id];
      if (prev && sameMachineValue(prev, m)) {
        machines[m.id] = prev;
      } else {
        machines[m.id] = m;
        sameMachines = false;
      }
    }
    const nextOrder = list.map((m) => m.id);
    const sameOrder = s.order.length === nextOrder.length && s.order.every((id, i) => id === nextOrder[i]);
    const order = sameOrder ? s.order : nextOrder;
    const finalMachines = sameMachines ? s.machines : machines;
    const sel = selectionFor(s.machinesLoaded ? s.machineId : undefined, finalMachines, order);
    if (sameMachines && sameOrder && s.machinesLoaded && (!('machineId' in sel) || sel.machineId === s.machineId)) return;
    set({ machines: finalMachines, order, machinesLoaded: true, ...sel });
  },
  stageMachineOrder: (next) => {
    const order = [...next];
    const before = get().order;
    const ids = new Set(order);
    if (order.length !== before.length || ids.size !== before.length || !before.every((id) => ids.has(id)))
      throw new Error('Invalid machine order');
    set({ order });
    return () => {
      rejectedOrders.set(order, before);
      if (get().order !== order) return;
      let restore = before;
      while (rejectedOrders.has(restore)) restore = rejectedOrders.get(restore)!;
      set({ order: restore });
    };
  },
  upsertMachine: (st) => {
    set((s) => {
      const prev = s.machines[st.id];
      if (prev && sameMachineValue(prev, st) && s.order.includes(st.id)) return s;
      const machines = { ...s.machines, [st.id]: st };
      const order = s.order.includes(st.id) ? s.order : [...s.order, st.id];
      return { machines, order, ...selectionFor(s.machineId, machines, order) };
    });
  },
  replaceMachine: (oldId, next) => {
    set((s) => {
      const machines = { ...s.machines };
      delete machines[oldId];
      machines[next.id] = next;
      const order = s.order.includes(oldId)
        ? s.order.map((id) => (id === oldId ? next.id : id))
        : s.order.includes(next.id)
          ? s.order
          : [...s.order, next.id];
      const patch: Partial<UIState> = { machines, order, ...selectionFor(s.machineId, machines, order) };
      if (s.machineId === oldId) {
        savePref('machine', next.id);
        patch.machineId = next.id;
      }
      return patch;
    });
  },
  selectMachine: (m) => {
    if (get().machineId === m) return;
    savePref('machine', m);
    set({ machineId: m });
  },
  setZoomed: (zoomed) => useWindowUI.getState().setZoomed(zoomed),
  toggleSidebar: () => {
    const v = !get().sidebarOpen;
    savePref('sidebarOpen', v);
    set({ sidebarOpen: v });
  },
  setPalette: (mode) => useWindowUI.setState({ mode }),
  settingsTab: loadSettingsTab(),
  openSettings: (view) => {
    const cur = get().settingsTab;
    let next: SettingsTab | undefined;
    if (view === false) next = undefined;
    // Global navigation must never inherit the last machine override.
    else if (view === 'global') next = cur && !cur.view.machine ? { ...cur, active: true } : { view: lastSettingsView(), active: true };
    else next = { view: { ...('restore' in view ? view.restore : view) }, active: true };
    if (cur && next && cur.active && cur.view === next.view) return;
    saveSettingsTab(next);
    set({ settingsTab: next });
  },
  showSettingsTab: (active) => {
    const cur = get().settingsTab;
    if (!cur || cur.active === active) return;
    const next = { ...cur, active };
    saveSettingsTab(next);
    set({ settingsTab: next });
  },
  setSettingsView: (patch) => {
    const cur = get().settingsTab;
    if (!cur) return;
    const next = { ...cur, view: { ...cur.view, ...patch } };
    saveSettingsTab(next);
    set({ settingsTab: next });
  },
  setSidebarWidth: (w) => {
    const width = clampSidebar(w);
    if (width === get().sidebarWidth) return;
    savePref('sidebarWidth', width);
    set({ sidebarWidth: width });
  },
  setPanel: (panel) => {
    const place = panel && panelPlace(panel, get().panelPlaces);
    // A panel placed at the bottom shows in the dock, whoever asks; one at
    // the left in its section, unfolded, the left sidebar open.
    if (place === 'bottom') return get().setDock(panel);
    if (place === 'left') {
      get().setPanelFolded(panel!, false);
      if (!get().sidebarOpen) get().toggleSidebar();
      return;
    }
    savePref('panel', panel ?? null);
    if (panel) savePref('lastPanel', panel);
    // The width stays: switching panels never moves the panes.
    set(panel ? { panel, lastPanel: panel, lastPlace: 'right' } : { panel: undefined });
  },
  setDock: (dock) => {
    if (dock && panelPlace(dock, get().panelPlaces) !== 'bottom') return get().setPanel(dock);
    savePref(DOCK_KEY, dock ?? null);
    // Hidden, it is no longer maximized: shown again, the panes show too.
    set(dock ? { dock, lastDock: dock, lastPlace: 'bottom' } : { dock: undefined, dockMaximized: false });
  },
  setDockHeight: (h) => {
    const height = clampDock(h);
    if (height === get().dockHeight) return;
    savePref(DOCK_HEIGHT_KEY, height);
    set({ dockHeight: height });
  },
  setDockMaximized: (on) => {
    if (on === get().dockMaximized || (on && !get().dock)) return;
    set({ dockMaximized: on });
  },
  setPanelFolded: (id, folded) => {
    const cur = get().foldedPanels;
    const next = folded ? (cur.includes(id) ? cur : [...cur, id]) : cur.filter((x) => x !== id);
    if (next.length === cur.length) return;
    savePref(FOLDED_KEY, next);
    set({ foldedPanels: next });
  },
  setPanelPlace: (id, place) => {
    const s = get();
    const { home, allowed } = placementFn(id);
    if (!id || !allowed.includes(place) || panelPlace(id, s.panelPlaces) === place) return;
    const shown = panelShown(id, s);
    const { [id]: _was, ...rest } = s.panelPlaces;
    const isDefault = place === home;
    const panelPlaces: Record<string, PanelPlace> = isDefault ? rest : { ...rest, [id]: place };
    savePref(PANEL_PLACES_KEY, panelPlaces);
    // Shown where it was, it is shown where it goes.
    set({
      panelPlaces,
      ...(s.panel === id ? { panel: undefined } : {}),
      ...(s.dock === id ? { dock: undefined, dockMaximized: false } : {}),
    });
    if (s.panel === id) savePref('panel', null);
    if (s.dock === id) savePref(DOCK_KEY, null);
    if (shown) get().setPanel(id);
  },
  setPanelWidth: (w) => {
    const width = clampPanel(w);
    if (width === get().panelWidth) return;
    savePref(PANEL_WIDTH_KEY, width);
    set({ panelWidth: width });
  },
  setPanelScope: (key, pin) => {
    const { [key]: _was, ...rest } = get().panelScopes;
    const panelScopes = pin ? { ...rest, [key]: pin } : rest;
    savePref(PANEL_SCOPES_KEY, panelScopes);
    set({ panelScopes });
  },
  setRenaming: (renaming) => set({ renaming }),
  setStatusWidgetVisible: (id, visible) => {
    const cur = get().hiddenStatusWidgets;
    const next = visible ? cur.filter((x) => x !== id) : cur.includes(id) ? cur : [...cur, id];
    if (next === cur) return;
    savePref('hiddenStatusWidgets', next);
    set({ hiddenStatusWidgets: next });
  },
  toggleStatusWidget: (id) => {
    const hidden = get().hiddenStatusWidgets.includes(id);
    get().setStatusWidgetVisible(id, hidden);
  },
  showAllStatusWidgets: () => {
    if (!get().hiddenStatusWidgets.length) return;
    savePref('hiddenStatusWidgets', []);
    set({ hiddenStatusWidgets: [] });
  },
  setRailOrder: (order) => {
    const next = [...new Set(order.filter((x) => typeof x === 'string' && x))];
    savePref('railOrder', next);
    set({ railOrder: next });
  },
  setRailPanelVisible: (id, visible) => {
    const cur = get().hiddenRailPanels;
    const next = visible ? cur.filter((x) => x !== id) : cur.includes(id) ? cur : [...cur, id];
    if (next === cur) return;
    savePref('hiddenRailPanels', next);
    set({ hiddenRailPanels: next });
  },
  toggleRailPanel: (id) => {
    const hidden = get().hiddenRailPanels.includes(id);
    get().setRailPanelVisible(id, hidden);
  },
  showAllRailPanels: () => {
    if (!get().hiddenRailPanels.length) return;
    savePref('hiddenRailPanels', []);
    set({ hiddenRailPanels: [] });
  },
  resetRailOrder: () => {
    if (!get().railOrder.length) return;
    savePref('railOrder', []);
    set({ railOrder: [] });
  },
  sshLogin: true,
  toast: (msg, action, ttl, kind) => {
    const id = ++toastSeq;
    set((s) => ({ toasts: [...s.toasts, { id, msg, action, kind }] }));
    // A toast with an action waits longer for the click.
    if (!action?.sticky) armToast(id, action?.ttl ?? ttl ?? (action ? 15000 : 5000), action);
    return id;
  },
}));

// The toasts' clocks. They stop while the pointer or the keyboard is on the
// toasts (pauseToasts), so an Undo does not leave while the user reaches
// for it, and run again when it leaves (resumeToasts).
interface ToastClock {
  timer?: ReturnType<typeof setTimeout>;
  /** When it closes (Date.now()) while its clock runs. */
  due: number;
  /** The time it has left while its clock is stopped. */
  left: number;
  action?: ToastAction;
}
const toastClocks = new Map<number, ToastClock>();
let toastsPaused = false;
let pauseEnd: ReturnType<typeof setTimeout> | undefined;

/** The longest the toasts' clocks stay stopped: a pointer left on a toast
 * does not keep a closed pane's terminals running for ever. */
export const TOAST_PAUSE_MAX = 30_000;
/** What a toast has left, at least, once its clock runs again. */
export const TOAST_RESUME_MIN = 2000;

function armToast(id: number, ms: number, action?: ToastAction) {
  const clock: ToastClock = { due: Date.now() + ms, left: ms, action };
  toastClocks.set(id, clock);
  if (toastsPaused) return;
  clock.timer = setTimeout(() => {
    toastClocks.delete(id);
    // Its time ran out: the notification history keeps it as unseen.
    markToastLeaving(id, 'expired');
    useStore.setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
  }, ms);
}

const toastShown = (id: number) => useStore.getState().toasts.some((t) => t.id === id);

/** Stops the toasts' clocks (at most TOAST_PAUSE_MAX). */
export function pauseToasts() {
  if (toastsPaused) return;
  toastsPaused = true;
  const now = Date.now();
  for (const [id, clock] of toastClocks) {
    clearTimeout(clock.timer);
    clock.timer = undefined;
    // Dismissed meanwhile: nothing to keep.
    if (!toastShown(id)) {
      toastClocks.delete(id);
      continue;
    }
    clock.left = Math.max(0, clock.due - now);
    clock.action?.hold?.(true, clock.left);
  }
  pauseEnd = setTimeout(resumeToasts, TOAST_PAUSE_MAX);
}

/** Runs the toasts' clocks again, each with the time it had left (and no
 * less than TOAST_RESUME_MIN). */
export function resumeToasts() {
  if (!toastsPaused) return;
  toastsPaused = false;
  clearTimeout(pauseEnd);
  pauseEnd = undefined;
  for (const [id, clock] of [...toastClocks]) {
    toastClocks.delete(id);
    // Dismissed while stopped: what waited with it waits no longer.
    if (!toastShown(id)) {
      clock.action?.hold?.(false, clock.left);
      continue;
    }
    const left = Math.max(clock.left, TOAST_RESUME_MIN);
    armToast(id, left, clock.action);
    clock.action?.hold?.(false, left);
  }
}

// The last toast dismissed under the pointer takes its element away, and
// with it the event that would say the pointer left.
useStore.subscribe((s) => {
  if (toastsPaused && !s.toasts.length) resumeToasts();
});

// The kit's toasts (ui/toast.ts: undoToast, copyWithFeedback) are these.
setToastSink((msg, action, ttl, kind) => useStore.getState().toast(msg, action, ttl, kind));
// An Undo taken from the undo history takes its toast away.
setToastDismiss((id) =>
  useStore.setState((s) => (s.toasts.some((x) => x.id === id) ? { toasts: s.toasts.filter((x) => x.id !== id) } : s)),
);

/** Orders items by saved railOrder (unknown ids stay in their natural order). */
export function orderRailItems<T extends { id: string }>(items: readonly T[], order: readonly string[]): T[] {
  if (!order.length) return [...items];
  const rank = new Map(order.map((id, i) => [id, i]));
  return items
    .map((item, idx) => ({ item, idx, r: rank.get(item.id) ?? Infinity }))
    .sort((a, b) => a.r - b.r || a.idx - b.idx)
    .map((x) => x.item);
}

/** Puts `id` at insertion slot `slot` of a group of the rail (`groupIds`, the
 * ids it shows in order), from that group (moveRailId) or from the other:
 * then before the item at the slot, or after the group's last, or at the
 * end when the group shows none. */
export function placeRailId(fullOrder: readonly string[], groupIds: readonly string[], id: string, slot: number): string[] {
  if (groupIds.includes(id)) return moveRailId(fullOrder, groupIds, id, slot);
  const out = fullOrder.filter((x) => x !== id);
  const clamped = Math.max(0, Math.min(groupIds.length, slot));
  const before = groupIds[clamped];
  const after = groupIds[clamped - 1];
  const at = before !== undefined ? out.indexOf(before) : after !== undefined ? out.indexOf(after) + 1 : out.length;
  out.splice(at < 0 ? out.length : at, 0, id);
  return out;
}

/** Moves `id` to insertion slot `slot` among `visibleIds`, preserving any hidden
 * ids from `fullOrder` in place relative to their neighbors. */
export function moveRailId(fullOrder: readonly string[], visibleIds: readonly string[], id: string, slot: number): string[] {
  const fromVis = visibleIds.indexOf(id);
  if (fromVis < 0) return [...fullOrder];
  const clamped = Math.max(0, Math.min(visibleIds.length, slot));
  if (clamped === fromVis || clamped === fromVis + 1) return [...fullOrder];
  const nextVis = visibleIds.filter((x) => x !== id);
  const insertAt = clamped > fromVis ? clamped - 1 : clamped;
  nextVis.splice(insertAt, 0, id);
  // Splice the reordered visible ids back into the slots they occupied in fullOrder.
  const visSet = new Set(visibleIds);
  let k = 0;
  const out = fullOrder.map((x) => (visSet.has(x) ? nextVis[k++]! : x));
  while (k < nextVis.length) out.push(nextVis[k++]!);
  return out;
}

/** Keeps the shown machine one that exists: the one shown last, else the
 * local machine, else the first. */
function selectionFor(current: string | undefined, machines: UIState['machines'], order: string[]): Partial<UIState> {
  if (current && Object.hasOwn(machines, current)) return {};
  const saved = loadPref<unknown>('machine', undefined);
  const machineId =
    typeof saved === 'string' && Object.hasOwn(machines, saved) ? saved : (order.find((m) => machines[m]?.kind === 'local') ?? order[0]);
  return { machineId };
}

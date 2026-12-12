import { create } from 'zustand';
import type { MachineState } from '../lib/machine';
import { storage } from '../brand';
import { setToastDismiss, setToastSink, type KitToastKind } from '../ui/toast';
import { markToastLeaving } from '../ui/notifyHistory';

/** Something being renamed in place: a terminal's pane, a tab (id: the
 * workspace's id and the tab's index), a workspace, or an SSH machine. */
export interface Renaming {
  kind: 'pane' | 'tab' | 'workspace' | 'machine';
  m: string;
  id: string;
}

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

/** A pane shown alone in its tab: its machine and key (term/layout.ts paneKey). */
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
  if (saved && storage.get(SETTINGS_LAST_KEY) !== JSON.stringify(saved.view)) savePref(SETTINGS_LAST_KEY, saved.view);
  // The page each machine's settings showed last: the machine's menu opens
  // them there again (lastMachinePage); a link to a machine's settings
  // without a page still shows their first page.
  const { page, machine } = tab?.view ?? {};
  if (page && machine) {
    const pages = loadPref<Record<string, string>>(SETTINGS_MACHINE_PAGES_KEY, {});
    if (pages[machine] !== page) savePref(SETTINGS_MACHINE_PAGES_KEY, { ...pages, [machine]: page });
  }
}

const SETTINGS_MACHINE_PAGES_KEY = 'settingsMachinePages';

/** The page a machine's settings showed last, none when never shown. */
export function lastMachinePage(machine: string): string | undefined {
  const page = loadPref<Record<string, unknown>>(SETTINGS_MACHINE_PAGES_KEY, {})[machine];
  return typeof page === 'string' && page ? page : undefined;
}

/** The page and scope the settings tab showed last, open or closed since. */
export function lastSettingsView(): SettingsView {
  const raw = loadPref<unknown>(SETTINGS_LAST_KEY, null);
  const v = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const str = (x: unknown) => (typeof x === 'string' && x ? x : undefined);
  const page = str(v.page);
  const machine = str(v.machine);
  return { ...(page ? { page } : {}), ...(machine ? { machine } : {}) };
}

/** The settings tab saved last, when what is saved is one. */
export function loadSettingsTab(): SettingsTab | undefined {
  const raw = loadPref<unknown>(SETTINGS_TAB_KEY, null);
  if (!raw || typeof raw !== 'object') return undefined;
  const { view, active } = raw as { view?: unknown; active?: unknown };
  const v = view && typeof view === 'object' ? (view as Record<string, unknown>) : {};
  const str = (x: unknown) => (typeof x === 'string' && x ? x : undefined);
  const page = str(v.page);
  const machine = str(v.machine);
  return { view: { ...(page ? { page } : {}), ...(machine ? { machine } : {}) }, active: active === true };
}

/** The sidebar's default width and the range it can be dragged in. */
export const SIDEBAR_WIDTH = { def: 260, min: 180, max: 520 };
/** The right sidebar's (plugins' panels), one width for every panel: each
 * panel lays out at the least. */
export const PANEL_WIDTH = { def: 320, min: 260, max: 720 };
/** The dock's (the panel under the panes) default height and the range it
 * can be dragged in; the page keeps room for the panes above it besides. */
export const DOCK_HEIGHT = { def: 240, min: 120, max: 1200 };

/** Where a panel is shown: in the right sidebar, or in the dock under the
 * panes. Every panel can be in either; plugins do not choose. */
export type PanelPlace = 'right' | 'bottom';

export interface UIState {
  connected: boolean;
  order: string[];
  machines: Record<string, MachineState>;

  /** The machine shown. Its workspaces, tabs and focus are in its layout
   * document, shared with every client (state/terms.ts). */
  machineId?: string;
  /** The workspace the machine's layout selects. */
  workspaceId?: string;
  /** A pane shown alone in its tab, per browser. */
  zoomed?: PaneRef;

  sidebarOpen: boolean;
  palette?: 'commands' | 'workspaces';
  /** The settings tab when open: its page and scope (a machine's id, or
   * none for the user's settings), and whether it is the tab shown. */
  settingsTab?: SettingsTab;
  /** The sidebar's width in pixels. */
  sidebarWidth: number;
  /** The panel the right sidebar shows (web/src/plugins), none while it is hidden. */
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
  /** The panels placed at the bottom; any other is at the right. Kept in
   * this browser. */
  panelPlaces: Record<string, PanelPlace>;
  /** Where a panel was shown last: the group of the rail a swipe steps
   * through. */
  lastPlace: PanelPlace;
  /** What each panel instance (`<panel>#<instance>`: the sidebar's, or a
   * pane's) is pinned to; one not listed follows the pane
   * (state/panelScope.ts). Kept in this browser. */
  panelScopes: Record<string, PanelScopePin>;
  renaming?: Renaming;
  toasts: Toast[];
  auth?: string;
  /** Machines with a terminal core action (start, stop, restart) under way. */
  hcBusy: Record<string, true>;
  setHcBusy(m: string, busy: boolean): void;
  /** The Add Machine dialog is open (components/AddMachineDialog.tsx). */
  addMachine: boolean;
  /** The user's level (/api/config) is below operate: the UI only shows
   * and offers no changes (view only, access.ts canOperate). */
  viewOnly: boolean;
  /** The hub can hold an interactive ssh login (not on Windows, whose ssh
   * shares no connections): the sidebar offers Sign in. */
  sshLogin: boolean;

  setConnected(c: boolean): void;
  setMachines(list: MachineState[]): void;
  upsertMachine(st: MachineState): void;
  replaceMachine(oldId: string, next: MachineState): void;
  selectMachine(m: string): void;
  setWorkspace(ws: string | undefined): void;
  setZoomed(z: PaneRef | undefined): void;
  toggleSidebar(): void;
  setPalette(p: UIState['palette']): void;
  /** Opens the settings tab and shows it, on a page, in a scope, at a row;
   * an empty view shows the open tab as it is. False closes the tab. */
  openSettings(view: SettingsView | false): void;
  /** Shows the open settings tab (true), or the layout's selected tab again
   * (false), leaving the settings tab in the bar. */
  showSettingsTab(active: boolean): void;
  /** Changes what the open settings tab shows (its page, scope, search). */
  setSettingsView(patch: Partial<SettingsView>): void;
  setSidebarWidth(w: number): void;
  /** Shows a panel where it is placed: in the right sidebar, or in the dock
   * when it is at the bottom; undefined hides the right sidebar. */
  setPanel(id: string | undefined): void;
  setPanelWidth(w: number): void;
  /** Shows a panel placed at the bottom in the dock (one at the right goes
   * to the right sidebar), or hides the dock (undefined). */
  setDock(id: string | undefined): void;
  setDockHeight(h: number): void;
  setDockMaximized(on: boolean): void;
  /** Places a panel at the right or the bottom; shown, it goes along. */
  setPanelPlace(id: string, place: PanelPlace): void;
  /** Pins a panel instance's scope, or (undefined) lets it follow again. */
  setPanelScope(key: string, pin: PanelScopePin | undefined): void;
  setRenaming(r: Renaming | undefined): void;
  /** Shows a toast for ttl ms (default: 5 s, 15 s with an action, or the
   * action's own) and returns its id. */
  toast(msg: string, action?: ToastAction, ttl?: number, kind?: ToastKind): number;
  openAuth(m?: string): void;
  openAddMachine(open: boolean): void;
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
  setViewOnly(v: boolean): void;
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

export function savePref(key: string, v: unknown) {
  storage.set(key, JSON.stringify(v));
}

dropOldPrefs();

const PANEL_WIDTH_KEY = 'panelWidth';
const PANEL_SCOPES_KEY = 'panelScopes';
const PANEL_PLACES_KEY = 'panelPlaces';
const DOCK_KEY = 'dock';
const DOCK_HEIGHT_KEY = 'dockHeight';

let panelDefaultPlaceFn: (id: string) => PanelPlace = () => 'right';

/** Registers a lookup for a panel's default placement (set by plugins/registry.ts)
 * and reconciles any persisted panel/dock state against the resolved placements. */
export function setPanelDefaultPlace(fn: (id: string) => PanelPlace): void {
  panelDefaultPlaceFn = fn;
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

/** Where a panel is placed: user override if stored, else its default ('right' unless declared 'bottom'). */
export function panelPlace(id: string, places: Readonly<Record<string, PanelPlace>> = useStore.getState().panelPlaces): PanelPlace {
  const explicit = places[id];
  if (explicit === 'bottom' || explicit === 'right') return explicit;
  return panelDefaultPlaceFn(id);
}

/** Whether a panel is shown, in the right sidebar or in the dock. */
export function panelShown(id: string, s: Pick<UIState, 'panel' | 'dock'> = useStore.getState()): boolean {
  return s.panel === id || s.dock === id;
}

/** Explicit panel placement overrides as saved (panel id → 'right' | 'bottom'). */
function loadPlaces(): Record<string, PanelPlace> {
  const raw = loadPref<unknown>(PANEL_PLACES_KEY, {});
  const out: Record<string, PanelPlace> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [id, place] of Object.entries(raw)) {
      if (id && (place === 'bottom' || place === 'right')) out[id] = place;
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
  const str = (x: unknown) => (typeof x === 'string' && x ? x : undefined);
  const panel = str(loadPref<unknown>('panel', null));
  const dock = str(loadPref<unknown>(DOCK_KEY, null));
  return {
    panel: panel && places[panel] !== 'bottom' ? panel : undefined,
    dock: dock && places[dock] !== 'right' ? dock : undefined,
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

export const useStore = create<UIState>((set, get) => ({
  connected: false,
  order: [],
  machines: {},
  sidebarOpen: loadPref('sidebarOpen', true),
  sidebarWidth: loadPref('sidebarWidth', SIDEBAR_WIDTH.def),
  panel: shownAtLoad.panel,
  lastPanel: loadPref<string | null>('lastPanel', null) ?? undefined,
  panelWidth: loadPanelWidth(),
  dock: shownAtLoad.dock,
  lastDock: shownAtLoad.dock,
  dockHeight: loadDockHeight(),
  dockMaximized: false,
  panelPlaces: placesAtLoad,
  lastPlace: shownAtLoad.dock && !shownAtLoad.panel ? 'bottom' : 'right',
  panelScopes: loadPref<Record<string, PanelScopePin>>(PANEL_SCOPES_KEY, {}),
  // The pane shown alone in its tab comes back with the page (a pane that
  // is gone by then is no longer zoomed: Workspace.tsx).
  zoomed: loadZoomed(),
  hiddenStatusWidgets: loadPref<string[]>('hiddenStatusWidgets', []),
  railOrder: loadPref<string[]>('railOrder', []),
  hiddenRailPanels: loadPref<string[]>('hiddenRailPanels', []),
  toasts: [],

  setConnected: (connected) => set({ connected }),
  setMachines: (list) => {
    const machines: Record<string, MachineState> = {};
    for (const m of list) machines[m.id] = m;
    set({ machines, order: list.map((m) => m.id) });
    ensureSelection(set, get);
  },
  upsertMachine: (st) => {
    set((s) => ({ machines: { ...s.machines, [st.id]: st }, order: s.order.includes(st.id) ? s.order : [...s.order, st.id] }));
    ensureSelection(set, get);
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
      const patch: Partial<UIState> = { machines, order };
      if (s.machineId === oldId) {
        savePref('machine', next.id);
        patch.machineId = next.id;
        patch.workspaceId = undefined;
      }
      return patch;
    });
    ensureSelection(set, get);
  },
  selectMachine: (m) => {
    if (get().machineId === m) return;
    savePref('machine', m);
    set({ machineId: m, workspaceId: undefined });
  },
  setWorkspace: (workspaceId) => {
    if (get().workspaceId !== workspaceId) set({ workspaceId });
  },
  setZoomed: (zoomed) => {
    savePref('zoomed', zoomed ?? null);
    set({ zoomed });
  },
  toggleSidebar: () => {
    const v = !get().sidebarOpen;
    savePref('sidebarOpen', v);
    set({ sidebarOpen: v });
  },
  setPalette: (palette) => set({ palette }),
  settingsTab: loadSettingsTab(),
  openSettings: (view) => {
    const cur = get().settingsTab;
    let next: SettingsTab | undefined;
    if (view === false) next = undefined;
    // Asked for nothing in particular: the open tab as it was, or the page
    // and scope it showed when it was closed.
    else if (!view.page && !view.machine && !view.row && !view.query)
      next = cur ? { ...cur, active: true } : { view: lastSettingsView(), active: true };
    else next = { view: { ...view }, active: true };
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
    const width = Math.round(Math.min(SIDEBAR_WIDTH.max, Math.max(SIDEBAR_WIDTH.min, w)));
    if (width === get().sidebarWidth) return;
    savePref('sidebarWidth', width);
    set({ sidebarWidth: width });
  },
  setPanel: (panel) => {
    // A panel placed at the bottom shows in the dock, whoever asks.
    if (panel && panelPlace(panel, get().panelPlaces) === 'bottom') return get().setDock(panel);
    savePref('panel', panel ?? null);
    if (panel) savePref('lastPanel', panel);
    // The width stays: switching panels never moves the panes.
    set(panel ? { panel, lastPanel: panel, lastPlace: 'right' } : { panel: undefined });
  },
  setDock: (dock) => {
    if (dock && panelPlace(dock, get().panelPlaces) === 'right') return get().setPanel(dock);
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
  setPanelPlace: (id, place) => {
    const s = get();
    if (!id || panelPlace(id, s.panelPlaces) === place) return;
    const { [id]: _was, ...rest } = s.panelPlaces;
    const isDefault = place === panelDefaultPlaceFn(id);
    const panelPlaces: Record<string, PanelPlace> = isDefault ? rest : { ...rest, [id]: place };
    savePref(PANEL_PLACES_KEY, panelPlaces);
    set({ panelPlaces });
    // Shown where it was, it is shown where it goes.
    if (place === 'bottom' && s.panel === id) {
      get().setPanel(undefined);
      get().setDock(id);
    } else if (place === 'right' && s.dock === id) {
      get().setDock(undefined);
      get().setPanel(id);
    }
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
  openAuth: (auth) => set({ auth }),
  hcBusy: {},
  setHcBusy: (m, busy) =>
    set((s) => {
      const hcBusy = { ...s.hcBusy };
      if (busy) hcBusy[m] = true;
      else delete hcBusy[m];
      return { hcBusy };
    }),
  addMachine: false,
  openAddMachine: (addMachine) => set({ addMachine }),
  viewOnly: false,
  setViewOnly: (viewOnly) => set({ viewOnly }),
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

type Setter = (p: Partial<UIState>) => void;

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
function ensureSelection(set: Setter, get: () => UIState) {
  const s = get();
  if (s.machineId && s.machines[s.machineId]) return;
  const saved = loadPref<string | undefined>('machine', undefined);
  const id = [saved, ...s.order.filter((m) => s.machines[m]?.kind === 'local'), ...s.order].find((m) => m && s.machines[m]);
  if (id) set({ machineId: id, workspaceId: undefined });
}

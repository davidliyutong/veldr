import { create } from 'zustand';
import type { MachineState } from '../lib/machine';
import { storage } from '../brand';
import { setToastSink } from '../ui/toast';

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

/** How a toast looks: plain, or with the icon and bar of a warning or a
 * failure. Only these two have a color: most toasts report something done. */
export type ToastKind = 'info' | 'warning' | 'error';

export type ToastPosition = 'bottom-right' | 'bottom-left';

export interface Toast {
  id: number;
  msg: string;
  kind?: ToastKind;
  position?: ToastPosition;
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
/** The right sidebar's (plugins' panels). */
export const PANEL_WIDTH = { def: 320, min: 220, max: 720 };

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
  panelWidth: number;
  renaming?: Renaming;
  toasts: Toast[];
  auth?: string;
  /** Machines with a terminal core action (start, stop, restart) under way. */
  hcBusy: Record<string, true>;
  setHcBusy(m: string, busy: boolean): void;
  /** The add-machine dialog is open. */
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
  /** Shows a panel in the right sidebar, or hides it (undefined). */
  setPanel(id: string | undefined): void;
  setPanelWidth(w: number): void;
  setRenaming(r: Renaming | undefined): void;
  /** Shows a toast for ttl ms (default: 5 s, 15 s with an action, or the
   * action's own) and returns its id. */
  toast(msg: string, action?: ToastAction, ttl?: number, kind?: ToastKind, position?: ToastPosition): number;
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

/** What earlier versions kept in the browser for the VS Code panel beside
 * the panes, which VS Code panes replaced: dropped once. */
const DROPPED_PREFS = ['docks', 'dockWidth', 'dockHeight'];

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

const PANEL_WIDTHS_KEY = 'panelWidths';

/** The width of a panel of the right sidebar: its own once it was sized,
 * else the one last given to any panel. */
function panelWidthOf(panel: string | undefined): number {
  const own = panel ? loadPref<Record<string, number>>(PANEL_WIDTHS_KEY, {})[panel] : undefined;
  const w = typeof own === 'number' && Number.isFinite(own) ? own : loadPref('panelWidth', PANEL_WIDTH.def);
  return Math.min(PANEL_WIDTH.max, Math.max(PANEL_WIDTH.min, w));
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
  panel: loadPref<string | null>('panel', null) ?? undefined,
  lastPanel: loadPref<string | null>('lastPanel', null) ?? undefined,
  panelWidth: panelWidthOf(loadPref<string | null>('panel', null) ?? undefined),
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
    savePref('panel', panel ?? null);
    if (panel) savePref('lastPanel', panel);
    // Each panel has the width it was given: a diff's is not a file tree's.
    set(panel ? { panel, lastPanel: panel, panelWidth: panelWidthOf(panel) } : { panel: undefined });
  },
  setPanelWidth: (w) => {
    const width = Math.round(Math.min(PANEL_WIDTH.max, Math.max(PANEL_WIDTH.min, w)));
    if (width === get().panelWidth) return;
    const panel = get().panel;
    // The panel's own width, and the one a panel never sized starts with.
    if (panel) savePref(PANEL_WIDTHS_KEY, { ...loadPref<Record<string, number>>(PANEL_WIDTHS_KEY, {}), [panel]: width });
    savePref('panelWidth', width);
    set({ panelWidth: width });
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
  toast: (msg, action, ttl, kind, position) => {
    const id = ++toastSeq;
    set((s) => ({ toasts: [...s.toasts, { id, msg, action, kind, position }] }));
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

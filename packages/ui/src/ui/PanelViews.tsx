import { commandWindow, isHtmlElement, useWindow, mainWindow } from '../window';
// A panel's views (docs/features/52-ui-components.md#panels): each tab of a
// panel's header is a view, and a view can leave the tabs for a section of
// its own, stacked with the tab area above or below it, as VS Code stacks the
// views of a view container (Git's History under its Changes).
//
// - A tab dragged onto the panel's body and released on the upper or lower
//   half of the tab area or of a section becomes a section there; a
//   section's header dragged there moves it, and dragged back onto the row
//   of tabs makes it a tab again (the one shown). The target is drawn with
//   the kit's drop look, and the line by the pointer says what releasing does
//   (DropTarget.tsx), as every drop says it. The menus' way, for the
//   keyboard too: a tab's menu has Show Separately Below; a section's (its
//   "⋯", a right click, the menu key or Shift+F10 on its header) Move Back to
//   Tabs, Move Up and Move Down.
// - The tab area keeps one view at least and shows the tab chosen; the
//   header's first row is the tab shown's with the panel's own. While there
//   are sections the tab area's row of tabs (with the tab shown's scope and
//   filter) is at its own top, so a section can stand above it, and the
//   header's rows keep what the panel says of its own (its scope); without
//   sections the tabs are the header's second row, as in any panel.
// - A section's header is one line: a chevron that folds it to that line,
//   its name and count, then the view's actions, New and Select, folding into
//   its "⋯" after which come the view's menu and the section's items. The
//   bars between the parts are dragged to share the height; a double click
//   shares it evenly. A part has a least height; a folded section is its
//   header.
// - A view says what it owns of a header with usePanelHeader wherever it is
//   drawn: each view has a store of its own, given to it as its header's
//   (PanelHeaderSlot), read by the panel's header while it is the tab shown
//   and by its section's header while it has a section. Its PanelActions draw
//   in the panel's header only while it is the tab shown.
// - The arrangement is the panel's in this browser: panelViews keeps, by
//   panel id, the sections' view ids from top to bottom with TAB_AREA where
//   the tab area stands; panelViewState the heights shared and the sections
//   folded. Views the panel does not have are dropped. Every place the panel
//   is drawn (the sidebar, the dock, a pane) draws the same arrangement.
//
// The drag is the kit's own: drag.ts reaches the app's store, which nothing
// the kit's index loads may (renderer-layers.ts); it keeps drag.ts's
// threshold, ghost, Escape and swallowed click.
import {
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, type LucideIcon } from 'lucide-react';
import { storage } from '@workspace/client-core/brand';
import { parsePreference } from '@workspace/client-core/preferences';
import { restoreRecord } from '../lib/persistentState';
import { openMenu, type MenuEntry } from '../contextMenu';
import { DragClass } from './dragClass';
import { t } from '../i18n/kit';
import { ActionBar } from './ActionBar';
import { hideDropHint, showDropHint } from './DropTarget';
import { registerFloat } from './overlay';
import { PanelActionsSlot } from './PanelActions';
import {
  createPanelHeaderStore,
  PanelHeaderRows,
  PanelHeaderSlot,
  PanelShownContext,
  panelHeaderItems,
  usePanelHeader,
  usePanelHeaderConfig,
  usePanelShown,
  type PanelHeaderConfig,
  type PanelHeaderStore,
  type PanelTabsProps,
} from './PanelHeader';
import { Tooltip } from './Tooltip';
import { useContextMenuTrigger } from './useContextMenuTrigger';

/** One of a panel's views: a tab, or a section of its own. */
export interface PanelView<Id extends string = string> {
  /** Unique in the panel, the same over time: the arrangement keeps it. */
  id: Id;
  /** Its name, the tab's text and the section's title. */
  label: string;
  icon?: LucideIcon;
  /** A count after its name. */
  badge?: number | string;
  /** More than its name says, in the tab's Tooltip. */
  hint?: string;
  /** Its content, which says its part of a header with usePanelHeader. */
  render(): ReactNode;
}

export interface PanelViewsProps<Id extends string = string> {
  /** The panel's id: its arrangement is kept under it. */
  id: string;
  views: readonly PanelView<Id>[];
  /** The tab chosen (the panel keeps it); one that has a section, or none,
   * shows the tab area's first. */
  value: NoInfer<Id>;
  onChange(id: NoInfer<Id>): void;
  /** The tab list's accessible name. */
  label: string;
  /** Ties each tab to its content (`${idBase}-panel-${id}`, a section's
   * body too). */
  idBase?: string;
  /** What the panel owns of its header whichever tab is shown: its actions
   * after the tab's, its New where the tab has none, its menu after the
   * tab's, its scope before the tab's. */
  header?: PanelHeaderConfig;
  className?: string;
  /** Each view's content box (the tab area's and every section's). */
  bodyClassName?: string;
  /** Lazily keep visited tab views mounted (hidden/inert) across tab switches
   * so returning to a tab preserves its DOM and scroll state. Folded stacked
   * sections still unmount. */
  keepMounted?: boolean;
}

/** Where the tab area stands in a panel's arrangement. */
export const TAB_AREA = '*';
/** The browser's keys of the arrangements and of their heights and folds. */
export const PANEL_VIEWS_KEY = 'panelViews';
export const PANEL_VIEW_STATE_KEY = 'panelViewState';

interface ViewState {
  /** Each part's share of the height (its flex-grow), 1 when not given. */
  sizes: Record<string, number>;
  /** The sections folded to their header. */
  folded: string[];
}

// ---- the arrangement ----

/** A panel's arrangement as it can be drawn, from what was kept: the views
 * it has once each, the tab area once (first when not named), and one view
 * left in the tabs at least (the last sections go back first). */
export function arrangement(saved: unknown, ids: readonly string[]): string[] {
  const known = new Set(ids);
  const out: string[] = [];
  let area = false;
  if (Array.isArray(saved)) {
    for (const x of saved) {
      if (x === TAB_AREA) {
        if (!area) out.push(x);
        area = true;
      } else if (typeof x === 'string' && known.has(x) && !out.includes(x)) out.push(x);
    }
  }
  if (!area) out.unshift(TAB_AREA);
  while (ids.length && out.length > ids.length) {
    const last = out.findLastIndex((x) => x !== TAB_AREA);
    out.splice(last, 1);
  }
  return out;
}

/** The arrangement with view id as a section above or below the part at
 * (a section's view or TAB_AREA), out of the tabs or moved. */
export function placeView(order: readonly string[], id: string, at: string, side: 'above' | 'below'): string[] {
  if (id === at) return [...order];
  const rest = order.filter((x) => x !== id);
  const i = rest.indexOf(at);
  if (i < 0) return [...order];
  rest.splice(side === 'above' ? i : i + 1, 0, id);
  return rest;
}

/** The arrangement with section id moved one place up (-1) or down (1),
 * past the tab area too. */
export function moveView(order: readonly string[], id: string, step: -1 | 1): string[] {
  const out = [...order];
  const i = out.indexOf(id);
  const j = i + step;
  if (i < 0 || j < 0 || j >= out.length) return out;
  [out[i], out[j]] = [out[j], out[i]];
  return out;
}

const sameOrder = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

// @state panel-views | Browser and panel id | panel, available views or arrangement changes | restore known sections, folds and height shares | cancel the old pointer and discard its preview | PanelViews
// @state-input browser-preferences | Read and update this panel's share of the saved arrangements

const listeners = new Set<() => void>();
const notify = () => {
  for (const l of listeners) l();
};
const subscribe = (fn: () => void) => {
  if (!listeners.size) mainWindow().addEventListener('storage', notify);
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
    if (!listeners.size) mainWindow().removeEventListener('storage', notify);
  };
};

function writeOne(key: string, panel: string, value: unknown) {
  const all = { ...restoreRecord(storage.read(key)), [panel]: value };
  if (value === undefined) delete all[panel];
  storage.write(key, Object.keys(all).length ? all : undefined);
  notify();
}

/** A key's stored text, the same string while it does not change. */
const useStored = (key: string) => useSyncExternalStore(subscribe, () => storage.get(key));

const panelValue = (raw: string | null, id: string) => restoreRecord(parsePreference(raw))[id];

function readOrder(id: string, ids: readonly string[], raw = storage.get(PANEL_VIEWS_KEY)) {
  return arrangement(panelValue(raw, id), ids);
}

function viewState(id: string, raw = storage.get(PANEL_VIEW_STATE_KEY)): ViewState {
  const o = restoreRecord(panelValue(raw, id));
  const sizes: Record<string, number> = Object.create(null);
  for (const [k, w] of Object.entries(restoreRecord(o.sizes))) {
    if (typeof w === 'number' && Number.isFinite(w) && w > 0) sizes[k] = w;
  }
  const folded = Array.isArray(o.folded) ? o.folded.filter((x): x is string => typeof x === 'string') : [];
  return { sizes, folded };
}

// ---- the drag ----

// One physical pointer owns the window's drag hint and cursor. Retire the
// listeners before applying a drop: it can replace the originating layout.
let gesture: { owner: symbol; pointer: number; cancel(): void } | undefined;

function trackPointer(
  owner: symbol,
  pointer: number,
  move: (e: PointerEvent) => void,
  end: (release?: PointerEvent) => void,
  started = () => true,
) {
  if (gesture && gesture.pointer !== pointer) return false;
  gesture?.cancel();
  const controller = new (commandWindow().AbortController)();
  const { signal } = controller;
  const options = { signal, capture: true };
  const finish = (release?: PointerEvent) => {
    if (signal.aborted) return;
    controller.abort();
    gesture = undefined;
    end(release);
  };
  const cancel = () => finish();
  gesture = { owner, pointer, cancel };
  const follow = (f: (ev: PointerEvent) => void) => (ev: PointerEvent) => {
    if (!signal.aborted && ev.pointerId === pointer) f(ev);
  };
  commandWindow().addEventListener('pointermove', follow(move), options);
  commandWindow().addEventListener('pointerup', follow(finish), options);
  commandWindow().addEventListener('pointercancel', follow(cancel), options);
  commandWindow().addEventListener('lostpointercapture', follow(cancel), options);
  commandWindow().addEventListener('blur', cancel, { signal });
  commandWindow().addEventListener('pagehide', cancel, { signal });
  commandWindow().addEventListener(
    'keydown',
    (ev) => {
      if (ev.key !== 'Escape') return;
      if (started()) {
        ev.preventDefault();
        ev.stopPropagation();
      }
      cancel();
    },
    options,
  );
  return true;
}

/** Pixels the pointer moves on the screen before a press becomes a drag
 * (drag.ts DRAG_THRESHOLD). */
const DRAG_THRESHOLD = 6;

/** What releasing a view's drag over a place does. */
interface ViewTarget {
  el: HTMLElement;
  /** Its data-view-drop: the row of tabs, or the half of a part. */
  zone: 'tabs' | 'above' | 'below';
  text: string;
  apply(): void;
}

const within = (r: DOMRect, x: number, y: number) => x >= r.left && x < r.right && y >= r.top && y < r.bottom;

/** Follows a press that may become a view's drag: past the threshold its
 * ghost follows the pointer, the place under it is marked (data-view-drop)
 * with the line of what releasing does; a release there does it, Escape or
 * a cancel does nothing. */
function trackViewDrag(
  owner: symbol,
  e: ReactPointerEvent<HTMLElement>,
  label: string,
  find: (x: number, y: number) => ViewTarget | undefined,
) {
  const targetWindow = e.currentTarget.ownerDocument.defaultView ?? commandWindow();
  const start = { x: e.screenX, y: e.screenY, pointer: e.pointerId };
  let ghost: HTMLDivElement | undefined;
  let ghostHeight = 0;
  let offFloat: (() => void) | undefined;
  let target: ViewTarget | undefined;
  let pendingEv: PointerEvent | undefined;
  let raf: number | undefined;
  const mark = (next: ViewTarget | undefined) => {
    if (target && (target.el !== next?.el || target.zone !== next.zone)) delete target.el.dataset.viewDrop;
    if (next) next.el.dataset.viewDrop = next.zone;
    target = next;
  };
  const applyMove = (ev: PointerEvent) => {
    if (!ghost) return;
    ghost.style.transform = `translate(${ev.clientX + 12}px, ${ev.clientY + 8}px)`;
    const next = find(ev.clientX, ev.clientY);
    mark(next);
    if (next) showDropHint(next.text, ev.clientX + 12, ev.clientY + 8 + ghostHeight + 4, { at: true, owner: ghost });
    else hideDropHint(ghost);
  };
  const move = (ev: PointerEvent) => {
    if (!ghost) {
      if (Math.hypot(ev.screenX - start.x, ev.screenY - start.y) < DRAG_THRESHOLD) return;
      targetWindow?.document.body.classList.add(DragClass.Dragging);
      ghost = targetWindow?.document.createElement('div');
      ghost.className = 'ui-panel-views-ghost';
      ghost.dataset.float = '';
      ghost.textContent = label;
      targetWindow?.document.body.append(ghost);
      offFloat = registerFloat(ghost);
      ghostHeight = ghost.offsetHeight;
      applyMove(ev);
      return;
    }
    pendingEv = ev;
    if (raf === undefined) {
      raf = targetWindow.requestAnimationFrame(() => {
        raf = undefined;
        const next = pendingEv;
        pendingEv = undefined;
        if (next) applyMove(next);
      });
    }
  };
  const end = (release?: PointerEvent) => {
    if (raf !== undefined) {
      targetWindow.cancelAnimationFrame(raf);
      raf = undefined;
    }
    const pending = pendingEv;
    pendingEv = undefined;
    if (!ghost) return;
    if (release && pending) applyMove(pending);
    const done = target;
    mark(undefined);
    hideDropHint(ghost);
    offFloat?.();
    offFloat = undefined;
    ghost.remove();
    targetWindow?.document.body.classList.remove(DragClass.Dragging);
    if (!release) return;
    // The click after a release is part of this drag.
    const swallow = (ev: MouseEvent) => {
      if ('pointerId' in ev && typeof ev.pointerId === 'number' && ev.pointerId > 0 && ev.pointerId !== start.pointer) return;
      ev.stopPropagation();
      ev.preventDefault();
    };
    targetWindow.addEventListener('click', swallow, { capture: true, once: true });
    setTimeout(() => targetWindow.removeEventListener('click', swallow, true), 0);
    const here = find(release.clientX, release.clientY);
    if (here && here.el === done?.el && here.zone === done.zone) here.apply();
  };
  trackPointer(owner, start.pointer, move, end, () => !!ghost);
}

// ---- the header ----

/** The header of the tab shown, merged with what the panel owns: rows
 * (its scope and filter, the tabs) only while there are no sections. */
export function mergeViewHeader(
  view: PanelHeaderConfig,
  panel: PanelHeaderConfig = {},
  rows: { tabs?: PanelTabsProps } | undefined,
): PanelHeaderConfig {
  const own = view.onNew ? view : panel;
  const actions = [...(view.actions ?? []), ...(panel.actions ?? [])];
  const viewScope = rows ? view.scope : undefined;
  const scope =
    panel.scope && viewScope ? (
      <>
        {panel.scope}
        {viewScope}
      </>
    ) : (
      (panel.scope ?? viewScope)
    );
  return {
    actions: actions.length ? actions : undefined,
    onNew: own.onNew,
    newLabel: own.newLabel,
    newCommand: own.newCommand,
    newDisabledReason: own.newDisabledReason,
    selection: view.selection ?? panel.selection,
    menu:
      view.menu || panel.menu
        ? () => {
            const a = view.menu?.() ?? [];
            const b = panel.menu?.() ?? [];
            return a.length && b.length ? [...a, 'sep', ...b] : [...a, ...b];
          }
        : undefined,
    tabs: rows?.tabs,
    scope,
    filter: (rows ? view.filter : undefined) ?? panel.filter,
  };
}

/** Says the panel's header: the tab shown's with the panel's own. Apart
 * from the views, whose saying it re-renders. */
function HeaderBridge({ store, panel, tabs }: { store?: PanelHeaderStore; panel?: PanelHeaderConfig; tabs?: PanelTabsProps }) {
  const own = usePanelHeaderConfig(store);
  usePanelHeader(mergeViewHeader(own, panel, tabs ? { tabs } : undefined));
  return null;
}

/** The tab area's own rows while there are sections: its tabs, then the tab
 * shown's scope and filter. */
function TabAreaRows({ store, tabs }: { store?: PanelHeaderStore; tabs: PanelTabsProps }) {
  const own = usePanelHeaderConfig(store);
  return <PanelHeaderRows tabs={tabs} selection={own.selection} scope={own.scope} filter={own.filter} />;
}

/** A section's header: the chevron, its name and count, then the view's
 * actions and its "⋯" (the view's menu, then the section's items). */
function SectionHead({
  view,
  store,
  folded,
  bodyId,
  entries,
  onToggle,
  onPointerDown,
}: {
  view: PanelView;
  store: PanelHeaderStore;
  folded: boolean;
  bodyId: string;
  entries(): MenuEntry[];
  onToggle(): void;
  onPointerDown(e: ReactPointerEvent<HTMLElement>): void;
}) {
  const own = usePanelHeaderConfig(store);
  const menu = (): MenuEntry[] => {
    const a = own.menu?.() ?? [];
    return a.length ? [...a, 'sep', ...entries()] : entries();
  };
  const trigger = useContextMenuTrigger<HTMLDivElement>((at) => openMenu(at, menu()));
  const Chevron = folded ? ChevronRight : ChevronDown;
  return (
    <div
      className="ui-panel-views-head"
      data-view-head={view.id}
      {...trigger}
      onPointerDown={(e) => {
        trigger.onPointerDown?.(e);
        onPointerDown(e);
      }}
    >
      <button
        type="button"
        className="ui-panel-views-toggle"
        aria-expanded={!folded}
        aria-controls={folded ? undefined : bodyId}
        onClick={onToggle}
      >
        <Chevron aria-hidden />
        <span className="ui-panel-views-title">{view.label}</span>
        {view.badge !== undefined && <span className="ui-panel-tab-badge">{view.badge}</span>}
      </button>
      <ActionBar
        className="ui-panel-views-actions"
        label={t('ui.panel.actions', { title: view.label })}
        items={folded ? [] : panelHeaderItems(own)}
        more={menu}
      />
    </div>
  );
}

/** A section's scope and filter, under its header. */
function SectionRows({ store }: { store: PanelHeaderStore }) {
  const own = usePanelHeaderConfig(store);
  return <PanelHeaderRows tabs={own.tabs} selection={own.selection} scope={own.scope} filter={own.filter} />;
}

/** The bar between two parts: dragged, it shares their height; a double
 * click shares the whole height evenly. */
function Sash({ onPointerDown, onReset }: { onPointerDown(e: ReactPointerEvent<HTMLDivElement>): void; onReset(): void }) {
  return (
    <Tooltip content={t('ui.views.resize')}>
      <div
        className="ui-panel-views-sash"
        role="separator"
        aria-orientation="horizontal"
        aria-label={t('ui.views.resizeLabel')}
        onPointerDown={onPointerDown}
        onDoubleClick={onReset}
      />
    </Tooltip>
  );
}

const cx = (...names: (string | false | undefined)[]) => names.filter(Boolean).join(' ') || undefined;
const EMPTY_IDS: readonly string[] = [];

function PanelViewTabSlot({
  id,
  labelledBy,
  className,
  active,
  shown,
  store,
  actionsSlot,
  children,
}: {
  id: string;
  labelledBy: string;
  className?: string;
  active: boolean;
  shown: boolean;
  store: PanelHeaderStore;
  actionsSlot: HTMLElement | null;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (active || !el) return;
    const focused = el.ownerDocument.activeElement;
    if (focused && el.contains(focused) && isHtmlElement(focused)) focused.blur();
  }, [active]);
  return (
    <div
      ref={ref}
      className={className}
      role="tabpanel"
      id={id}
      aria-labelledby={labelledBy}
      hidden={!active || undefined}
      inert={!active || undefined}
      aria-hidden={!active || undefined}
    >
      <PanelShownContext.Provider value={shown}>
        <PanelHeaderSlot.Provider value={store}>
          <PanelActionsSlot.Provider value={actionsSlot}>{children}</PanelActionsSlot.Provider>
        </PanelHeaderSlot.Provider>
      </PanelShownContext.Provider>
    </div>
  );
}

export function PanelViews<Id extends string>({
  id,
  views,
  value,
  onChange,
  label,
  idBase: givenBase,
  header,
  className,
  bodyClassName,
  keepMounted = false,
}: PanelViewsProps<Id>): ReactElement {
  const document = useWindow()?.document;
  const parentShown = usePanelShown();
  const currentActionsSlot = useContext(PanelActionsSlot);

  // The views' ids, the same while they are (the array is made anew).
  const idsKey = views.map((v) => v.id).join('\u0000');
  const ids = useMemo(() => (idsKey ? idsKey.split('\u0000') : []), [idsKey]);
  const storedOrder = useStored(PANEL_VIEWS_KEY);
  const storedState = useStored(PANEL_VIEW_STATE_KEY);
  const order = useMemo(() => readOrder(id, ids, storedOrder), [storedOrder, id, ids]);
  const state = useMemo(() => viewState(id, storedState), [storedState, id]);
  // Only this panel's changes invalidate its gestures and open menus.
  const revision = useMemo(() => JSON.stringify([order, state]), [order, state]);
  const owner = useMemo(() => Symbol(id), [id, idsKey, value, revision]);
  const mounted = useRef<symbol | undefined>(undefined);
  useLayoutEffect(() => {
    mounted.current = owner;
    return () => {
      mounted.current = undefined;
      if (gesture?.owner === owner) gesture.cancel();
    };
  }, [owner]);
  const current = () => mounted.current === owner && revision === JSON.stringify([readOrder(id, ids), viewState(id)]);
  const autoBase = useId();
  const idBase = givenBase ?? autoBase;
  const key = useId();
  const root = useRef<HTMLDivElement>(null);
  const stores = useRef(new Map<string, PanelHeaderStore>());
  const storeOf = (v: string) => {
    let s = stores.current.get(v);
    if (!s) stores.current.set(v, (s = createPanelHeaderStore()));
    return s;
  };

  const byId = new Map<string, PanelView<Id>>(views.map((v) => [v.id, v]));
  // Stored arrangements and drag targets can refer to removed views.
  const select = (id: string) => {
    const view = byId.get(id);
    if (view) onChange(view.id);
  };
  const sections = order.filter((x) => x !== TAB_AREA);
  const stacked = sections.length > 0;
  const tabViews = views.filter((v) => !sections.includes(v.id));
  const shown = tabViews.find((v) => v.id === value) ?? tabViews[0];
  const folded = new Set(state.folded);

  // Lazily retain visited tab views while keepMounted is enabled; views moved
  // to a stacked section or removed from `views` drop out immediately.
  const [visitedTabs, setVisitedTabs] = useState<readonly string[]>(() => (keepMounted && shown ? [shown.id] : EMPTY_IDS));
  const effectiveVisited = useMemo(() => {
    if (!keepMounted) return EMPTY_IDS;
    const tabIds = new Set<string>(tabViews.map((v) => v.id));
    const kept = visitedTabs.filter((vid) => tabIds.has(vid));
    if (shown && !kept.includes(shown.id)) kept.push(shown.id);
    return sameOrder(kept, visitedTabs) ? visitedTabs : kept;
  }, [keepMounted, tabViews, visitedTabs, shown?.id]);
  if (effectiveVisited !== visitedTabs) setVisitedTabs(effectiveVisited);

  // ---- changes ----
  const saveState = (s: ViewState) => writeOne(PANEL_VIEW_STATE_KEY, id, Object.keys(s.sizes).length || s.folded.length ? s : undefined);
  type Focus = { section: string } | { tab: string };
  const focusNext = useRef<Focus>(undefined);
  /** A view returning to the tabs forgets its height and fold. */
  const arrange = (next: string[], focus?: Focus) => {
    if (!current()) return false;
    focusNext.current = focus;
    const kept = new Set(next);
    const sizes = Object.fromEntries(Object.entries(state.sizes).filter(([k]) => kept.has(k)));
    const foldedNow = state.folded.filter((k) => kept.has(k));
    if (Object.keys(sizes).length !== Object.keys(state.sizes).length || foldedNow.length !== state.folded.length)
      saveState({ sizes, folded: foldedNow });
    writeOne(PANEL_VIEWS_KEY, id, next.length > 1 ? next : undefined);
    return true;
  };
  const toTabs = (v: string, focus = false) => {
    const next = order.filter((x) => x !== v);
    if (arrange(next, focus ? { tab: v } : undefined)) select(v);
  };
  const move = (v: string, step: -1 | 1) => arrange(moveView(order, v, step), { section: v });
  const toggle = (v: string) => {
    if (current()) saveState({ ...state, folded: folded.has(v) ? state.folded.filter((x) => x !== v) : [...state.folded, v] });
  };

  // What a menu's move had the keyboard on goes where the view went: its
  // section's header, or its tab (drawn by the header, maybe after this).
  useEffect(() => {
    const f = focusNext.current;
    if (!f) return;
    focusNext.current = undefined;
    const find = (): HTMLElement | undefined =>
      'section' in f
        ? (blocks()
            .find((el) => el.dataset.viewBlock === f.section)
            ?.querySelector<HTMLElement>('.ui-panel-views-toggle') ?? undefined)
        : [...(tabRow()?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])].find((el) => el.dataset.value === f.tab);
    const el = find();
    if (el) return void el.focus();
    const later = setTimeout(() => find()?.focus(), 0);
    return () => clearTimeout(later);
  });

  // ---- the drag ----
  const blocks = (): HTMLElement[] =>
    [...(root.current?.children ?? [])].filter((el): el is HTMLElement => isHtmlElement(el) && el.dataset.viewBlock !== undefined);
  const tabRow = () => [...document.querySelectorAll<HTMLElement>('[data-view-tabs]')].find((el) => el.dataset.viewTabs === key);
  const describe = (part: string, side: 'above' | 'below') =>
    part === TAB_AREA
      ? t(side === 'above' ? 'ui.views.aboveTabs' : 'ui.views.belowTabs')
      : t(side === 'above' ? 'ui.views.above' : 'ui.views.below', { name: byId.get(part)?.label ?? part });
  const findFor =
    (v: string, fromSection: boolean) =>
    (x: number, y: number): ViewTarget | undefined => {
      const row = fromSection ? tabRow() : undefined;
      if (row && within(row.getBoundingClientRect(), x, y))
        return { el: row, zone: 'tabs', text: t('ui.views.dropToTabs'), apply: () => toTabs(v) };
      for (const el of blocks()) {
        const r = el.getBoundingClientRect();
        if (!within(r, x, y)) continue;
        const part = el.dataset.viewBlock!;
        const side = y < r.top + r.height / 2 ? 'above' : 'below';
        const next = placeView(order, v, part, side);
        if (sameOrder(next, order)) return undefined;
        return { el, zone: side, text: describe(part, side), apply: () => arrange(next) };
      }
      return undefined;
    };
  const drag = (v: string, e: ReactPointerEvent<HTMLElement>, fromSection = false) => {
    if (e.button !== 0 || e.pointerType === 'touch' || !current()) return;
    if (fromSection ? (e.target as Element).closest('.ui-panel-views-actions') : tabViews.length < 2) return;
    trackViewDrag(owner, e, byId.get(v)?.label ?? v, findFor(v, fromSection));
  };

  // ---- the heights ----
  const weight = (part: string) => state.sizes[part] ?? 1;
  const open = (part: string) => part === TAB_AREA || !folded.has(part);
  /** The bar before part k: shares the height of the nearest open parts
   * above and below it. */
  const resize = (k: number) => (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !current()) return;
    const els = blocks();
    let a = k - 1;
    while (a >= 0 && !open(order[a])) a--;
    let b = k;
    while (b < order.length && !open(order[b])) b++;
    const ea = els[a];
    const eb = els[b];
    if (!ea || !eb) return;
    e.preventDefault();
    const ha = ea.getBoundingClientRect().height;
    const hb = eb.getBoundingClientRect().height;
    const total = ha + hb;
    const least = (el: HTMLElement) => parseFloat(getComputedStyle(el).minHeight) || 0;
    const [minA, minB] = [least(ea), least(eb)];
    const ownerWin = e.currentTarget.ownerDocument.defaultView ?? commandWindow();
    const w = weight(order[a]) + weight(order[b]);
    const from = e.clientY;
    let preview: { sizes: Record<string, number>; top: string; bottom: string } | undefined;
    let lastDy: number | undefined;
    let pendingY: number | undefined;
    let raf: number | undefined;
    const applyAt = (clientY: number) => {
      if (total <= 0) return;
      const dy = Math.round(clientY - from);
      if (dy === lastDy) return;
      lastDy = dy;
      const na = Math.max(minA, Math.min(total - minB, ha + dy));
      const sizes = { [order[a]]: (w * na) / total, [order[b]]: (w * (total - na)) / total };
      ea.style.flexGrow = String(sizes[order[a]]);
      eb.style.flexGrow = String(sizes[order[b]]);
      // CSS can round the preview. Only undo inline styles we still own.
      preview = { sizes, top: ea.style.flexGrow, bottom: eb.style.flexGrow };
    };
    const flush = () => {
      raf = undefined;
      if (pendingY !== undefined) {
        const y = pendingY;
        pendingY = undefined;
        applyAt(y);
      }
    };
    const onMove = (ev: PointerEvent) => {
      if (total <= 0) return;
      const dy = Math.round(ev.clientY - from);
      if (dy === lastDy && pendingY === undefined) return;
      pendingY = ev.clientY;
      if (raf === undefined) raf = ownerWin.requestAnimationFrame(flush);
    };
    const onEnd = (release?: PointerEvent) => {
      if (raf !== undefined) {
        ownerWin.cancelAnimationFrame(raf);
        raf = undefined;
      }
      if (release && (pendingY !== undefined || lastDy !== undefined)) applyAt(release.clientY);
      pendingY = undefined;
      document.body.classList.remove(DragClass.ResizingRow);
      if (!preview) return;
      const now = blocks();
      if (release && now[a] === ea && now[b] === eb && current()) {
        saveState({ ...state, sizes: { ...state.sizes, ...preview.sizes } });
      } else {
        if (ea.style.flexGrow === preview.top) ea.style.flexGrow = String(weight(order[a]));
        if (eb.style.flexGrow === preview.bottom) eb.style.flexGrow = String(weight(order[b]));
      }
    };
    if (trackPointer(owner, e.pointerId, onMove, onEnd)) document.body.classList.add(DragClass.ResizingRow);
  };
  const even = () => {
    if (current()) saveState({ ...state, sizes: {} });
  };

  // ---- the menus ----
  const tabMenu = (v: string): MenuEntry[] => {
    const last = tabViews.length < 2;
    return [
      {
        label: t('ui.views.separate'),
        disabled: last,
        disabledReason: last ? { text: t('ui.views.lastTab') } : undefined,
        run: () => {
          arrange([...order.filter((x) => x !== v), v], { section: v });
        },
      },
    ];
  };
  const sectionEntries = (v: string) => (): MenuEntry[] => {
    const i = order.indexOf(v);
    const out: MenuEntry[] = [{ label: t('ui.views.toTabs'), run: () => toTabs(v, true) }];
    if (i > 0) out.push({ label: t('ui.views.moveUp'), icon: <ArrowUp />, run: () => move(v, -1) });
    if (i < order.length - 1) out.push({ label: t('ui.views.moveDown'), icon: <ArrowDown />, run: () => move(v, 1) });
    return out;
  };

  const tabs: PanelTabsProps = {
    items: tabViews.map((v) => ({ value: v.id, label: v.label, icon: v.icon, badge: v.badge, hint: v.hint })),
    value: shown?.id ?? '',
    onChange: select,
    label,
    idBase,
    tabMenu,
    views: { key, onTabPointerDown: drag },
  };
  const shownStore = shown ? storeOf(shown.id) : undefined;

  const parts: ReactNode[] = [];
  order.forEach((part, k) => {
    if (k > 0) parts.push(<Sash key={`sash:${part}`} onPointerDown={resize(k)} onReset={even} />);
    const grow = stacked && open(part) ? { flexGrow: weight(part) } : undefined;
    if (part === TAB_AREA) {
      parts.push(
        <div key={TAB_AREA} className="ui-panel-views-block" data-view-block={TAB_AREA} style={grow}>
          {stacked && <TabAreaRows store={shownStore} tabs={tabs} />}
          {keepMounted
            ? tabViews
                .filter((v) => effectiveVisited.includes(v.id))
                .map((v) => {
                  const isActive = v.id === shown?.id;
                  return (
                    <PanelViewTabSlot
                      key={v.id}
                      id={`${idBase}-panel-${v.id}`}
                      labelledBy={`${idBase}-tab-${v.id}`}
                      className={cx('ui-panel-views-body', bodyClassName)}
                      active={isActive}
                      shown={isActive && parentShown}
                      store={storeOf(v.id)}
                      actionsSlot={isActive ? currentActionsSlot : null}
                    >
                      {v.render()}
                    </PanelViewTabSlot>
                  );
                })
            : shown && (
                <div
                  key={shown.id}
                  className={cx('ui-panel-views-body', bodyClassName)}
                  role="tabpanel"
                  id={`${idBase}-panel-${shown.id}`}
                  aria-labelledby={`${idBase}-tab-${shown.id}`}
                >
                  <PanelShownContext.Provider value={parentShown}>
                    <PanelHeaderSlot.Provider value={shownStore!}>{shown.render()}</PanelHeaderSlot.Provider>
                  </PanelShownContext.Provider>
                </div>
              )}
        </div>,
      );
      return;
    }
    const view = byId.get(part)!;
    const store = storeOf(part);
    const isFolded = folded.has(part);
    const bodyId = `${idBase}-panel-${part}`;
    parts.push(
      <section
        key={part}
        className="ui-panel-views-block"
        data-view-block={part}
        data-folded={isFolded || undefined}
        aria-label={view.label}
        style={grow}
      >
        <SectionHead
          view={view}
          store={store}
          folded={isFolded}
          bodyId={bodyId}
          entries={sectionEntries(part)}
          onToggle={() => toggle(part)}
          onPointerDown={(e) => drag(part, e, true)}
        />
        {!isFolded && (
          <>
            <SectionRows store={store} />
            <div className={cx('ui-panel-views-body', bodyClassName)} id={bodyId}>
              <PanelShownContext.Provider value={parentShown}>
                <PanelHeaderSlot.Provider value={store}>
                  <PanelActionsSlot.Provider value={null}>{view.render()}</PanelActionsSlot.Provider>
                </PanelHeaderSlot.Provider>
              </PanelShownContext.Provider>
            </div>
          </>
        )}
      </section>,
    );
  });

  return (
    <div ref={root} className={cx('ui-panel-views', className)} data-stacked={stacked || undefined}>
      <HeaderBridge store={shownStore} panel={header} tabs={stacked ? undefined : tabs} />
      {parts}
    </div>
  );
}

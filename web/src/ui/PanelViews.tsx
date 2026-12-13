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
// the kit's index loads may (kitImports.test.ts); it keeps drag.ts's
// threshold, ghost, Escape and swallowed click.
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, type LucideIcon } from 'lucide-react';
import { storage } from '../brand';
import { openMenu, type MenuEntry } from '../contextMenu';
import { DragClass } from '../workbench/dragClass';
import { t } from '../i18n/kit';
import { ActionBar } from './ActionBar';
import { hideDropHint, showDropHint } from './DropTarget';
import { PanelActionsSlot } from './PanelActions';
import {
  createPanelHeaderStore,
  PanelHeaderRows,
  PanelHeaderSlot,
  panelHeaderItems,
  usePanelHeader,
  usePanelHeaderConfig,
  type PanelHeaderConfig,
  type PanelHeaderStore,
  type PanelTabsProps,
} from './PanelHeader';
import { Tooltip } from './Tooltip';
import { useContextMenuTrigger } from './useContextMenuTrigger';

/** One of a panel's views: a tab, or a section of its own. */
export interface PanelView {
  /** Unique in the panel, the same over time: the arrangement keeps it. */
  id: string;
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

export interface PanelViewsProps {
  /** The panel's id: its arrangement is kept under it. */
  id: string;
  views: readonly PanelView[];
  /** The tab chosen (the panel keeps it); one that has a section, or none,
   * shows the tab area's first. */
  value: string;
  onChange(id: string): void;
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

// ---- kept in this browser ----

const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};

function readAll(raw: string | null): Record<string, unknown> {
  try {
    const v: unknown = raw ? JSON.parse(raw) : {};
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function writeOne(key: string, panel: string, value: unknown) {
  const all = readAll(storage.get(key));
  if (value === undefined) delete all[panel];
  else all[panel] = value;
  if (Object.keys(all).length) storage.set(key, JSON.stringify(all));
  else storage.remove(key);
  for (const l of listeners) l();
}

/** A key's stored text, the same string while it does not change. */
const useStored = (key: string) => useSyncExternalStore(subscribe, () => storage.get(key));

function viewState(v: unknown): ViewState {
  const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  const sizes: Record<string, number> = {};
  if (o.sizes && typeof o.sizes === 'object') {
    for (const [k, w] of Object.entries(o.sizes)) if (typeof w === 'number' && Number.isFinite(w) && w > 0) sizes[k] = w;
  }
  const folded = Array.isArray(o.folded) ? o.folded.filter((x): x is string => typeof x === 'string') : [];
  return { sizes, folded };
}

// ---- the drag ----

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
function trackViewDrag(e: ReactPointerEvent<HTMLElement>, label: string, find: (x: number, y: number) => ViewTarget | undefined) {
  const start = { x: e.screenX, y: e.screenY, pointer: e.pointerId };
  let ghost: HTMLDivElement | undefined;
  let target: ViewTarget | undefined;
  const mark = (next: ViewTarget | undefined) => {
    if (target && (target.el !== next?.el || target.zone !== next.zone)) delete target.el.dataset.viewDrop;
    if (next) next.el.dataset.viewDrop = next.zone;
    target = next;
  };
  const move = (ev: PointerEvent) => {
    if (ev.pointerId !== start.pointer) return;
    if (!ghost) {
      if (Math.hypot(ev.screenX - start.x, ev.screenY - start.y) < DRAG_THRESHOLD) return;
      document.body.classList.add(DragClass.Dragging);
      ghost = document.createElement('div');
      ghost.className = 'ui-panel-views-ghost';
      ghost.dataset.float = '';
      ghost.textContent = label;
      document.body.append(ghost);
    }
    ghost.style.transform = `translate(${ev.clientX + 12}px, ${ev.clientY + 8}px)`;
    const next = find(ev.clientX, ev.clientY);
    mark(next);
    if (next) showDropHint(next.text, ev.clientX + 12, ev.clientY + 8 + ghost.offsetHeight + 4, { at: true });
    else hideDropHint();
  };
  const swallow = (ev: Event) => {
    ev.stopPropagation();
    ev.preventDefault();
  };
  const end = (commit: boolean) => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', cancel);
    window.removeEventListener('keydown', key, true);
    if (!ghost) return;
    const done = target;
    mark(undefined);
    hideDropHint();
    ghost.remove();
    document.body.classList.remove(DragClass.Dragging);
    // The click that follows the release is no click on the tab or header.
    window.addEventListener('click', swallow, true);
    setTimeout(() => window.removeEventListener('click', swallow, true), 0);
    if (commit && done) done.apply();
  };
  const up = (ev: PointerEvent) => ev.pointerId === start.pointer && end(true);
  const cancel = () => end(false);
  const key = (ev: KeyboardEvent) => {
    if (ev.key !== 'Escape' || !ghost) return;
    ev.preventDefault();
    ev.stopPropagation();
    end(false);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', cancel);
  window.addEventListener('keydown', key, true);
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

export function PanelViews({
  id,
  views,
  value,
  onChange,
  label,
  idBase: givenBase,
  header,
  className,
  bodyClassName,
}: PanelViewsProps): ReactElement {
  // The views' ids, the same while they are (the array is made anew).
  const idsKey = views.map((v) => v.id).join('\u0000');
  const ids = useMemo(() => (idsKey ? idsKey.split('\u0000') : []), [idsKey]);
  const storedOrder = useStored(PANEL_VIEWS_KEY);
  const storedState = useStored(PANEL_VIEW_STATE_KEY);
  const order = useMemo(() => arrangement(readAll(storedOrder)[id], ids), [storedOrder, id, ids]);
  const state = useMemo(() => viewState(readAll(storedState)[id]), [storedState, id]);
  const latest = useRef(order);
  latest.current = order;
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

  const byId = new Map(views.map((v) => [v.id, v]));
  const sections = order.filter((x) => x !== TAB_AREA);
  const stacked = sections.length > 0;
  const tabViews = views.filter((v) => !sections.includes(v.id));
  const shown = tabViews.find((v) => v.id === value) ?? tabViews[0];
  const folded = new Set(state.folded);

  // ---- changes ----
  const saveState = (s: ViewState) => writeOne(PANEL_VIEW_STATE_KEY, id, Object.keys(s.sizes).length || s.folded.length ? s : undefined);
  /** Arranges the views so; what the views back in the tabs had of heights
   * and folds is forgotten. */
  const arrange = (next: string[]) => {
    const kept = new Set(next);
    const s = viewState(readAll(storage.get(PANEL_VIEW_STATE_KEY))[id]);
    const sizes = Object.fromEntries(Object.entries(s.sizes).filter(([k]) => kept.has(k)));
    const foldedNow = s.folded.filter((k) => kept.has(k));
    if (Object.keys(sizes).length !== Object.keys(s.sizes).length || foldedNow.length !== s.folded.length)
      saveState({ sizes, folded: foldedNow });
    writeOne(PANEL_VIEWS_KEY, id, next.length > 1 ? next : undefined);
  };
  const focusNext = useRef<{ section?: string; tab?: string }>(undefined);
  /** A section back in the tabs, the one shown. */
  const toTabs = (v: string, focus = false) => {
    if (focus) focusNext.current = { tab: v };
    arrange(latest.current.filter((x) => x !== v));
    onChange(v);
  };
  const move = (v: string, step: -1 | 1) => {
    focusNext.current = { section: v };
    arrange(moveView(latest.current, v, step));
  };
  const toggle = (v: string) => {
    const s = viewState(readAll(storage.get(PANEL_VIEW_STATE_KEY))[id]);
    saveState({ ...s, folded: s.folded.includes(v) ? s.folded.filter((x) => x !== v) : [...s.folded, v] });
  };

  // What a menu's move had the keyboard on goes where the view went: its
  // section's header, or its tab (drawn by the header, maybe after this).
  useEffect(() => {
    const f = focusNext.current;
    if (!f) return;
    focusNext.current = undefined;
    const find = (): HTMLElement | undefined =>
      f.section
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
    [...(root.current?.children ?? [])].filter((el): el is HTMLElement => el instanceof HTMLElement && el.dataset.viewBlock !== undefined);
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
        const next = placeView(latest.current, v, part, side);
        if (sameOrder(next, latest.current)) return undefined;
        return { el, zone: side, text: describe(part, side), apply: () => arrange(next) };
      }
      return undefined;
    };
  const dragTab = (v: string, e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0 || e.pointerType === 'touch' || tabViews.length < 2) return;
    trackViewDrag(e, byId.get(v)?.label ?? v, findFor(v, false));
  };
  const dragSection = (v: string, e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0 || e.pointerType === 'touch' || (e.target as Element).closest('.ui-panel-views-actions')) return;
    trackViewDrag(e, byId.get(v)?.label ?? v, findFor(v, true));
  };

  // ---- the heights ----
  const weight = (part: string) => state.sizes[part] ?? 1;
  const open = (part: string) => part === TAB_AREA || !folded.has(part);
  /** The bar before part k: shares the height of the nearest open parts
   * above and below it. */
  const resize = (k: number) => (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const parts = latest.current;
    const els = blocks();
    let a = k - 1;
    while (a >= 0 && !open(parts[a])) a--;
    let b = k;
    while (b < parts.length && !open(parts[b])) b++;
    const ea = els[a];
    const eb = els[b];
    if (!ea || !eb) return;
    e.preventDefault();
    const ha = ea.getBoundingClientRect().height;
    const hb = eb.getBoundingClientRect().height;
    const total = ha + hb;
    const least = (el: HTMLElement) => parseFloat(getComputedStyle(el).minHeight) || 0;
    const [minA, minB] = [least(ea), least(eb)];
    const w = weight(parts[a]) + weight(parts[b]);
    const from = e.clientY;
    let shares: [number, number] | undefined;
    document.body.classList.add(DragClass.ResizingRow);
    const onMove = (ev: PointerEvent) => {
      if (total <= 0) return;
      const na = Math.max(minA, Math.min(total - minB, ha + ev.clientY - from));
      shares = [(w * na) / total, (w * (total - na)) / total];
      ea.style.flexGrow = String(shares[0]);
      eb.style.flexGrow = String(shares[1]);
    };
    const onEnd = (commit: boolean) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      document.body.classList.remove(DragClass.ResizingRow);
      if (!shares) return;
      if (!commit) {
        ea.style.flexGrow = String(weight(parts[a]));
        eb.style.flexGrow = String(weight(parts[b]));
        return;
      }
      const s = viewState(readAll(storage.get(PANEL_VIEW_STATE_KEY))[id]);
      saveState({ ...s, sizes: { ...s.sizes, [parts[a]]: shares[0], [parts[b]]: shares[1] } });
    };
    const onUp = () => onEnd(true);
    const onCancel = () => onEnd(false);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
  };
  const even = () => {
    const s = viewState(readAll(storage.get(PANEL_VIEW_STATE_KEY))[id]);
    saveState({ ...s, sizes: {} });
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
          focusNext.current = { section: v };
          arrange([...latest.current.filter((x) => x !== v), v]);
        },
      },
    ];
  };
  const sectionEntries = (v: string) => (): MenuEntry[] => {
    const cur = latest.current;
    const i = cur.indexOf(v);
    const out: MenuEntry[] = [{ label: t('ui.views.toTabs'), run: () => toTabs(v, true) }];
    if (i > 0) out.push({ label: t('ui.views.moveUp'), icon: <ArrowUp />, run: () => move(v, -1) });
    if (i < cur.length - 1) out.push({ label: t('ui.views.moveDown'), icon: <ArrowDown />, run: () => move(v, 1) });
    return out;
  };

  const tabs: PanelTabsProps = {
    items: tabViews.map((v) => ({ value: v.id, label: v.label, icon: v.icon, badge: v.badge, hint: v.hint })),
    value: shown?.id ?? '',
    onChange,
    label,
    idBase,
    tabMenu,
    views: { key, onTabPointerDown: dragTab },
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
          {shown && (
            <div
              key={shown.id}
              className={cx('ui-panel-views-body', bodyClassName)}
              role="tabpanel"
              id={`${idBase}-panel-${shown.id}`}
              aria-labelledby={`${idBase}-tab-${shown.id}`}
            >
              <PanelHeaderSlot.Provider value={shownStore!}>{shown.render()}</PanelHeaderSlot.Provider>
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
          onPointerDown={(e) => dragSection(part, e)}
        />
        {!isFolded && (
          <>
            <SectionRows store={store} />
            <div className={cx('ui-panel-views-body', bodyClassName)} id={bodyId}>
              <PanelHeaderSlot.Provider value={store}>
                <PanelActionsSlot.Provider value={null}>{view.render()}</PanelActionsSlot.Provider>
              </PanelHeaderSlot.Provider>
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

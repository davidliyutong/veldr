// A panel's header (docs/features/52-ui-components.md#panels): the same in
// the right sidebar, in a pane (a panel opened as one) and in the dock, drawn
// from data.
//
// - Row 1, a header high (--ds-size-header): the title (or a heading in its
//   place: the dock's tabs), then the actions, one line that never wraps. The panel's own actions come first, in an
//   ActionBar that folds them by priority into the "⋯"; then the fixed
//   group, always in this order: New ("+"), Select (the list's selection
//   mode), More ("⋯": the folded actions, then the panel's blank-area
//   menu), Open in Pane (in the sidebar) or Move to Sidebar (as a pane),
//   Hide. The fixed group closes the row, so each of its buttons keeps its
//   place from the right edge in every panel and as the row narrows; the
//   panel's own actions, which differ from panel to panel and fold, are what
//   moves, as a pane's content actions sit before its split, "⋯" and close.
// - Row 2 (optional): tabs, each with its text (an icon and a count are
//   optional), on one line and one baseline, the one shown underlined in
//   the accent; those that do not fit go into a "⋯" at the row's end (never
//   the one shown); the wheel steps through them while the pointer rests on
//   the row, the arrows move between them. While the list below selects
//   (its selection mode), its selection bar takes this row's place.
// - Row 3 (optional): the scope selector and a filter field.
//
// A panel's body tells its header what it owns (its tabs, New, its
// selection mode, its blank-area menu, its scope and filter) with
// usePanelHeader, through the store its header gives it (PanelHeaderSlot),
// so the header is data wherever it is drawn. A tab may have a menu; tabs
// that are a panel's views (PanelViews.tsx) are dragged out of the row, and
// the row takes a section dragged back.
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { Ellipsis, PanelRight, Plus, SquareArrowOutUpLeft, X, type LucideIcon } from 'lucide-react';
import { openMenu, type MenuEntry } from '../contextMenu';
import { t } from '../i18n/kit';
import { ActionBar, openMenuAt, PINNED, type ActionBarItem } from './ActionBar';
import { SelectToggle, type SelectionModeControl } from './Collection';
import type { DisabledReason } from './disabled';
import { IconButton } from './IconButton';
import { Tooltip } from './Tooltip';
import { useContextMenuTrigger } from './useContextMenuTrigger';
import { useWheelStep } from './useWheelStep';

export interface PanelTab<V extends string = string> {
  value: V;
  /** Its text: a tab always has one. */
  label: string;
  icon?: LucideIcon;
  /** A count after the text. */
  badge?: number | string;
  /** More than the text says (a service's share left), in its Tooltip. */
  hint?: string;
  disabled?: boolean;
}

export interface PanelTabsProps<V extends string = string> {
  items: readonly PanelTab<V>[];
  value: V;
  onChange(value: V): void;
  /** The tab list's accessible name. */
  label: string;
  /** Ties each tab to its TabPanel (the kit's). */
  idBase?: string;
  /** A tab's menu: a right click, the menu key or Shift+F10, a long press. */
  tabMenu?(value: V): MenuEntry[];
  /** The tabs are a panel's views (PanelViews). */
  views?: PanelTabsViews;
}

/** What a row of tabs that are a panel's views does beyond choosing one
 * (PanelViews gives it). */
export interface PanelTabsViews {
  /** Names the row, where a drag of its views finds it (data-view-tabs). */
  key: string;
  /** A press on a tab, which may become its drag out of the row. */
  onTabPointerDown(value: string, e: PointerEvent<HTMLElement>): void;
}

export interface PanelFilter {
  value: string;
  onChange(value: string): void;
  /** Its accessible name, and its placeholder unless one is given. */
  label: string;
  placeholder?: string;
}

/** What a panel's body owns of its header (usePanelHeader). */
export interface PanelHeaderConfig {
  /** Actions of its own, before the fixed group; they fold by priority. */
  actions?: readonly ActionBarItem[];
  /** New ("+"), always the fixed group's first. */
  onNew?(): void;
  newLabel?: string;
  newCommand?: string;
  newDisabledReason?: DisabledReason;
  /** The list's selection mode: the Select toggle. */
  selection?: SelectionModeControl;
  /** The panel's blank-area menu, in the "⋯". */
  menu?(): MenuEntry[];
  tabs?: PanelTabsProps;
  /** The scope selector, row 3. */
  scope?: ReactNode;
  filter?: PanelFilter;
}

/** A button of the fixed group that belongs to where a panel is drawn. */
export interface PanelPlaceButton {
  id: string;
  icon: LucideIcon;
  label: string;
  command?: string;
  /** A toggle: drawn on while true. */
  pressed?: boolean;
  onPress(): void;
}

export interface PanelHeaderProps extends PanelHeaderConfig {
  title: string;
  /** The title as a handle: a press that may become a drag (the sidebar's,
   * onto the panes), and what its hint says. */
  titleDrag?: { hint: string; onPointerDown(e: PointerEvent<HTMLElement>): void };
  /** Drawn in the title's place, taking the room the actions leave (the
   * dock's tabs of the panels at the bottom); the title still names the
   * actions' toolbar. */
  heading?: ReactNode;
  /** In the sidebar: Open in Pane. */
  onOpenInPane?(): void;
  /** As a pane: Move to Sidebar. */
  onMoveBack?(): void;
  /** Hide (the sidebar's), or Close (a pane's: hideLabel). */
  onHide?(): void;
  hideLabel?: string;
  hideCommand?: string;
  /** Buttons of the place the panel is drawn in, fixed before Open in Pane
   * (the dock's Maximize and Move to Right). */
  place?: readonly PanelPlaceButton[];
  /** Row 1 alone, inside a header that is one Tab stop itself and moves
   * between its controls (a pane's): no element of its own, its controls
   * out of the Tab order. Rows 2 and 3 are then the body's
   * (PanelHeaderRows). */
  embedded?: boolean;
  className?: string;
}

export function PanelHeader(props: PanelHeaderProps): ReactElement {
  if (props.embedded) return <PanelHeaderLine {...props} />;
  return (
    <div className={['ui-panel-header', props.className].filter(Boolean).join(' ')} data-panel-header="">
      <div className="ui-panel-header-row" data-heading={props.heading ? '' : undefined}>
        <PanelHeaderLine {...props} />
      </div>
      <PanelHeaderRows tabs={props.tabs} selection={props.selection} scope={props.scope} filter={props.filter} />
    </div>
  );
}

/** The items of a header's ActionBar that its body says: its own actions,
 * then New and Select, pinned (a panel's row 1, a view's section header). */
export function panelHeaderItems({
  actions = [],
  onNew,
  newLabel,
  newCommand,
  newDisabledReason,
  selection,
}: Pick<PanelHeaderConfig, 'actions' | 'onNew' | 'newLabel' | 'newCommand' | 'newDisabledReason' | 'selection'>): ActionBarItem[] {
  const items: ActionBarItem[] = [...actions];
  if (onNew) {
    items.push({
      id: 'panel.new',
      label: newLabel ?? t('ui.new'),
      icon: Plus,
      priority: PINNED,
      command: newCommand,
      disabledReason: newDisabledReason,
      onPress: onNew,
    });
  }
  if (selection) {
    items.push({
      id: 'panel.select',
      kind: 'custom',
      label: t('ui.selection.select'),
      priority: PINNED,
      render: () => <SelectToggle mode={selection} />,
    });
  }
  return items;
}

/** Row 1's content: the title, the panel's actions and the fixed group. */
function PanelHeaderLine({
  title,
  titleDrag,
  heading: lead,
  actions = [],
  onNew,
  newLabel,
  newCommand,
  newDisabledReason,
  selection,
  menu,
  onOpenInPane,
  onMoveBack,
  onHide,
  hideLabel,
  hideCommand,
  place,
  embedded,
}: PanelHeaderProps) {
  const tab = embedded ? -1 : undefined;
  const items = panelHeaderItems({ actions, onNew, newLabel, newCommand, newDisabledReason, selection });
  const end = (
    <>
      {place?.map((b) => (
        <IconButton
          key={b.id}
          icon={b.icon}
          label={b.label}
          command={b.command}
          pressed={b.pressed}
          tabIndex={tab}
          data-place-action={b.id}
          onPress={b.onPress}
        />
      ))}
      {onOpenInPane && <IconButton icon={SquareArrowOutUpLeft} label={t('ui.panel.openInPane')} tabIndex={tab} onPress={onOpenInPane} />}
      {onMoveBack && <IconButton icon={PanelRight} label={t('ui.panel.moveBack')} tabIndex={tab} onPress={onMoveBack} />}
      {onHide && <IconButton icon={X} label={hideLabel ?? t('ui.panel.hide')} command={hideCommand} tabIndex={tab} onPress={onHide} />}
    </>
  );
  const heading = (
    <span className="ui-panel-header-title" data-draggable={titleDrag ? '' : undefined} onPointerDown={titleDrag?.onPointerDown}>
      {title}
    </span>
  );
  return (
    <>
      {lead ? (
        <div className="ui-panel-header-heading">{lead}</div>
      ) : titleDrag ? (
        <Tooltip content={titleDrag.hint}>{heading}</Tooltip>
      ) : (
        heading
      )}
      <ActionBar
        className="ui-panel-header-actions"
        label={t('ui.panel.actions', { title })}
        items={items}
        more={menu}
        end={onOpenInPane || onMoveBack || onHide || place?.length ? end : undefined}
        roving={!embedded}
      />
    </>
  );
}

/** Rows 2 and 3: the tabs (not while the list below selects: its selection
 * bar is drawn there) and the scope and filter. */
export function PanelHeaderRows({
  tabs,
  selection,
  scope,
  filter,
}: Pick<PanelHeaderConfig, 'tabs' | 'selection' | 'scope' | 'filter'>): ReactElement | null {
  const showTabs = !!tabs && !selection?.on;
  if (!showTabs && !scope && !filter) return null;
  return (
    <>
      {showTabs && <PanelTabsRow {...tabs} />}
      {(scope || filter) && (
        <div className="ui-panel-header-tools">
          {scope}
          {filter && (
            <input
              type="search"
              className="ui-panel-header-filter"
              aria-label={filter.label}
              placeholder={filter.placeholder ?? filter.label}
              value={filter.value}
              onChange={(e) => filter.onChange(e.target.value)}
            />
          )}
        </div>
      )}
    </>
  );
}

/** The tabs that fit in avail, given each one's width: the others (never
 * the one shown) from the end, with room kept for the "⋯". Returns the
 * indexes folded. */
export function fitTabs(widths: readonly number[], shown: number, avail: number, more: number, gap: number): Set<number> {
  const total = (ws: number[]) => ws.reduce((a, b) => a + b, 0) + Math.max(0, ws.length - 1) * gap;
  const folded = new Set<number>();
  if (total([...widths]) <= avail + 0.5) return folded;
  const room = avail - more - gap;
  for (let i = widths.length - 1; i >= 0; i--) {
    if (i === shown) continue;
    folded.add(i);
    if (total(widths.filter((_, k) => !folded.has(k))) <= room + 0.5) break;
  }
  return folded;
}

export function PanelTabsRow<V extends string>({ items, value, onChange, label, idBase, tabMenu, views }: PanelTabsProps<V>) {
  const row = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());
  const moreGhost = useRef<HTMLSpanElement>(null);
  const [sizes, setSizes] = useState<{ widths: Map<string, number>; avail: number; more: number; gap: number }>();
  const shown = items.findIndex((x) => x.value === value);
  const folded = useMemo(() => {
    if (!sizes) return new Set<number>();
    return fitTabs(
      items.map((x) => sizes.widths.get(x.value) ?? 0),
      shown,
      sizes.avail,
      sizes.more,
      sizes.gap,
    );
  }, [items, sizes, shown]);
  const usable = items.filter((x) => !x.disabled);
  const wheel = useWheelStep<V, HTMLDivElement>({ options: items, value, onChange });

  const content = items.map((x) => `${x.value}\u0000${x.label}\u0000${x.badge ?? ''}\u0000${x.icon ? 1 : 0}`).join('\u0001');
  useLayoutEffect(() => {
    const el = row.current;
    if (!el) return;
    const measure = () => {
      const list = el.querySelector('[role="tablist"]');
      const gap = list ? parseFloat(getComputedStyle(list).columnGap) : 0;
      const widths = new Map<string, number>();
      for (const [v, b] of tabRefs.current) widths.set(v, b.getBoundingClientRect().width);
      const next = {
        widths,
        avail: el.getBoundingClientRect().width,
        more: moreGhost.current?.getBoundingClientRect().width ?? 0,
        gap: Number.isFinite(gap) ? gap : 0,
      };
      setSizes((prev) =>
        prev &&
        prev.avail === next.avail &&
        prev.more === next.more &&
        prev.gap === next.gap &&
        prev.widths.size === next.widths.size &&
        [...next.widths].every(([k, w]) => prev.widths.get(k) === w)
          ? prev
          : next,
      );
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    for (const b of tabRefs.current.values()) ro.observe(b);
    return () => ro.disconnect();
  }, [content]);

  // The arrows choose a tab and give it the keyboard once it is drawn.
  const focusTab = useRef<string | undefined>(undefined);
  useEffect(() => {
    const v = focusTab.current;
    focusTab.current = undefined;
    if (v !== undefined) tabRefs.current.get(v)?.focus();
  });
  const choose = (v: V, focus: boolean) => {
    if (focus) focusTab.current = v;
    onChange(v);
    if (focus && v === value) tabRefs.current.get(v)?.focus();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.altKey || e.ctrlKey || e.metaKey || !usable.length) return;
    const at = usable.findIndex((x) => x.value === value);
    let next: PanelTab<V> | undefined;
    if (e.key === 'ArrowRight') next = usable[(at + 1) % usable.length];
    else if (e.key === 'ArrowLeft') next = usable[(at - 1 + usable.length) % usable.length];
    else if (e.key === 'Home') next = usable[0];
    else if (e.key === 'End') next = usable[usable.length - 1];
    if (!next) return;
    e.preventDefault();
    choose(next.value, true);
  };

  const hidden = items.filter((_, i) => folded.has(i));
  return (
    <div
      className="ui-panel-tabs"
      data-view-tabs={views?.key}
      ref={(el) => {
        row.current = el;
        wheel(el);
      }}
    >
      <span className="ui-action-measure" aria-hidden>
        <span ref={moreGhost} className="ui-icon-button" data-size="md" />
      </span>
      <div role="tablist" aria-label={label} className="ui-panel-tablist" onKeyDown={onKeyDown}>
        {items.map((x, i) => (
          <PanelTabButton
            key={x.value}
            tab={x}
            on={x.value === value}
            folded={folded.has(i)}
            idBase={idBase}
            tabRef={(el) => {
              if (el) tabRefs.current.set(x.value, el);
              else tabRefs.current.delete(x.value);
            }}
            menu={tabMenu && (() => tabMenu(x.value))}
            onPointerDown={views && ((e) => views.onTabPointerDown(x.value, e))}
            onPress={() => choose(x.value, false)}
          />
        ))}
      </div>
      {hidden.length > 0 && (
        <IconButton
          icon={Ellipsis}
          label={t('ui.panel.moreTabs')}
          hasPopup="menu"
          data-tabs-more=""
          onPress={(e) =>
            openMenuAt(
              e.currentTarget,
              hidden.map((x) => ({
                label: x.badge !== undefined ? `${x.label} (${x.badge})` : x.label,
                icon: x.icon ? <x.icon /> : undefined,
                disabled: x.disabled,
                run: () => choose(x.value, true),
              })),
            )
          }
        />
      )}
    </div>
  );
}

/** A tab of the row, with its menu when it has one. */
function PanelTabButton<V extends string>({
  tab,
  on,
  folded,
  idBase,
  tabRef,
  menu,
  onPointerDown,
  onPress,
}: {
  tab: PanelTab<V>;
  on: boolean;
  folded: boolean;
  idBase?: string;
  tabRef(el: HTMLButtonElement | null): void;
  menu?(): MenuEntry[];
  onPointerDown?(e: PointerEvent<HTMLElement>): void;
  onPress(): void;
}) {
  const Icon = tab.icon;
  const trigger = useContextMenuTrigger<HTMLButtonElement>((at) => menu && openMenu(at, menu()), { isDisabled: !menu });
  return (
    <Tooltip content={tab.hint}>
      <button
        {...trigger}
        ref={tabRef}
        type="button"
        role="tab"
        className="ui-panel-tab"
        id={idBase ? `${idBase}-tab-${tab.value}` : undefined}
        aria-controls={idBase ? `${idBase}-panel-${tab.value}` : undefined}
        aria-selected={on}
        tabIndex={on ? 0 : -1}
        disabled={tab.disabled}
        data-value={tab.value}
        data-folded={folded || undefined}
        aria-hidden={folded || undefined}
        onPointerDown={(e) => {
          trigger.onPointerDown?.(e);
          onPointerDown?.(e);
        }}
        onClick={onPress}
      >
        {Icon && <Icon aria-hidden />}
        <span className="ui-panel-tab-label">{tab.label}</span>
        {tab.badge !== undefined && <span className="ui-panel-tab-badge">{tab.badge}</span>}
      </button>
    </Tooltip>
  );
}

// ---- the body's side ----

/** What a panel's header gives its body: where the body says what it owns
 * of the header. */
export interface PanelHeaderStore {
  get(): PanelHeaderConfig;
  set(config: PanelHeaderConfig): void;
  subscribe(fn: () => void): () => void;
}

const NOTHING: PanelHeaderConfig = {};

export function createPanelHeaderStore(): PanelHeaderStore {
  let config = NOTHING;
  const listeners = new Set<() => void>();
  return {
    get: () => config,
    set(next) {
      config = next;
      for (const l of listeners) l();
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
  };
}

/** The store of the header a panel's body is under. */
export const PanelHeaderSlot = createContext<PanelHeaderStore | null>(null);

/** A panel's body says what it owns of its header (its tabs, New, its
 * selection mode, its blank-area menu, its scope and filter), drawn by the
 * header it is under; nothing while it is under none. */
export function usePanelHeader(config: PanelHeaderConfig): void {
  const store = useContext(PanelHeaderSlot);
  useLayoutEffect(() => {
    store?.set(config);
  });
  useLayoutEffect(() => () => store?.set(NOTHING), [store]);
}

/** What the body under a store says of its header. */
export function usePanelHeaderConfig(store: PanelHeaderStore | null | undefined): PanelHeaderConfig {
  return useSyncExternalStore(
    (fn) => store?.subscribe(fn) ?? (() => {}),
    () => store?.get() ?? NOTHING,
  );
}

/** Whether the enclosing panel or panel view is currently visible and active.
 * Defaults to true outside keep-alive containers (e.g. panels opened as panes or tests). */
export const PanelShownContext = createContext<boolean>(true);

/** Returns whether this panel or view is currently shown. Panels opting into
 * `keepMounted` use this hook to pause polling, watches, timers and find targets
 * while hidden and resume cleanly when shown again. */
export function usePanelShown(): boolean {
  return useContext(PanelShownContext);
}

export { useWhenShown, type SubscribableStore } from './whenShown';

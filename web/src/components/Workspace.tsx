import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowRightLeft, BellOff, ChevronDown, Columns2, List, PanelLeft, Pin, Plus, Settings, X } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '../state/store';
import { terms, useTerms } from '../state/terms';
import * as L from '../workbench/layout';
import {
  computePixelLayout,
  DEFAULT_DIVIDER_PX,
  dividerPositionPx,
  panePixelStyle,
  pixelEdgeSpan,
  ratioFromPointerPx,
  type PixelDivider,
} from '../term/pixelLayout';
import {
  actions,
  current,
  focusPaneInLayout,
  holdFor,
  paneRects,
  paneTitle,
  tabCaptionParts,
  tabName,
  tabsPanes,
  tabStatus,
} from '../actions';
import { withView } from '../state/panes';
import { TerminalView } from './TerminalView';
import { TerminalTabAgentIcon } from './TerminalTabAgentIcon';
import { PaneHeader } from './PaneHeader';
import { FileTitle, LeafIcon, PluginPane, TabIndicatorMark, ViewTitle } from './PluginPane';

const PreviewPane = lazy(() => import('./PreviewPane').then((m) => ({ default: m.PreviewPaneInHeader })));
const SettingsPage = lazy(() => import('./SettingsPage').then((m) => ({ default: m.SettingsPage })));
import {
  describeView,
  leafView,
  newTabGroups,
  useActivePlugins,
  useViewsOf,
  useViewStatusOf,
  viewActive,
  viewShowsIconOnNamedTab,
} from '../plugins/registry';
import { StatusDot } from './StatusDot';
import { backendText, machineCodeText, machineStatusLabel, shortPath, terminalTitle } from '../lib/machine';
import { t } from '../i18n';
import { commandLabel, keyHint, withKey } from '../commands/keymap';
import { InlineRename } from '../ui/InlineRename';
import type { ActionBarItem } from '../ui/ActionBar';
import { HoldButton } from '../ui/HoldButton';
import { IconButton } from '../ui/IconButton';
import { MenuButton } from '../ui/Menu';
import { SelectionBar } from '../ui/SelectionBar';
import { Tooltip, TooltipTargets } from '../ui/Tooltip';
import { openMenuAt } from '../contextMenu';
import { RemoteHubNotice } from './hubs/RemoteHubNotice';
import { EmptyState } from '../ui/States';
import { Spinner } from '../ui/Spinner';
import { MACHINE_PAGE } from './settings/pages';
import { useRegion } from '../ui/useRegion';
import { startTabDrag } from '../workbench/tabDrag';
import { SETTINGS_TAB_ID, useSwipe } from '../commands/swipe';
import { TabSwitcher } from './TabSwitcher';
import {
  detachedRecordForPane,
  detachedRecordForTab,
  isDetachedWindow,
  requestDockAll,
  useDetachedTabs,
} from '../workbench/detachedWindow';
import { dropEdit } from '../workbench/unsaved';
import {
  isKeepableChatLeaf,
  isKeepableFileLeaf,
  keepChatPanes,
  keepFilePanes,
  keepPanes,
  MAX_KEPT_CHAT_PANES,
  MAX_KEPT_FILE_PANES,
  MAX_PROTECTED_CHAT_PANES,
  resetKeptPanes,
} from '../workbench/keptPanes';
import { usePrefs } from '../prefs';
import { openMenu } from '../contextMenu';
import { allTabsMenu, moveTabsSubmenu, newTabMenu, tabBarMenu, tabMenu, tabsMenu } from '../commands/menus';
import { DragClass } from '../workbench/drag';
import {
  clearMulti,
  clickRow,
  extendTo,
  inMulti,
  selectAllRows,
  selectedIds,
  tabId,
  targetIds,
  useMulti,
  type MultiScope,
} from '../state/multiSelect';
import { clearHiddenSubtreeState } from '../selectionScope';
import { ensureTabStop, isDeleteKey, isMenuKey, isToggleKey, keepFocus, openRowMenu, rove, ROW, selectPress } from '../rowKeys';

const tabsOf = (m: string, ws: string): MultiScope => ({ kind: 'tab', m, ws });

/** The visible tab a workspace shows, which starts a selection of its tabs. */
const shownTab = (m: string, ws: string) => {
  const w = terms.layout(m)?.workspaces.find((x) => x.id === ws);
  if (!w) return undefined;
  const records = useDetachedTabs.getState().records;
  const visible = w.tabs.map((tb, i) => ({ tb, i })).filter(({ tb }) => !detachedRecordForTab(m, tb, records));
  const tab = (visible.find((x) => x.i === w.selected) ?? visible[0])?.tb;
  return tab ? tabId(tab) : undefined;
};

/** The menu of a tab, or of the tabs selected with it. */
function tabMenuFor(m: string, ws: string, index: number, id: string) {
  const scope = tabsOf(m, ws);
  if (inMulti(scope, id)) return tabsMenu(m, ws, selectedIds(scope));
  clearMulti();
  return tabMenu(m, ws, index);
}

/** The settings tab's row id in the bar (data-nav), and a swipe's. */
const SETTINGS_NAV = SETTINGS_TAB_ID;

/** The tab bar's keys on a tab: ← → Home End move between tabs (Shift
 * extends the selection), Enter or Space shows it, Ctrl+Space toggles
 * it in the selection, ⌘/Ctrl+A selects every tab, F2 renames, Delete
 * closes (with Undo), the menu key or Shift+F10 opens its menu, Escape
 * clears the selection. On the settings tab only moving, showing, Delete
 * and the menu apply; without a workspace it is the bar's only tab. */
function onTabsKey(e: React.KeyboardEvent<HTMLElement>, m: string | undefined, ws: string | undefined) {
  const row = (e.target as HTMLElement).closest<HTMLElement>(`.tab${ROW}`);
  if (!row || (e.target as HTMLElement).closest('input')) return;
  const els = [...e.currentTarget.querySelectorAll<HTMLElement>(`.tab${ROW}`)];
  const i = els.indexOf(row);
  const layoutIndex = Number(row.dataset.tab);
  const id = row.dataset.nav!;
  const settings = id === SETTINGS_NAV;
  const viewOnly = useStore.getState().viewOnly;
  const plain = !e.metaKey && !e.ctrlKey && !e.altKey;
  const mod = e.metaKey || e.ctrlKey;
  const done = () => {
    e.preventDefault();
    e.stopPropagation();
  };
  const go = (to: number) => {
    const el = els[Math.max(0, Math.min(els.length - 1, to))];
    if (!el) return;
    done();
    el.focus();
    const target = el.dataset.nav!;
    if (e.shiftKey && m && ws && !settings && target !== SETTINGS_NAV) extendTo(tabsOf(m, ws), id, target);
  };
  if (plain && e.key === 'ArrowLeft') go(i - 1);
  else if (plain && e.key === 'ArrowRight') go(i + 1);
  else if (plain && e.key === 'Home') go(0);
  else if (plain && e.key === 'End') go(els.length - 1);
  else if (plain && (e.key === 'Enter' || e.key === ' ')) {
    done();
    if (settings) useStore.getState().showSettingsTab(true);
    else if (m && ws && Number.isInteger(layoutIndex) && layoutIndex >= 0) actions.selectTab(m, ws, layoutIndex);
  } else if (settings) {
    if (isDeleteKey(e)) {
      done();
      useStore.getState().openSettings(false);
    } else if (isMenuKey(e)) {
      done();
      openRowMenu(row);
    }
  } else if (!m || !ws) return;
  else if (isToggleKey(e)) {
    done();
    clickRow({ shiftKey: false, metaKey: true, ctrlKey: true }, tabsOf(m, ws), id, shownTab(m, ws));
  } else if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'a') {
    done();
    selectAllRows(tabsOf(m, ws), shownTab(m, ws));
  } else if (e.key === 'F2' && plain && !viewOnly) {
    done();
    if (Number.isInteger(layoutIndex) && layoutIndex >= 0) actions.startRename('tab', m, `${ws}:${layoutIndex}`);
  } else if (isDeleteKey(e) && !viewOnly) {
    done();
    void actions.closeTabs(m, targetIds(tabsOf(m, ws), id));
  } else if (isMenuKey(e)) {
    done();
    openRowMenu(row);
  } else if (e.key === 'Escape' && useMulti.getState().sel) {
    done();
    clearMulti();
  }
}

/** The sidebar's toggle, the tab bar's first button. */
function SidebarToggle() {
  return (
    <IconButton
      icon={PanelLeft}
      label={t('command.view.toggleSidebar')}
      command="view.toggleSidebar"
      data-sidebar-toggle=""
      onPress={() => actions.toggleSidebar()}
    />
  );
}

/** The settings tab (state/store.ts settingsTab): this page's own, after the
 * layout's tabs. A press shows it, × or a middle click closes it, and its
 * menu has Close alone: it is not renamed, pinned, split, dragged or
 * detached. */
function SettingsTabItem() {
  const active = useStore((s) => !!s.settingsTab?.active);
  // Picked by a swipe under way through the bar's tabs (swipe.ts).
  const swipePicked = useSwipe((s) => s.target === 'tab' && s.ids[s.index] === SETTINGS_NAV);
  const close = () => useStore.getState().openSettings(false);
  return (
    <div
      id="settings-tab"
      className={`tab settings-tab ${active ? 'active' : ''} ${swipePicked ? 'swipe-pick' : ''}`}
      role="tab"
      aria-selected={active}
      aria-controls={active ? SETTINGS_PANEL : undefined}
      aria-label={t('settings.title')}
      tabIndex={-1}
      data-nav={SETTINGS_NAV}
      onPointerDown={(e) => {
        if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
        clearMulti();
        useStore.getState().showSettingsTab(true);
      }}
      onAuxClick={(e) => {
        if (e.button !== 1) return;
        e.preventDefault();
        close();
      }}
      onMouseDown={keepFocus}
      onContextMenu={(e) =>
        openMenu(e, [
          { label: t('command.tab.close'), hint: active ? keyHint('tab.close') : undefined, icon: <X />, danger: true, run: close },
        ])
      }
    >
      <Settings className="tab-kind" aria-hidden />
      <span className="tab-label ellipsis">{t('settings.title')}</span>
      <Tooltip content={t('command.tab.close')} command="tab.close">
        <button
          type="button"
          tabIndex={-1}
          className="tab-close"
          aria-label={t('command.tab.close')}
          onClick={(e) => {
            e.stopPropagation();
            close();
          }}
        >
          <X />
        </button>
      </Tooltip>
    </div>
  );
}

/** The id of the settings tab's panel. */
const SETTINGS_PANEL = 'settings-tabpanel';

/** The settings tab's panel, over the layout's tab (kept mounted, hidden). */
function SettingsPanel() {
  return (
    <div className="settings-panel" role="tabpanel" id={SETTINGS_PANEL} aria-labelledby="settings-tab">
      <Suspense fallback={null}>
        <SettingsPage />
      </Suspense>
    </div>
  );
}

/** The bar of tabs over the workspace's body, one line by default: the
 * sidebar's toggle, the layout's tabs (with a workspace) and the settings
 * tab when open in a strip that scrolls sideways (the wheel too), or wraps
 * onto more rows with layout.wrapTabs, then what ends it (`end`: New Tab and its kinds, All Tabs; or the bar of
 * the tabs selected together). Its empty area's menu has New Tab, Undo
 * Close and Close All Tabs. Without a workspace and without the settings
 * tab it is empty but for the toggle. */
const TabBar = memo(function TabBar({
  tabsRef,
  m,
  ws,
  tabs,
  end,
  shown,
}: {
  tabsRef: React.RefObject<HTMLDivElement | null>;
  m?: string;
  ws?: string;
  tabs?: ReactNode;
  end?: ReactNode;
  /** The tab shown (its data-nav): scrolled into the strip's view as it changes. */
  shown?: string;
}) {
  const settings = useStore((s) => !!s.settingsTab);
  const wrap = usePrefs((s) => s.prefs.wrapTabs);
  const list = ws !== undefined || settings;
  const bar = useRef<HTMLDivElement>(null);
  // A region of F6's (ui/useRegion.ts), entered at the tab Tab stops at.
  const region = useRegion(bar, {
    label: t('region.tabBar'),
    role: 'navigation',
    initialFocus: () =>
      tabsRef.current?.querySelector<HTMLElement>(`.tab${ROW}[tabindex="0"]`) ?? tabsRef.current?.querySelector<HTMLElement>('.tab.active'),
  });
  // A wheel turned over the strip scrolls it sideways (a trackpad's
  // sideways stroke does already); with a modifier it is a swipe's or a
  // zoom's, left to them.
  useEffect(() => {
    const el = tabsRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      if (el.scrollWidth <= el.clientWidth) return;
      const step = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientWidth : 1;
      el.scrollLeft += e.deltaY * step;
      e.preventDefault();
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [tabsRef, list]);
  useEffect(() => {
    // Wrapped, every tab is in sight.
    if (shown === undefined || wrap) return;
    tabsRef.current
      ?.querySelector<HTMLElement>(`[data-nav="${CSS.escape(shown)}"]`)
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [tabsRef, shown, wrap]);
  return (
    <div
      ref={bar}
      {...region}
      className="tabbar"
      data-empty={list ? undefined : ''}
      data-wrap={wrap ? '' : undefined}
      // The empty area's menu (a tab's and the buttons' are their own).
      onContextMenu={(e) => {
        if (!m || ws === undefined || (e.target as HTMLElement).closest('.tab, button, input')) return;
        openMenu(e, tabBarMenu(m, ws));
      }}
    >
      <SidebarToggle />
      {list && (
        <div
          ref={tabsRef}
          // Tabs that wrap flow as content does (the kit's one wrapping rule).
          className={wrap ? 'tabs ui-flow' : 'tabs'}
          role="tablist"
          aria-label={t('workspace.tabs')}
          aria-multiselectable={ws !== undefined}
          data-m={ws !== undefined ? m : undefined}
          data-ws={ws}
          onKeyDown={(e) => onTabsKey(e, m, ws)}
          onFocus={(e) => {
            const row = (e.target as HTMLElement).closest<HTMLElement>(`.tab${ROW}`);
            if (row && tabsRef.current) rove(tabsRef.current, row);
          }}
        >
          {tabs}
          {settings && <SettingsTabItem />}
        </div>
      )}
      {end}
    </div>
  );
});

/** What ends the tab bar of workspace ws: New Tab (a ⌘/Ctrl-click or a
 * right click offers the kinds of tab) and the kinds' menu, then All Tabs
 * at the bar's end, a list of every tab by the name its tab shows (the
 * strip scrolls; this finds a tab out of sight). */
function TabBarEnd({ m, ws, shown, viewOnly }: { m: string; ws: string; shown: number; viewOnly: boolean }) {
  const kinds = newTabGroups(m).length > 0;
  return (
    <>
      {!viewOnly && (
        <span className="tabbar-new" onContextMenu={(e) => openMenu(e, newTabMenu(m, ws))}>
          <IconButton
            icon={Plus}
            label={t('command.tab.new')}
            command="tab.new"
            data-new-tab={ws}
            data-m={m}
            onPress={(e) => (e.metaKey || e.ctrlKey ? openMenuAt(e.currentTarget, newTabMenu(m, ws)) : void actions.newTab(m, ws))}
          />
          {kinds && <MenuButton icon={ChevronDown} label={t('tab.newMenu')} data-new-tab-kinds="" entries={() => newTabMenu(m, ws)} />}
        </span>
      )}
      <span className="tabbar-end">
        <MenuButton icon={List} label={t('workspace.allTabs')} data-all-tabs="" entries={() => allTabsMenu(m, ws, shown)} />
      </span>
    </>
  );
}

/** The bar of the tabs selected together (state/multiSelect.ts, shared with
 * the sidebar's rows), in the place of what ends the tab bar, so the bar
 * keeps its height and the panes under it are not resized (their programs
 * would redraw): Select All, how many, Move to Workspace and Close N Tabs
 * (held while that ends terminals), Clear. */
function TabSelection({ m, ws, keys, total, viewOnly }: { m: string; ws: string; keys: string[]; total: number; viewOnly: boolean }) {
  const scope = tabsOf(m, ws);
  const hold = viewOnly ? undefined : holdFor(m, tabsPanes(m, keys));
  const closeLabel = commandLabel(
    'tab.close',
    keys.map((tab) => ({ kind: 'tab' as const, m, ws, tab })),
  );
  const close = (held: boolean) => void actions.closeTabs(m, keys, { held });
  const items: ActionBarItem[] = viewOnly
    ? []
    : [
        {
          id: 'move',
          kind: 'text',
          label: t('menu.moveToWorkspace'),
          icon: ArrowRightLeft,
          priority: 1,
          menu: () => moveTabsSubmenu(m, ws, keys),
        },
        hold
          ? {
              id: 'close',
              kind: 'custom',
              label: closeLabel,
              priority: 2,
              render: () => (
                <HoldButton
                  hint={hold}
                  danger
                  className="sm"
                  data-close-tabs=""
                  onConfirm={() => close(true)}
                  onFallback={() => close(false)}
                >
                  {closeLabel}
                </HoldButton>
              ),
            }
          : { id: 'close', kind: 'text', label: closeLabel, icon: X, danger: true, priority: 2, onPress: () => close(false) },
      ];
  return (
    <SelectionBar
      className="tabbar-selection"
      count={keys.length}
      total={total}
      onSelectAll={(all) => (all ? selectAllRows(scope, shownTab(m, ws)) : clearMulti())}
      onClear={clearMulti}
      actions={items}
    />
  );
}

const TabItem = memo(function TabItem({
  m,
  wsId,
  wsSelected,
  wsMuted,
  tb,
  index,
  active,
  picked,
  swipePicked,
  editing,
  viewOnly,
  setRenaming,
}: {
  m: string;
  wsId: string;
  wsSelected: number;
  wsMuted: boolean;
  tb: L.Tab;
  index: number;
  active: boolean;
  picked: boolean;
  swipePicked: boolean;
  editing: boolean;
  viewOnly: boolean;
  setRenaming: ReturnType<typeof useStore.getState>['setRenaming'];
}) {
  const focusedLeaf = L.leafOf(tb.root, tb.focused);
  const st = useTerms((s) => tabStatus(m, tb, wsMuted, s.machines[m]?.terminals));
  useViewStatusOf(() => tabStatus(m, tb, wsMuted) ?? '');
  const name = useTerms((s) => tabName(m, tb, s.machines[m]?.terminals));
  const title = useTerms((s) => paneAbout(m, focusedLeaf, tb.focused, s.machines[m]?.terminals[tb.focused]));
  // A plugin or adapted legacy pane's title follows its plugin's state too (a chat renamed).
  const focusedAdapted = focusedLeaf ? leafView(focusedLeaf) : undefined;
  useViewsOf(() => (focusedAdapted ? paneAbout(m, focusedLeaf, tb.focused, undefined) : ''));
  const id = `${wsId}:${index}`;
  const key = tabId(tb);
  const count = L.tabPanes(tb).length;
  const nonTermLeaf = !L.tabTerminals(tb).length && focusedLeaf && !L.isTerminalLeaf(focusedLeaf) ? focusedLeaf : undefined;
  const nonTermView = nonTermLeaf ? leafView(nonTermLeaf) : undefined;
  const view = !tb.name ? nonTermLeaf : undefined;
  const viewAdapted = view ? leafView(view) : undefined;
  // An unnamed tab of terminals: its number and the program in front,
  // following it as it changes ("1 zsh").
  const caption = useTerms(
    useShallow((s) => (tb.name || nonTermLeaf ? undefined : tabCaptionParts(m, tb, index, s.machines[m]?.terminals))),
  );
  // Its accessible name says the program, then the title its hint shows.
  const spoken = caption?.text && caption.text !== title ? `${caption.text} · ${title}` : title;
  const tabTip = (label: string) => (viewOnly ? label : t('workspace.tabHint', { label }));
  const closeLabel = t('command.tab.close');
  const about = [tb.name && tb.name !== title ? `${tb.name} · ${title}` : title, count > 1 && t('workspace.paneCount', { n: count })]
    .filter(Boolean)
    .join(' · ');
  return (
    <Tooltip content={tabTip(about)} placement="bottom">
      <div
        className={`tab ${active ? 'active' : ''} ${picked ? 'multi' : ''} ${tb.pinned ? 'pinned' : ''} ${swipePicked ? 'swipe-pick' : ''}`}
        role="tab"
        aria-selected={active || picked}
        tabIndex={-1}
        data-nav={key}
        onDoubleClick={(e) => !viewOnly && !e.shiftKey && !e.metaKey && !e.ctrlKey && actions.startRename('tab', m, id)}
        onPointerDown={(e) => {
          if (e.button !== 0 || editing || (e.target as HTMLElement).closest('button, input')) return;
          const scope = tabsOf(m, wsId);
          // With ⌘/Ctrl or Shift the press selects tabs, as in
          // browsers, and shows none of them.
          if (clickRow(e, scope, key, shownTab(m, wsId))) return;
          // One of several selected: a drag moves them all, a click
          // (below) shows it alone.
          const block = inMulti(scope, key) ? selectedIds(scope) : undefined;
          if (block) {
            if (!viewOnly) startTabDrag(e, { m, ws: wsId, index, label: name, shown: wsSelected, block });
            return;
          }
          // A tab is shown on press, as in browsers: a press that turns
          // into a drag (or whose release lands elsewhere) still switches.
          actions.selectTab(m, wsId, index);
          if (!viewOnly) startTabDrag(e, { m, ws: wsId, index, label: name, shown: wsSelected });
        }}
        onClick={(e) => {
          if (e.shiftKey || e.metaKey || e.ctrlKey || !useMulti.getState().sel) return;
          clearMulti();
          actions.selectTab(m, wsId, index);
        }}
        // A middle click closes the tab, as in browsers; not a pinned one.
        onAuxClick={(e) => {
          if (e.button !== 1 || viewOnly || editing || tb.pinned) return;
          e.preventDefault();
          void actions.closeTab(m, wsId, index);
        }}
        // A middle click's scrolling is not started either.
        onMouseDown={selectPress}
        onContextMenu={(e) => !editing && openMenu(e, tabMenuFor(m, wsId, index, key))}
        aria-label={tb.name ? name : t('workspace.tabNumber', { n: index + 1, title: spoken })}
        data-tab={index}
        data-ws={wsId}
        data-m={m}
      >
        {st && <StatusDot status={st} />}
        {nonTermView && <TabIndicatorMark m={m} view={nonTermView} />}
        {editing ? (
          <InlineRename
            value={name}
            onDone={(v) => {
              setRenaming(undefined);
              // Unchanged keeps it as it was; emptied, it shows its number again.
              if (v !== undefined && v !== name) actions.renameTab(m, wsId, index, v);
            }}
          />
        ) : tb.name ? (
          <>
            {nonTermView && viewShowsIconOnNamedTab(nonTermView) ? (
              <LeafIcon m={m} leaf={nonTermLeaf!} className="tab-kind" />
            ) : !nonTermLeaf ? (
              <TerminalTabAgentIcon m={m} tab={tb} />
            ) : null}
            <span className="tab-label ellipsis">{tb.name}</span>
          </>
        ) : view ? (
          <>
            <LeafIcon m={m} leaf={view} className="tab-kind" />
            {viewAdapted ? (
              <ViewTitle
                m={m}
                view={viewAdapted}
                className="tab-label ellipsis"
                tooltip={(gone) => tabTip(gone ? `${about} · ${gone}` : about)}
              >
                {paneTitle(m, view, tb.focused)}
              </ViewTitle>
            ) : L.isPreviewLeaf(view) ? (
              <FileTitle
                m={m}
                path={view.preview.path}
                className="tab-label ellipsis"
                tooltip={(gone) => tabTip(gone ? `${about} · ${gone}` : about)}
              >
                {paneTitle(m, view, tb.focused)}
              </FileTitle>
            ) : (
              <span className="tab-label ellipsis">{paneTitle(m, view, tb.focused)}</span>
            )}
          </>
        ) : (
          <>
            <TerminalTabAgentIcon m={m} tab={tb} />
            {caption?.num && caption.text ? (
              <>
                <span className="tab-num">{caption.num}</span>
                <span className="tab-label ellipsis">{caption.text}</span>
              </>
            ) : caption?.num ? (
              <span className="tab-label tab-num">{caption.num}</span>
            ) : (
              <span className="tab-label ellipsis">{caption?.text}</span>
            )}
          </>
        )}
        {count > 1 && <Columns2 className="tab-split" aria-label={t('workspace.paneCount', { n: count })} />}
        {tb.muted && <BellOff className="tab-muted" aria-label={t('workspace.muted')} />}
        {tb.pinned ? (
          // A pinned tab shows its pin where others have ×. The pin is
          // a mark, not a button: a click there shows the tab as one
          // anywhere else on it, and Unpin Tab is in the tab's menu.
          <span className="tab-pin" role="img" aria-label={t('workspace.pinned')}>
            <Pin />
          </span>
        ) : (
          !viewOnly && (
            <Tooltip content={closeLabel} command="tab.close">
              <button
                type="button"
                tabIndex={-1}
                className="tab-close"
                aria-label={closeLabel}
                onClick={(e) => {
                  e.stopPropagation();
                  // Its own tab alone, also one of several selected (the rest
                  // stay selected): the menu's Close N Tabs and Delete close
                  // them all.
                  void actions.closeTab(m, wsId, index);
                }}
              >
                <X />
              </button>
            </Tooltip>
          )
        )}
      </div>
    </Tooltip>
  );
});

export const Workspace = memo(function Workspace() {
  const m = useStore((s) => s.machineId);
  const machine = useStore((s) => (s.machineId ? s.machines[s.machineId] : undefined));
  const layout = useTerms((s) => (m ? s.machines[m]?.layout : undefined));
  const backend = useTerms((s) => (m ? s.machines[m]?.backend : undefined));
  const renaming = useStore((s) => (s.renaming?.kind === 'tab' ? s.renaming : undefined));
  const setRenaming = useStore((s) => s.setRenaming);
  const viewOnly = useStore((s) => s.viewOnly);
  // The settings tab shown: no tab of the layout is (ws.selected stays as it is).
  const settingsShown = useStore((s) => !!s.settingsTab?.active);
  const ws = layout ? L.selectedWorkspace(layout) : undefined;
  const sel = useMulti((s) => s.sel);
  const detachedRecords = useDetachedTabs((s) => s.records);
  // The tab a swipe under way picked (swipe.ts), marked until it is shown.
  const swipeTab = useSwipe((s) => (s.target === 'tab' ? s.ids[s.index] : undefined));
  // Once a tab moves into a detached window, dispose any kept main-window edit
  // left behind by an unmounting editor (e.g. after choosing Don't Save before
  // detaching) so it does not linger in the main window's unsaved list.
  useEffect(() => {
    for (const r of Object.values(detachedRecords)) {
      for (const p of r.panes) dropEdit(r.m, p);
    }
  }, [detachedRecords]);
  // The new-tab menu follows the plugins that are on.
  useActivePlugins();
  const tabsRef = useRef<HTMLDivElement>(null);
  // One tab is the bar's tab stop: the one focused last, else the one shown.
  useEffect(() => ensureTabStop(tabsRef.current, '.tab.active'));
  // The layout's tab shown again in place of the settings tab gives the
  // keyboard to its focused pane, when the settings had it.
  const settingsWas = useRef(settingsShown);
  useEffect(() => {
    const was = settingsWas.current;
    settingsWas.current = settingsShown;
    if (!was || settingsShown) return;
    const a = document.activeElement;
    if (a && a !== document.body && a.isConnected) return;
    const c = current();
    if (c?.focused) withView(c.m, c.focused, (h) => h.focus());
  }, [settingsShown]);
  // The panes (or the settings tab over them): the window's main region of
  // F6's (ui/useRegion.ts), entered at the focused pane.
  const body = useRef<HTMLDivElement>(null);
  const region = useRegion(body, { label: t('region.panes'), role: 'main', initialFocus: focusShownPane });

  if (m && machine && layout && !ws) {
    // Every workspace of the machine was closed.
    return (
      <div className="workspace">
        <TabBar tabsRef={tabsRef} m={m} />
        <RemoteHubNotice />
        <div ref={body} {...region} className="workspace-body">
          {settingsShown ? (
            <SettingsPanel />
          ) : (
            <div className="workspace-empty" data-empty="workspaces">
              <EmptyState
                title={t('workspace.none', { machine: machine.label })}
                action={
                  viewOnly
                    ? undefined
                    : { label: withKey(t('command.workspace.new'), 'workspace.new'), onPress: () => void actions.newWorkspace(m) }
                }
              />
            </div>
          )}
        </div>
      </div>
    );
  }
  if (!m || !machine || !layout || !ws) {
    const status = !machine
      ? t('workspace.waiting')
      : machine.status !== 'ready'
        ? t('workspace.machineStatus', { machine: machine.label, status: machineStatusLabel(machine) })
        : backend?.phase === 'error'
          ? t('workspace.hcError', { machine: machine.label, error: backendText(backend.code) })
          : t('workspace.hcStarting', { machine: machine.label });
    return (
      <div className="workspace">
        <TabBar tabsRef={tabsRef} m={m} />
        <RemoteHubNotice />
        <div ref={body} {...region} className={settingsShown ? 'workspace-body' : 'workspace-body empty'}>
          {settingsShown ? (
            <SettingsPanel />
          ) : (
            <div className="workspace-empty" data-empty="machine">
              <EmptyState
                // Still connecting or starting: it moves on by itself.
                icon={
                  !machine ||
                  (!machine.code && (machine.status === 'connecting' || (machine.status === 'ready' && backend?.phase !== 'error'))) ? (
                    <Spinner />
                  ) : undefined
                }
                title={status}
                // Stuck (a failure, signed out, turned off): where to look at it.
                action={
                  machine && (machine.code || backend?.phase === 'error' || (machine.status !== 'ready' && machine.status !== 'connecting'))
                    ? {
                        label: t('workspace.machineSettings'),
                        onPress: () => useStore.getState().openSettings({ machine: machine.id, page: MACHINE_PAGE }),
                      }
                    : undefined
                }
              >
                {machine?.code && <div className="small">{machineCodeText(machine.code)}</div>}
                {backend?.phase === 'error' && backend.detail && (
                  <div className="small muted" data-hc-detail="">
                    {backend.detail}
                  </div>
                )}
                <div className="small">{t('workspace.pick')}</div>
              </EmptyState>
            </div>
          )}
        </div>
      </div>
    );
  }
  const visibleTabs = ws.tabs.map((tb, i) => ({ tb, i })).filter(({ tb }) => !detachedRecordForTab(m, tb, detachedRecords));
  const detachedCount = ws.tabs.length - visibleTabs.length;
  const selectedEntry = visibleTabs.find((x) => x.i === ws.selected) ?? visibleTabs[0];
  const tab = selectedEntry?.tb;
  const activeTabIndex = settingsShown ? -1 : (selectedEntry?.i ?? -1);
  const picked = new Set(selectedIds(tabsOf(m, ws.id), sel));

  return (
    <div className="workspace">
      <TabBar
        tabsRef={tabsRef}
        m={m}
        ws={ws.id}
        shown={settingsShown ? SETTINGS_NAV : tab ? tabId(tab) : undefined}
        tabs={visibleTabs.map(({ tb, i }) => {
          const id = `${ws.id}:${i}`;
          const key = tabId(tb);
          return (
            <TabItem
              key={`${i}:${tb.focused}`}
              m={m}
              wsId={ws.id}
              wsSelected={ws.selected}
              wsMuted={!!ws.muted}
              tb={tb}
              index={i}
              active={i === activeTabIndex}
              picked={picked.has(key)}
              swipePicked={key === swipeTab}
              editing={renaming?.m === m && renaming.id === id}
              viewOnly={viewOnly}
              setRenaming={setRenaming}
            />
          );
        })}
        end={
          picked.size > 1 ? (
            <TabSelection m={m} ws={ws.id} keys={[...picked]} total={visibleTabs.length} viewOnly={viewOnly} />
          ) : (
            <TabBarEnd m={m} ws={ws.id} shown={activeTabIndex} viewOnly={viewOnly} />
          )
        }
      />
      <RemoteHubNotice />
      <TabSwitcher m={m} ws={ws} />
      <div ref={body} {...region} className="workspace-body">
        {/* The settings tab lies over the layout's tab, which stays mounted
            (its terminals attached), hidden. */}
        {settingsShown && <SettingsPanel />}
        {tab ? (
          <TabView m={m} ws={ws.id} tab={tab} hidden={settingsShown} />
        ) : settingsShown ? null : detachedCount > 0 ? (
          <div className="workspace-empty" data-empty="detached">
            <EmptyState
              title={t('window.detachedCount', { n: detachedCount })}
              action={{ label: t('window.bringAllBack'), onPress: () => requestDockAll(m, ws.id) }}
              secondary={
                viewOnly ? undefined : { label: withKey(t('command.tab.new'), 'tab.new'), onPress: () => void actions.newTab(m, ws.id) }
              }
            />
          </div>
        ) : (
          <div className="workspace-empty" data-empty="tabs">
            <EmptyState
              title={t('workspace.noTabs')}
              action={
                viewOnly ? undefined : { label: withKey(t('command.tab.new'), 'tab.new'), onPress: () => void actions.newTab(m, ws.id) }
              }
            />
          </div>
        )}
      </div>
    </div>
  );
});

/** Gives the keyboard to the focused pane shown, when it is on screen
 * (the panes region's first stop for F6); true when it took it. */
function focusShownPane(): boolean {
  const c = current();
  if (!c?.focused) return false;
  // Only a view on screen now: the wait withView would make is cancelled.
  withView(c.m, c.focused, (h) => h.focus())();
  return true;
}

interface SplitBar {
  path: boolean[];
  axis: L.Axis;
  /** The split's area, as fractions of the tab. */
  area: { x: number; y: number; w: number; h: number };
  ratio: number;
}

/** The splits of a tree with their areas, for their handles. */
function splitBars(node: L.Node, area = { x: 0, y: 0, w: 1, h: 1 }, path: boolean[] = [], out: SplitBar[] = []): SplitBar[] {
  if (!L.isSplit(node)) return out;
  out.push({ path, axis: node.split, area, ratio: node.ratio });
  const [a, b] = node.children;
  if (node.split === 'horizontal') {
    const w1 = area.w * node.ratio;
    splitBars(a, { ...area, w: w1 }, [...path, false], out);
    splitBars(b, { ...area, x: area.x + w1, w: area.w - w1 }, [...path, true], out);
  } else {
    const h1 = area.h * node.ratio;
    splitBars(a, { ...area, h: h1 }, [...path, false], out);
    splitBars(b, { ...area, y: area.y + h1, h: area.h - h1 }, [...path, true], out);
  }
  return out;
}

const pct = (v: number) => `${v * 100}%`;

/** What a pane is, for tooltips: a terminal's title, a plugin/adapted view and
 * its path, or a preview and its file. */
function paneAbout(m: string, leaf: L.Leaf | null, key: string, record: Parameters<typeof terminalTitle>[0]): string {
  const home = useStore.getState().machines[m]?.info?.home;
  if (leaf && L.isPreviewLeaf(leaf)) return `${t('preview.title')} · ${shortPath(leaf.preview.path, home)}`;
  const view = leaf ? leafView(leaf) : undefined;
  if (view) {
    const d = describeView(m, view);
    const head = d.aboutTitle ?? d.title;
    return d.path ? `${head} · ${shortPath(d.path, home)}` : d.aboutTitle ? `${head} · ~` : head;
  }
  return terminalTitle(record, key);
}

/** Updates the ratio of a split in the tab holding `paneKey` (without relying
 * on layout.selected / ws.selected, so resizing splits in detached windows or
 * fallback tabs mutates the right tab). */
function setSplitRatio(layout: L.Layout, paneKey: string, path: readonly boolean[], ratio: number): L.Layout {
  const at = L.locate(layout, paneKey);
  if (!at || !Number.isFinite(ratio)) return layout;
  const clamped = Math.min(0.9, Math.max(0.1, ratio));
  const ws = layout.workspaces[at.workspace];
  const tab = ws.tabs[at.tab];
  const update = (node: L.Node, rest: readonly boolean[]): L.Node => {
    if (!L.isSplit(node)) return node;
    if (!rest.length) return { ...node, ratio: clamped };
    const [step, ...tail] = rest;
    const [a, b] = node.children;
    return { ...node, children: step ? [a, update(b, tail)] : [update(a, tail), b] };
  };
  const nextTab = { ...tab, root: update(tab.root, path) };
  const tabs = ws.tabs.map((t, i) => (i === at.tab ? nextTab : t));
  const workspaces = layout.workspaces.map((w, i) => (i === at.workspace ? { ...w, tabs } : w));
  return { ...layout, workspaces };
}

const NOOP = () => {};

/** Cached terminal leaves for kept panes so PaneSlot keeps a stable leaf prop. */
const keptTerminalLeaves = new Map<string, L.TerminalLeaf>();
function terminalLeafOf(m: string, pane: string): L.Leaf {
  const layout = terms.layout(m);
  const live = layout ? L.findLeaf(layout, pane) : null;
  if (live && L.isTerminalLeaf(live)) return live;
  let cached = keptTerminalLeaves.get(pane);
  if (!cached) {
    cached = { terminal: pane };
    if (keptTerminalLeaves.size > 256) keptTerminalLeaves.clear();
    keptTerminalLeaves.set(pane, cached);
  }
  return cached;
}

/** A single pane wrapper shared by both shown and kept panes so transitioning
 * between shown and kept preserves the underlying terminal / editor / chat mount. */
const PaneSlot = memo(function PaneSlot({
  m,
  pane,
  leaf,
  ws,
  left,
  top,
  width,
  height,
  focused,
  alone,
  zoomed,
  shown,
  kept = false,
}: {
  m: string;
  pane: string;
  leaf: L.Leaf;
  ws?: string;
  left: string;
  top: string;
  width: string;
  height: string;
  focused: boolean;
  alone: boolean;
  zoomed: boolean;
  shown: boolean;
  kept?: boolean;
}) {
  const slotRef = useRef<HTMLDivElement>(null);
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const onActivate = useCallback(() => {
    if (!focusedRef.current) terms.mutate(m, (l) => focusPaneInLayout(l, pane));
  }, [m, pane]);
  useLayoutEffect(() => {
    if (kept) clearHiddenSubtreeState(slotRef.current);
  }, [kept]);
  const style = useMemo(() => ({ left, top, width, height }), [left, top, width, height]);
  const adaptedView = leafView(leaf);
  return (
    <div
      ref={slotRef}
      className={kept ? 'pane kept' : `pane ${focused && !alone ? 'focused' : ''}`}
      style={style}
      inert={kept || undefined}
      aria-hidden={kept || undefined}
      data-pane={kept ? undefined : pane}
      data-m={kept ? undefined : m}
      data-ws={kept ? undefined : ws}
    >
      {/* The header's place when kept, so that the body stays the second child. */}
      {kept ? null : <PaneHeader m={m} pane={pane} leaf={leaf} ws={ws!} focused={focused} zoomed={zoomed} />}
      {L.isTerminalLeaf(leaf) ? (
        <TerminalView m={m} terminal={pane} focused={focused} shown={shown} onActivate={kept ? NOOP : onActivate} />
      ) : adaptedView ? (
        <PluginPane m={m} pane={pane} view={adaptedView} focused={focused} shown={shown} onActivate={kept ? undefined : onActivate} />
      ) : L.isPreviewLeaf(leaf) ? (
        <Suspense fallback={null}>
          <PreviewPane
            m={m}
            pane={pane}
            path={leaf.preview.path}
            focused={kept ? undefined : focused}
            shown={shown}
            onActivate={kept ? undefined : onActivate}
          />
        </Suspense>
      ) : null}
    </div>
  );
});

type HandleTarget = { kind: 'px'; divider: PixelDivider } | { kind: 'pct'; bar: SplitBar };

/** A tab's panes, each placed by its share of the split tree; the panes
 * keep their terminals (and VS Code its window) while the tree around them
 * changes. */
export const TabView = memo(function TabView({ m, ws, tab, hidden = false }: { m: string; ws: string; tab: L.Tab; hidden?: boolean }) {
  const zoomed = useStore((s) => (s.zoomed?.m === m ? s.zoomed.pane : undefined));
  const viewOnly = useStore((s) => s.viewOnly);
  const detachedRecords = useDetachedTabs((s) => s.records);
  const detachedWin = isDetachedWindow();
  const isDetachedElsewhere = (km: string, kpane: string) => !detachedWin && !!detachedRecordForPane(km, kpane, detachedRecords);
  const panes = L.tabPanes(tab);
  const zoom = zoomed && panes.includes(zoomed) ? zoomed : undefined;
  const rects = zoom ? new Map([[zoom, { x: 0, y: 0, w: 1, h: 1 }]]) : paneRects(tab.root);
  const keptLimit = usePrefs((s) => s.prefs.keptTerminals);
  // The terminals and file editor/preview panes shown last stay mounted,
  // hidden (keptPanes.ts). They are children of the same list under the same
  // keys as when they are shown, so a terminal keeps its emulator and stream
  // and a file editor/preview keeps its Monaco/Markdown state across tab
  // switches without remounting or flashing "Loading...". Panes owned by a
  // detached window are immediately excluded from main's kept pools.
  const shownTerminals = [...rects].flatMap(([pane, rect]) => {
    const leaf = L.leafOf(tab.root, pane);
    return leaf && L.isTerminalLeaf(leaf) ? [{ m, pane, rect }] : [];
  });
  const kept = keepPanes(shownTerminals, keptLimit, (k) => {
    if (isDetachedElsewhere(k.m, k.pane)) return false;
    const layout = terms.layout(k.m);
    return !!layout && L.locate(layout, k.pane) !== null;
  });
  const shownFilePanes = [...rects].flatMap(([pane, rect]) => {
    const leaf = L.leafOf(tab.root, pane);
    return leaf && isKeepableFileLeaf(leaf) ? [{ m, pane, rect, leaf }] : [];
  });
  const keptFiles = keepFilePanes(
    shownFilePanes,
    (k) => {
      if (isDetachedElsewhere(k.m, k.pane)) return null;
      const layout = terms.layout(k.m);
      const live = layout ? L.findLeaf(layout, k.pane) : null;
      return live && isKeepableFileLeaf(live) ? live : null;
    },
    MAX_KEPT_FILE_PANES,
  );
  const shownChatPanes = [...rects].flatMap(([pane, rect]) => {
    const leaf = L.leafOf(tab.root, pane);
    return leaf && isKeepableChatLeaf(leaf) ? [{ m, pane, rect, leaf }] : [];
  });
  const keptChats = keepChatPanes(
    shownChatPanes,
    (k) => {
      if (isDetachedElsewhere(k.m, k.pane)) return null;
      const layout = terms.layout(k.m);
      const live = layout ? L.findLeaf(layout, k.pane) : null;
      return live && isKeepableChatLeaf(live) ? live : null;
    },
    (k) => viewActive(k.m, k.leaf.view),
    MAX_KEPT_CHAT_PANES,
    MAX_PROTECTED_CHAT_PANES,
  );
  // Without a tab shown the kept terminals unmount with this view: they are
  // forgotten, not mounted again hidden, where they would not attach.
  useEffect(() => resetKeptPanes, []);
  const body = useRef<HTMLDivElement>(null);
  const [containerSize, setContainerSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const alone = panes.length === 1;

  // Track exact integer CSS pixel dimensions of `.tab-panes` so splits land on
  // integer CSS pixels with explicit 1px interior dividers (term/pixelLayout.ts).
  useLayoutEffect(() => {
    const el = body.current;
    if (!el) return;
    const update = (w: number, h: number) => {
      if (el.hidden) return;
      const width = Math.max(0, Math.round(w));
      const height = Math.max(0, Math.round(h));
      setContainerSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
    };
    const readNow = () => {
      const r = el.getBoundingClientRect();
      update(r.width, r.height);
    };
    readNow();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const entry = entries?.[entries.length - 1];
      if (!entry) {
        readNow();
        return;
      }
      const box = entry.contentBoxSize?.[0];
      if (box) update(box.inlineSize, box.blockSize);
      else update(entry.contentRect.width, entry.contentRect.height);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Clear trapped focus/selection when hidden, and re-measure synchronously when returning (e.g. closing Settings tab).
  useLayoutEffect(() => {
    const el = body.current;
    if (!el) return;
    if (hidden) {
      clearHiddenSubtreeState(el);
      return;
    }
    const r = el.getBoundingClientRect();
    const width = Math.max(0, Math.round(r.width));
    const height = Math.max(0, Math.round(r.height));
    setContainerSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
  }, [hidden]);

  const measured = containerSize.width > 0 && containerSize.height > 0;
  const pixelLayout = useMemo(
    () => (measured && !zoom ? computePixelLayout(tab.root, containerSize.width, containerSize.height, DEFAULT_DIVIDER_PX) : null),
    [measured, zoom, tab.root, containerSize.width, containerSize.height],
  );
  const fallbackBars = useMemo(() => (zoom || pixelLayout ? [] : splitBars(tab.root)), [zoom, pixelLayout, tab.root]);

  // A zoomed pane that left the tab is no longer zoomed.
  useEffect(() => {
    if (zoomed && !panes.includes(zoomed)) useStore.getState().setZoomed(undefined);
  }, [zoomed, panes.join()]);

  const dragBar = (e: React.PointerEvent<HTMLDivElement>, target: HandleTarget) => {
    e.preventDefault();
    const handleEl = e.currentTarget;
    const box = body.current!.getBoundingClientRect();
    const axis = target.kind === 'px' ? target.divider.axis : target.bar.axis;
    const path = target.kind === 'px' ? target.divider.path : target.bar.path;
    const initialRatio = target.kind === 'px' ? target.divider.ratio : target.bar.ratio;
    const ratioAt = (ev: { clientX: number; clientY: number }) => {
      if (target.kind === 'px') {
        const pointer = axis === 'horizontal' ? ev.clientX - box.left : ev.clientY - box.top;
        return ratioFromPointerPx(target.divider, pointer, DEFAULT_DIVIDER_PX);
      }
      const bar = target.bar;
      if (box.width <= 0 || box.height <= 0) return bar.ratio;
      const r =
        bar.axis === 'horizontal'
          ? ((ev.clientX - box.left) / box.width - bar.area.x) / bar.area.w
          : ((ev.clientY - box.top) / box.height - bar.area.y) / bar.area.h;
      return Math.min(0.9, Math.max(0.1, r));
    };
    const posOf = (ratio: number) => {
      if (target.kind === 'px') return `${dividerPositionPx(target.divider, ratio, DEFAULT_DIVIDER_PX)}px`;
      const bar = target.bar;
      return pct(bar.axis === 'horizontal' ? bar.area.x + bar.area.w * ratio : bar.area.y + bar.area.h * ratio);
    };
    let moved = false;
    const cls = axis === 'horizontal' ? DragClass.Resizing : DragClass.ResizingRow;
    const move = (ev: PointerEvent) => {
      if (!moved) {
        document.body.classList.add(cls);
        handleEl.classList.add('dragging');
      }
      moved = true;
      handleEl.style.setProperty('--split-pos', posOf(ratioAt(ev)));
    };
    const finish = (ev: PointerEvent, commit: boolean) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      document.body.classList.remove(cls);
      handleEl.classList.remove('dragging');
      // A press without a move (the first click of a double click) leaves the ratio.
      if (!moved) return;
      if (!commit) {
        handleEl.style.setProperty('--split-pos', posOf(initialRatio));
        return;
      }
      const ratio = ratioAt(ev);
      handleEl.style.setProperty('--split-pos', posOf(ratio));
      if (panes[0]) terms.mutate(m, (l) => setSplitRatio(l, panes[0], path, ratio));
    };
    const up = (ev: PointerEvent) => finish(ev, true);
    const cancel = (ev: PointerEvent) => finish(ev, false);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
  };

  return (
    // Hidden (the settings tab shown over it), its panes stay mounted as kept
    // ones do: terminals attached and not drawn, VS Code's windows off screen.
    <div className={`tab-panes ${alone ? 'alone' : ''}`} ref={body} hidden={hidden}>
      {[
        ...[...rects].map(([key, r]) => {
          const leaf = L.leafOf(tab.root, key);
          if (!leaf) return null;
          const pr = pixelLayout?.panes.get(key);
          const pos = pr
            ? panePixelStyle(pr, pixelLayout!.width, pixelLayout!.height)
            : zoom && measured
              ? { left: '0px', top: '0px', width: '100%', height: '100%' }
              : { left: pct(r.x), top: pct(r.y), width: pct(r.w), height: pct(r.h) };
          return (
            <PaneSlot
              // Machines name their terminals alike ("t1" on each): the
              // machine is part of the key, so a pane of another machine gets
              // its own canvas, not one whose WebGL context the pane before
              // it gave up.
              key={`${m}\n${key}`}
              m={m}
              pane={key}
              leaf={leaf}
              ws={ws}
              left={pos.left}
              top={pos.top}
              width={pos.width}
              height={pos.height}
              focused={key === tab.focused}
              alone={alone}
              zoomed={!!zoom}
              shown={!hidden}
            />
          );
        }),
        // One list: a pane keeps its element between shown and kept only
        // among the same siblings.
        ...kept.map((k) => (
          <PaneSlot
            key={`${k.m}\n${k.pane}`}
            m={k.m}
            pane={k.pane}
            leaf={terminalLeafOf(k.m, k.pane)}
            left={pct(k.rect.x)}
            top={pct(k.rect.y)}
            width={pct(k.rect.w)}
            height={pct(k.rect.h)}
            focused={false}
            alone={false}
            zoomed={false}
            shown={false}
            kept
          />
        )),
        ...keptFiles.map((k) => (
          <PaneSlot
            key={`${k.m}\n${k.pane}`}
            m={k.m}
            pane={k.pane}
            leaf={k.leaf}
            left={pct(k.rect.x)}
            top={pct(k.rect.y)}
            width={pct(k.rect.w)}
            height={pct(k.rect.h)}
            focused={false}
            alone={false}
            zoomed={false}
            shown={false}
            kept
          />
        )),
        ...keptChats.map((k) => (
          <PaneSlot
            key={`${k.m}\n${k.pane}`}
            m={k.m}
            pane={k.pane}
            leaf={k.leaf}
            left={pct(k.rect.x)}
            top={pct(k.rect.y)}
            width={pct(k.rect.w)}
            height={pct(k.rect.h)}
            focused={false}
            alone={false}
            zoomed={false}
            shown={false}
            kept
          />
        )),
      ]}
      {pixelLayout
        ? pixelLayout.dividers.map((d) => {
            if (d.w <= 0 || d.h <= 0) return null;
            const style: React.CSSProperties =
              d.axis === 'horizontal'
                ? {
                    left: `${d.x}px`,
                    top: `${d.y}px`,
                    width: `${d.w}px`,
                    height: pixelEdgeSpan(d.y, d.h, pixelLayout.height),
                  }
                : {
                    left: `${d.x}px`,
                    top: `${d.y}px`,
                    width: pixelEdgeSpan(d.x, d.w, pixelLayout.width),
                    height: `${d.h}px`,
                  };
            return <div key={`div:${d.path.map(Number).join('') || 'root'}`} className="split-divider" style={style} aria-hidden="true" />;
          })
        : fallbackBars.map((b) => {
            const style: React.CSSProperties =
              b.axis === 'horizontal'
                ? { left: pct(b.area.x + b.area.w * b.ratio), top: pct(b.area.y), width: `${DEFAULT_DIVIDER_PX}px`, height: pct(b.area.h) }
                : { left: pct(b.area.x), top: pct(b.area.y + b.area.h * b.ratio), width: pct(b.area.w), height: `${DEFAULT_DIVIDER_PX}px` };
            return <div key={`div:${b.path.map(Number).join('') || 'root'}`} className="split-divider" style={style} aria-hidden="true" />;
          })}
      {!viewOnly &&
        (pixelLayout
          ? pixelLayout.dividers.map((d) => {
              const style: React.CSSProperties =
                d.axis === 'horizontal'
                  ? ({
                      '--split-pos': `${d.x}px`,
                      top: `${d.y}px`,
                      height: pixelEdgeSpan(d.y, d.h, pixelLayout.height),
                    } as React.CSSProperties)
                  : ({
                      '--split-pos': `${d.y}px`,
                      left: `${d.x}px`,
                      width: pixelEdgeSpan(d.x, d.w, pixelLayout.width),
                    } as React.CSSProperties);
              return (
                <div
                  key={d.path.map(Number).join('') || 'root'}
                  className={`split-handle ${d.axis === 'horizontal' ? 'h' : 'v'}`}
                  style={style}
                  role="separator"
                  aria-orientation={d.axis === 'horizontal' ? 'vertical' : 'horizontal'}
                  aria-label={t('pane.dividerHint')}
                  onPointerDown={(e) => e.button === 0 && dragBar(e, { kind: 'px', divider: d })}
                  // A double click shares the split equally again.
                  onDoubleClick={() => panes[0] && terms.mutate(m, (l) => setSplitRatio(l, panes[0], d.path, 0.5))}
                />
              );
            })
          : fallbackBars.map((b) => {
              const style: React.CSSProperties =
                b.axis === 'horizontal'
                  ? ({
                      '--split-pos': pct(b.area.x + b.area.w * b.ratio),
                      top: pct(b.area.y),
                      height: pct(b.area.h),
                    } as React.CSSProperties)
                  : ({
                      '--split-pos': pct(b.area.y + b.area.h * b.ratio),
                      left: pct(b.area.x),
                      width: pct(b.area.w),
                    } as React.CSSProperties);
              return (
                <div
                  key={b.path.map(Number).join('') || 'root'}
                  className={`split-handle ${b.axis === 'horizontal' ? 'h' : 'v'}`}
                  style={style}
                  role="separator"
                  aria-orientation={b.axis === 'horizontal' ? 'vertical' : 'horizontal'}
                  aria-label={t('pane.dividerHint')}
                  onPointerDown={(e) => e.button === 0 && dragBar(e, { kind: 'pct', bar: b })}
                  // A double click shares the split equally again.
                  onDoubleClick={() => panes[0] && terms.mutate(m, (l) => setSplitRatio(l, panes[0], b.path, 0.5))}
                />
              );
            }))}
      {/* The dividers' hint: one for them all, however many splits. */}
      {!viewOnly && <TooltipTargets container={body} selector=".split-handle" content={dividerHint} />}
    </div>
  );
});

const dividerHint = () => t('pane.dividerHint');

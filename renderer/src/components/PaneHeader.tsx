import { startPaneRename } from '../terminal/programs';
import { memo, useEffect, useMemo, useRef } from 'react';
import { Eye } from 'lucide-react';
import { useStore } from '../state/store';
import { terms, useTerms } from '../state/terms';
import * as L from '../core/layout';
import { agentOf, agentStatus, paneName, shortPath, terminalTitle } from '../lib/machine';
import { actions, dirname, paneTitle } from '../actions';
import { StatusDot } from '@workspace/session-views/components/StatusDot';
import { AgentIcon } from '@workspace/session-views/components/AgentIcon';
import { RenameField } from './RenameField';
import { startPaneDrag } from '../workbench/paneDrag';
import { openMenu } from '@workspace/ui/contextMenu';
import { openPaneMenu, paneMenu, terminalDirectoryEntries } from '../commands/menus';
import { pathMenu } from '../actions/pathMenu';
import { isMenuKey, isRenameKey } from '../platform/rowKeys';
import { PaneActions, paneOwnActions } from './PaneActions';
import { PluginBoundary } from '../plugin-host/PluginBoundary';
import { t } from '../i18n';
import { FileTitle, LeafIcon, paneHeaderKey, ViewTitle } from './PluginPane';
import { isHeaderActionEntry, type PluginDef, type TerminalHeaderProps } from '../plugin-host/api';
import { PanelPanePlace } from '../plugin-host/panelHeader';
import { leafView, paneView, pluginName, useActivePlugins, useDescribeView, useViewsOf, useViewStatus } from '../plugin-host/registry';
import { moveToSidebar, panelOfView } from '../workbench/panelPanes';
import { resetPaneZoom, usePaneZoomPercent } from '../core/zoom';
import { PINNED, type ActionBarItem } from '@workspace/ui/ActionBar';
import { Badge } from '@workspace/ui/Badge';
import { PaneHeaderStatus, usePaneHeaderContent, usePaneHeaderStore } from '@workspace/ui/PaneHeaderSlot';
import { copyWithFeedback } from '@workspace/ui/toast';
import { Tooltip } from '@workspace/ui/Tooltip';

interface Props {
  m: string;
  /** The pane's key (core/layout.ts paneKey). */
  pane: string;
  leaf: L.Leaf;
  ws: string;
  focused: boolean;
  zoomed: boolean;
}

/** Whether an element of a header is drawn (a narrow header hides some,
 * a pane without the focus its buttons). */
function drawn(el: HTMLElement): boolean {
  const st = getComputedStyle(el);
  return st.display !== 'none' && st.visibility !== 'hidden' && !el.closest('[hidden]');
}

/** A header's keys, as a toolbar's: ← → Home End move between its title
 * (when it can be renamed) and its buttons, Enter or F2 on the header or
 * the title renames the pane, the menu key or Shift+F10 opens the pane's
 * menu, Escape gives the keyboard to the pane. Enter and Space on a button
 * press it. Keys typed in the rename field are its own. */
function onHeaderKey(e: React.KeyboardEvent<HTMLElement>, m: string, pane: string, onRename?: () => void) {
  const target = e.target as HTMLElement;
  // A control of the header took the key itself (a panel's tabs move
  // between themselves with the arrows).
  if (e.defaultPrevented || target.closest('input')) return;
  const header = e.currentTarget;
  const items = [...header.querySelectorAll<HTMLElement>('.pane-title.editable, button')].filter(drawn);
  const at = items.indexOf(target);
  const plain = !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
  const done = () => {
    e.preventDefault();
    e.stopPropagation();
  };
  const go = (i: number) => {
    done();
    items[Math.max(0, Math.min(items.length - 1, i))]?.focus();
  };
  const onTitle = target === header || target.classList.contains('pane-title');
  if (plain && e.key === 'ArrowRight') go(at < 0 ? 0 : at + 1);
  else if (plain && e.key === 'ArrowLeft') go(at < 0 ? items.length - 1 : at - 1);
  else if (plain && e.key === 'Home') go(0);
  else if (plain && e.key === 'End') go(items.length - 1);
  else if (((onTitle && (isRenameKey(e) || (plain && e.key === 'Enter'))) || (plain && e.key === 'F2')) && onRename) {
    done();
    onRename();
  } else if (isMenuKey(e)) {
    done();
    openPaneMenu(m, pane);
  } else if (plain && e.key === 'Escape') {
    done();
    actions.focusPane(m, pane);
  }
}

/** The header of one pane: for a terminal the agent's state, the title, the
 * agent and the folder, and the plugins' buttons for it; for VS Code its
 * mark, the folder's name and path; for a preview the file's name and
 * directory. Then the pane's own buttons
 * (PaneActions). Pressing it focuses the pane (VS Code takes the
 * keyboard), dragging it moves the pane, its menu has the pane's commands.
 * It is a toolbar, one stop of the Tab key (onHeaderKey); the keyboard on
 * it makes its pane the focused one, the pane's own keyboard staying put. */
export const PaneHeader = memo(function PaneHeader({ m, pane, leaf, ws, focused, zoomed }: Props) {
  const home = useStore((s) => s.machines[m]?.info?.home);
  const machine = useStore((s) => s.machines[m]?.label ?? m);
  // The terminal's record, for its title, agent and folder.
  const record = useTerms((s) => (L.isTerminalLeaf(leaf) ? s.machines[m]?.terminals[pane] : undefined));
  const activePlugins = useActivePlugins(m);
  const adapted = leafView(leaf);
  const activePlugin = adapted ? activePlugins.find((p) => p.id === adapted.plugin) : undefined;
  // A plugin's pane's title follows its plugin's state too (a chat renamed).
  const adaptedTitle = useViewsOf(() => (adapted ? paneTitle(m, leaf, pane) : ''));
  const title = L.isTerminalLeaf(leaf) ? terminalTitle(record, pane) : adapted ? adaptedTitle : paneTitle(m, leaf, pane);
  // What a plugin pane's body says here: its state beside the title, its
  // actions before the pane's own (ui/PaneHeaderSlot.tsx).
  const content = usePaneHeaderContent(usePaneHeaderStore(adapted || L.isPreviewLeaf(leaf) ? paneHeaderKey(m, pane) : undefined));
  const ref = useRef<HTMLDivElement>(null);
  // The content's own zoom (a pinch, Ctrl with the wheel: zoom.ts) after
  // that state, on every pane, focused or not.
  const paneEl = () => ref.current?.closest('.pane[data-pane]');
  const zoomPercent = usePaneZoomPercent(paneEl);
  const status =
    zoomPercent === undefined
      ? content.status
      : [...content.status, <PaneZoomLevel key="zoom" percent={zoomPercent} onReset={() => void resetPaneZoom(paneEl())} />];
  const onRename = L.isTerminalLeaf(leaf)
    ? () => startPaneRename(m, pane)
    : adapted && activePlugin
      ? (() => {
          const { def, on } = paneView(adapted.plugin, adapted.kind, m);
          return on && def?.startRename ? () => def.startRename!(m, adapted) : undefined;
        })()
      : undefined;
  // One stop of the Tab key: the header; its buttons are reached with the
  // arrows, also those drawn later into it (a plugin's, a panel body's).
  useEffect(() => quiet(ref.current));
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof MutationObserver === 'undefined') return;
    const mo = new MutationObserver(() => quiet(el));
    mo.observe(el, { childList: true, subtree: true });
    return () => mo.disconnect();
  }, []);
  // A panel shown as this pane draws the panel's header (panelHeader.tsx),
  // with the pane's menu, Move to Sidebar and Close in it.
  const panel = adapted && activePlugin && paneView(adapted.plugin, adapted.kind, m).on ? panelOfView(adapted) : undefined;
  const place = useMemo<PanelPanePlace | undefined>(
    () =>
      panel && adapted
        ? {
            actions: paneOwnActions(m, pane, leaf, { zoomed, placed: true }),
            menu: () => paneMenu(m, pane),
            onMoveBack: () => void moveToSidebar(m, pane, adapted),
            onClose: () => void actions.closePane(m, pane),
            closeLabel: t('command.pane.close'),
            closeCommand: 'pane.close',
          }
        : undefined,
    [panel, m, pane, leaf, zoomed],
  );
  return (
    <div
      ref={ref}
      className={`pane-header ${zoomed ? '' : 'draggable'} ${focused ? 'focused' : ''}`}
      role="toolbar"
      aria-label={t('pane.toolbar', { title })}
      tabIndex={0}
      data-pane={pane}
      data-m={m}
      onPointerDown={(ev) => {
        if (ev.button !== 0 || zoomed || (ev.target as HTMLElement).closest('button, input')) return;
        if (L.isHeld(pane)) return;
        startPaneDrag(ev, { m, pane, ws, label: title });
      }}
      // A press focuses the pane and leaves the keyboard in it, not on the
      // header; one on a button of the header's toolbars leaves it where it is.
      onMouseDown={(e) => {
        const target = e.target as HTMLElement;
        if (target.closest('input')) return;
        if (target.closest('button')) {
          if (target.closest('.ui-action-bar')) e.preventDefault();
          return;
        }
        e.preventDefault();
        actions.focusPane(m, pane);
      }}
      onFocus={() => !focused && terms.navigate(m, { pane })}
      onKeyDown={(e) => onHeaderKey(e, m, pane, onRename)}
      onContextMenu={(e) => !(e.target as HTMLElement).closest('input') && openMenu(e, paneMenu(m, pane))}
    >
      {L.isTerminalLeaf(leaf) ? (
        <>
          <TerminalHeading m={m} terminal={pane} home={home} viewStatus={status} />
          <TerminalActions m={m} pane={pane} leaf={leaf} zoomed={zoomed} />
        </>
      ) : adapted ? (
        <PanelPanePlace.Provider value={place ?? null}>
          <PluginHeading m={m} pane={pane} view={adapted} home={home} contentStatus={status} activePlugin={activePlugin} />
        </PanelPanePlace.Provider>
      ) : L.isPreviewLeaf(leaf) ? (
        <>
          <Eye className="pane-kind" />
          <FileTitle
            m={m}
            path={leaf.preview.path}
            className="pane-title"
            tooltip={(gone) => [t('preview.paneTitle', { machine, path: leaf.preview.path }), gone].filter(Boolean).join(' · ')}
          >
            {title}
          </FileTitle>
          <PaneHeaderStatus status={status} />
          <PanePath m={m} path={leaf.preview.path} displayPath={dirname(leaf.preview.path)} home={home} />
        </>
      ) : null}
      {!L.isTerminalLeaf(leaf) && !place && <PaneActions m={m} pane={pane} leaf={leaf} zoomed={zoomed} content={content.actions} />}
    </div>
  );
});

/** How much a pane's content is zoomed on its own; pressing it resets the
 * zoom, the keyboard staying where it is. */
function PaneZoomLevel({ percent, onReset }: { percent: number; onReset(): void }) {
  return (
    <Tooltip content={t('pane.zoomedHint', { percent })}>
      <button
        type="button"
        className="pane-zoom-level"
        aria-label={t('pane.resetZoom', { percent })}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onReset}
      >
        <Badge tone="accent">{`${percent}%`}</Badge>
      </button>
    </Tooltip>
  );
}

/** Takes a header's buttons out of the Tab order (the header is the stop). */
function quiet(el: HTMLElement | null) {
  el?.querySelectorAll('button').forEach((b) => {
    if (b.tabIndex !== -1) b.tabIndex = -1;
  });
}

/** The buttons plugins add to a terminal's pane header
 * (PluginDef.headerActions), each an item of the header's toolbar in its
 * plugin's error boundary, with its priority (keepInNarrow: never folds),
 * before the pane's own (PaneActions). */
export function terminalHeaderItems(plugins: readonly PluginDef[], props: TerminalHeaderProps): ActionBarItem[] {
  return plugins.flatMap((p) =>
    (p.headerActions ?? []).map((entry, i): ActionBarItem => {
      const e = isHeaderActionEntry(entry) ? entry : { component: entry };
      const Comp = e.component;
      return {
        id: `${p.id}:${e.id ?? i}`,
        kind: 'custom',
        label: t(p.title),
        priority: e.keepInNarrow ? PINNED : (e.priority ?? 0),
        render: () => (
          <span className="pane-plugin-buttons">
            <PluginBoundary plugin={t(p.title)} pluginId={p.id} compact>
              <Comp {...props} />
            </PluginBoundary>
          </span>
        ),
      };
    }),
  );
}

/** The plugins' buttons of a terminal's header (those that are on), then
 * the pane's own. */
function TerminalActions({ m, pane, leaf, zoomed }: { m: string; pane: string; leaf: L.TerminalLeaf; zoomed: boolean }) {
  const content = terminalHeaderItems(useActivePlugins(m), { m, terminal: pane, leaf });
  return <PaneActions m={m} pane={pane} leaf={leaf} zoomed={zoomed} content={content} />;
}

/** Clickable path subtitle in a pane header: copies the full path to the
 * clipboard with a confirmation toast while still allowing header drags;
 * its menu is the path's own (pathMenu: Reveal in Explorer and in the
 * system's file manager, a terminal there), not the pane's. */
export function PanePath({
  m,
  path,
  displayPath,
  home,
  isDir = false,
  terminal,
}: {
  m: string;
  path?: string;
  displayPath?: string;
  home?: string;
  isDir?: boolean;
  terminal?: string;
}) {
  const down = useRef<{ x: number; y: number } | null>(null);
  const full = path ?? '';
  const shown = shortPath(displayPath ?? full, home);
  return (
    <Tooltip content={full ? t('pane.copyPathHint', { path: full }) : undefined}>
      <span
        className={full ? 'pane-cwd copyable' : 'pane-cwd'}
        data-path={full || undefined}
        onContextMenu={(e) => {
          if (!full) return;
          e.stopPropagation();
          openMenu(e, terminal ? terminalDirectoryEntries(m, terminal, full, true) : pathMenu(m, full, isDir));
        }}
        onPointerDown={(e) => {
          down.current = e.button === 0 ? { x: e.screenX, y: e.screenY } : null;
        }}
        onClick={(e) => {
          const start = down.current;
          down.current = null;
          if (!full) return;
          if (start && Math.hypot(e.screenX - start.x, e.screenY - start.y) >= 6) return;
          // Says whether it copied, never failing silently.
          void copyWithFeedback(full, { done: t('pane.pathCopied', { path: full }) });
        }}
      >
        <bdi>{shown}</bdi>
      </span>
    </Tooltip>
  );
}

/** A terminal's state, title (renamed by a double click), agent, its
 * view's state (viewStatus) and folder. */
function TerminalHeading({
  m,
  terminal,
  home,
  viewStatus,
}: {
  m: string;
  terminal: string;
  home?: string;
  viewStatus: readonly React.ReactNode[];
}) {
  const record = useTerms((s) => s.machines[m]?.terminals[terminal]);
  const cwd = useTerms(() => terms.directory(m, terminal));
  const agent = agentOf(record);
  const status = agentStatus(record);
  return (
    <>
      {status && <StatusDot status={status} />}
      {agent && <AgentIcon kind={agent} className="pane-kind" />}
      <PaneTitle m={m} terminal={terminal} title={terminalTitle(record, terminal)} name={paneName(record)} />
      {agent && <span className="pane-agent">{agent}</span>}
      <PaneHeaderStatus status={viewStatus} />
      <PanePath m={m} path={cwd} terminal={terminal} home={home} />
    </>
  );
}

/** A pane's title; double-clicking it renames the pane (unless read-only),
 * as tabs and workspaces are renamed. */
export function PaneTitle({ m, terminal, title, name }: { m: string; terminal: string; title: string; name: string }) {
  const renaming = useStore((s) =>
    s.renaming?.kind === 'pane' && s.renaming.m === m && s.renaming.id === terminal ? s.renaming : undefined,
  );
  if (renaming) return <RenameField edit={renaming} value={name || title} className="pane-title-edit" />;
  return (
    <Tooltip content={title || name}>
      <span className="pane-title editable" tabIndex={-1} onDoubleClick={() => startPaneRename(m, terminal)}>
        {name || title}
      </span>
    </Tooltip>
  );
}

/** A plugin's pane: its custom header (PaneViewDef.header) when it provides
 * one, else its agent's state (ViewStatusDef), its icon, title and path;
 * with either, what its body says of its state (contentStatus) after the
 * title. */
function PluginHeading({
  m,
  pane,
  view,
  home,
  contentStatus = [],
  activePlugin,
}: {
  m: string;
  pane: string;
  view: L.PluginView;
  home?: string;
  contentStatus?: readonly React.ReactNode[];
  activePlugin?: PluginDef;
}) {
  const resolved = activePlugin ? paneView(activePlugin.id, view.kind, m) : undefined;
  const d = useDescribeView(m, view);
  const status = useViewStatus(m, view);
  if (resolved?.on && resolved.def?.header) {
    const Header = resolved.def.header;
    return (
      <>
        <PluginBoundary plugin={pluginName(activePlugin!.id)} pluginId={view.plugin} compact resetKey={JSON.stringify(view)}>
          <Header m={m} pane={pane} view={view} home={home} />
        </PluginBoundary>
        <PaneHeaderStatus status={contentStatus} />
      </>
    );
  }
  return (
    <>
      {status && <StatusDot status={status} />}
      <LeafIcon m={m} leaf={{ view }} className="pane-kind" />
      <ViewTitle
        m={m}
        view={view}
        className="pane-title"
        tooltip={(gone) => [d.aboutTitle ?? d.title, d.path, gone].filter(Boolean).join(' · ')}
      >
        {d.title}
      </ViewTitle>
      <PaneHeaderStatus status={contentStatus} />
      {d.path && <PanePath m={m} path={d.path} isDir={d.directory === d.path} home={home} />}
    </>
  );
}

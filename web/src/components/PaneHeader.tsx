import { memo, useEffect, useRef } from 'react';
import { Eye } from 'lucide-react';
import { useStore } from '../state/store';
import { terms, useTerms } from '../state/terms';
import * as L from '../term/layout';
import { agentOf, agentStatus, paneName, shortPath, terminalTitle } from '../lib/machine';
import { actions, dirname, paneTitle } from '../actions';
import { StatusDot } from './StatusDot';
import { AgentIcon } from './AgentIcon';
import { InlineRename } from '../ui/InlineRename';
import { CodeIcon } from './icons';
import { startPaneDrag } from '../paneDrag';
import { openMenu } from '../contextMenu';
import { openPaneMenu, paneMenu } from '../menus';
import { pathMenu } from '../pathMenu';
import { isMenuKey, isRenameKey } from '../rowKeys';
import { PaneActions } from './PaneActions';
import { PluginBoundary } from './PluginBoundary';
import { t } from '../i18n';
import { FileTitle, LeafIcon, pluginName, ViewTitle } from './PluginPane';
import { paneView, TerminalHeaderActions, useActivePlugins, useDescribeView, useViewsOf, useViewStatus } from '../plugins/registry';

interface Props {
  m: string;
  /** The pane's key (term/layout.ts paneKey). */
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
  const viewOnly = useStore((s) => s.viewOnly);
  const home = useStore((s) => s.machines[m]?.info?.home);
  const machine = useStore((s) => s.machines[m]?.label ?? m);
  // The terminal's record, for its title, agent and folder.
  const record = useTerms((s) => (L.isTerminalLeaf(leaf) ? s.machines[m]?.terminals[pane] : undefined));
  useActivePlugins();
  // A plugin's pane's title follows its plugin's state too (a chat renamed).
  useViewsOf(() => (L.isPluginLeaf(leaf) ? paneTitle(m, leaf, pane) : ''));
  const title = L.isTerminalLeaf(leaf) ? terminalTitle(record, pane) : paneTitle(m, leaf, pane);
  const ref = useRef<HTMLDivElement>(null);
  const onRename = viewOnly
    ? undefined
    : L.isTerminalLeaf(leaf)
      ? () => actions.startRename('pane', m, pane)
      : L.isPluginLeaf(leaf)
        ? (() => {
            const { def, on } = paneView(leaf.view.plugin, leaf.view.kind);
            return on && def?.startRename ? () => def.startRename!(m, leaf.view) : undefined;
          })()
        : undefined;
  // One stop of the Tab key: the header; its buttons are reached with the arrows.
  useEffect(() => ref.current?.querySelectorAll('button').forEach((b) => (b.tabIndex = -1)));
  return (
    <div
      ref={ref}
      className={`pane-header ${viewOnly || zoomed ? '' : 'draggable'} ${focused ? 'focused' : ''}`}
      role="toolbar"
      aria-label={t('pane.toolbar', { title })}
      tabIndex={0}
      data-pane={pane}
      data-m={m}
      onPointerDown={(ev) => {
        if (ev.button !== 0 || viewOnly || zoomed || (ev.target as HTMLElement).closest('button, input')) return;
        startPaneDrag(ev, { m, pane, ws, label: title });
      }}
      // A press focuses the pane and leaves the keyboard in it, not on the header.
      onMouseDown={(e) => {
        if ((e.target as HTMLElement).closest('button, input')) return;
        e.preventDefault();
        actions.focusPane(m, pane);
      }}
      onFocus={() => !focused && terms.mutate(m, (l) => L.focusPane(l, pane))}
      onKeyDown={(e) => onHeaderKey(e, m, pane, onRename)}
      onContextMenu={(e) => !(e.target as HTMLElement).closest('input') && openMenu(e, paneMenu(m, pane))}
    >
      {L.isTerminalLeaf(leaf) ? (
        <>
          <TerminalHeading m={m} terminal={pane} home={home} />
          <TerminalHeaderActions m={m} terminal={pane} leaf={leaf} />
        </>
      ) : L.isCodeLeaf(leaf) ? (
        <>
          <CodeIcon className="pane-kind" />
          <span className="pane-title" title={t('code.paneTitle', { machine, folder: leaf.code.folder || '~' })}>
            {title}
          </span>
          <PanePath m={m} path={leaf.code.folder} isDir home={home} />
        </>
      ) : L.isPluginLeaf(leaf) ? (
        <PluginHeading m={m} pane={pane} view={leaf.view} home={home} />
      ) : (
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
          <PanePath m={m} path={leaf.preview.path} displayPath={dirname(leaf.preview.path)} home={home} />
        </>
      )}
      <PaneActions m={m} pane={pane} leaf={leaf} zoomed={zoomed} />
    </div>
  );
});

/** Clickable path subtitle in a pane header: copies the full path to the
 * clipboard with a confirmation toast while still allowing header drags;
 * its menu is the path's own (pathMenu: Reveal in Explorer and in the
 * system's file manager, a terminal there), not the pane's. */
function PanePath({
  m,
  path,
  displayPath,
  home,
  isDir = false,
}: {
  m: string;
  path?: string;
  displayPath?: string;
  home?: string;
  isDir?: boolean;
}) {
  const down = useRef<{ x: number; y: number } | null>(null);
  const full = path ?? '';
  const shown = shortPath(displayPath ?? full, home);
  return (
    <span
      className={full ? 'pane-cwd copyable' : 'pane-cwd'}
      title={full ? t('pane.copyPathHint', { path: full }) : undefined}
      data-path={full || undefined}
      onContextMenu={(e) => {
        if (!full) return;
        e.stopPropagation();
        openMenu(e, pathMenu(m, full, isDir));
      }}
      onPointerDown={(e) => {
        down.current = e.button === 0 ? { x: e.screenX, y: e.screenY } : null;
      }}
      onClick={(e) => {
        const start = down.current;
        down.current = null;
        if (!full) return;
        if (start && Math.hypot(e.screenX - start.x, e.screenY - start.y) >= 6) return;
        const write = navigator.clipboard?.writeText(full);
        if (write) {
          void write.then(
            () => useStore.getState().toast(t('pane.pathCopied', { path: full })),
            () => {},
          );
        }
      }}
    >
      <bdi>{shown}</bdi>
    </span>
  );
}

/** A terminal's state, title (renamed by a double click), agent and folder. */
function TerminalHeading({ m, terminal, home }: { m: string; terminal: string; home?: string }) {
  const record = useTerms((s) => s.machines[m]?.terminals[terminal]);
  const agent = agentOf(record);
  const status = agentStatus(record);
  const cwd = terms.directory(m, terminal);
  return (
    <>
      {status && <StatusDot status={status} />}
      {agent && <AgentIcon kind={agent} className="pane-kind" />}
      <PaneTitle m={m} terminal={terminal} title={terminalTitle(record, terminal)} name={paneName(record)} />
      {agent && <span className="pane-agent">{agent}</span>}
      <PanePath m={m} path={cwd} isDir home={home} />
    </>
  );
}

/** A pane's title; double-clicking it renames the pane (unless read-only),
 * as tabs and workspaces are renamed. */
export function PaneTitle({ m, terminal, title, name }: { m: string; terminal: string; title: string; name: string }) {
  const viewOnly = useStore((s) => s.viewOnly);
  const renaming = useStore((s) => s.renaming?.kind === 'pane' && s.renaming.m === m && s.renaming.id === terminal);
  const setRenaming = useStore((s) => s.setRenaming);
  if (renaming)
    return (
      <InlineRename
        className="pane-title-edit"
        value={name || title}
        onDone={(v) => {
          setRenaming(undefined);
          if (v !== undefined && v !== name) void actions.renamePane(m, terminal, v);
        }}
      />
    );
  return (
    <span
      className={`pane-title ${viewOnly ? '' : 'editable'}`}
      tabIndex={viewOnly ? undefined : -1}
      title={viewOnly ? title : t('pane.rename', { label: name || title })}
      onDoubleClick={() => !viewOnly && setRenaming({ kind: 'pane', m, id: terminal })}
    >
      {name || title}
    </span>
  );
}

/** A plugin's pane: its custom header (PaneViewDef.header) when it provides
 * one, else its agent's state (ViewStatusDef), its icon, title and path. */
function PluginHeading({ m, pane, view, home }: { m: string; pane: string; view: L.PluginView; home?: string }) {
  const { def, on } = paneView(view.plugin, view.kind);
  const d = useDescribeView(m, view);
  const status = useViewStatus(m, view);
  if (on && def?.header) {
    const Header = def.header;
    return (
      <PluginBoundary plugin={pluginName(view.plugin)} compact resetKey={JSON.stringify(view)}>
        <Header m={m} pane={pane} view={view} home={home} />
      </PluginBoundary>
    );
  }
  return (
    <>
      {status && <StatusDot status={status} />}
      <LeafIcon m={m} leaf={{ view }} className="pane-kind" />
      <ViewTitle m={m} view={view} className="pane-title" tooltip={(gone) => [d.title, d.path, gone].filter(Boolean).join(' · ')}>
        {d.title}
      </ViewTitle>
      {d.path && <PanePath m={m} path={d.path} isDir={d.directory === d.path} home={home} />}
    </>
  );
}

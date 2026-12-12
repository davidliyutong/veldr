import { useMemo, useState } from 'react';
import { AppWindow, Cpu, ExternalLink, MonitorUp, MonitorX, SquareTerminal, X } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '../../state/store';
import { terms } from '../../state/terms';
import { isLive } from '../../term/protocol';
import { t } from '../../i18n';
import { selectScope } from '../../selectionScope';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { copyWithFeedback, showToast } from '../../ui/toast';
import { closeGuiWindow, guiKey, openGuiWindow, terminalWindows, useGui, type GuiErrorDetail, type GuiGpu, type GuiWindow } from './state';
import { enableGui } from './enable';
import { gpuLabel, GuiOverridesNote, overridden } from './GuiGpus';
import { actions } from '../../actions';
import { Badge, IconButton, pick, Popover, Tooltip, usePopoverTrigger } from '../../ui';
import './gui.css';

interface Entry {
  m: string;
  w: GuiWindow;
}

const windowTitle = (w: GuiWindow) => w.title || t('gui.untitled');

/** Opens the browser window showing a program window, or says that the
 * browser blocked it. */
function openWindow(m: string, w: GuiWindow) {
  if (!openGuiWindow(m, w)) useStore.getState().toast(t('gui.popupBlocked'), undefined, undefined, 'warning');
}

/** A program window's menu: open it, show the terminal its program runs
 * in (its pane, or a tab of its own when it is in none), and ask it to
 * close as its own close button does (not for a viewer). */
export function guiWindowMenu(m: string, w: GuiWindow): MenuEntry[] {
  const source = w.terminal ? terms.terminal(m, w.terminal) : undefined;
  const title = windowTitle(w);
  return [
    { label: t('gui.menu.open'), icon: <ExternalLink />, run: () => openWindow(m, w) },
    {
      label: t('gui.menu.showTerminal'),
      icon: <SquareTerminal />,
      disabled: !w.terminal || !source || !isLive(source),
      run: () => w.terminal && void actions.showTerminal(m, w.terminal),
    },
    ...(useStore.getState().viewOnly
      ? []
      : [
          'sep' as const,
          {
            label: t('gui.menu.close'),
            icon: <X />,
            danger: true,
            run: () =>
              void closeGuiWindow(m, w.id).then((ok) =>
                ok ? showToast(t('gui.closeAsked', { title })) : showToast(t('gui.closeFailed', { title }), 'error'),
              ),
          },
        ]),
  ];
}

/** The menu of a list of program windows: the window's own items, or one
 * submenu of them per window. */
function windowsMenu(entries: readonly Entry[]): MenuEntry[] {
  if (entries.length === 1) return guiWindowMenu(entries[0].m, entries[0].w);
  return entries.map((e) => ({ label: windowTitle(e.w), icon: <AppWindow />, submenu: guiWindowMenu(e.m, e.w) }));
}

/** A button listing program windows (one opens directly) in a searchable
 * list, grouped by machine when they are on several; a pane's also offers
 * new panes on each of its machine's GPUs (gpus). Its context menu has
 * each window's own items (guiWindowMenu). */
function WindowsButton({
  entries,
  className,
  label,
  gpus,
}: {
  entries: Entry[];
  className?: string;
  label?: string;
  gpus?: { m: string; pane: string; list: GuiGpu[] };
}) {
  const [open, setOpen] = useState(false);
  const unseen = useGui((g) => entries.some((e) => g.unseen[guiKey(e.m, e.w.id)]));
  const collapsed = useGui((g) => g.collapsed);
  const labels = useStore(useShallow((s) => Object.fromEntries(Object.entries(s.machines).map(([id, st]) => [id, st.label]))));
  const gpuItems = (gpus?.list ?? []).map((g) => ({
    value: `gpu:${g.uuid}`,
    label: t('gui.gpu.newPane', { gpu: gpuLabel(g) }),
    icon: <Cpu />,
    group: t('gui.gpu.choice'),
  }));
  if (entries.length === 0 && gpuItems.length === 0) return null;
  const title = (e: Entry) => windowTitle(e.w);
  const machines = new Set(entries.map((e) => e.m));
  const openOne = (e: Entry) => openWindow(e.m, e.w);
  const choose = async (anchor: HTMLElement) => {
    setOpen(true);
    const key = await pick(anchor, {
      items: [
        ...entries.map((e) => ({
          value: guiKey(e.m, e.w.id),
          label: title(e),
          description: collapsed[guiKey(e.m, e.w.id)] ? `${e.w.w}×${e.w.h} · ${t('gui.collapsedMark')}` : `${e.w.w}×${e.w.h}`,
          icon: <AppWindow />,
          group: machines.size > 1 || gpuItems.length ? (labels[e.m] ?? e.m) : undefined,
        })),
        ...gpuItems,
      ],
      keepOrder: true,
      label: t('gui.windows'),
      placeholder: t('gui.findWindow'),
      onItemContextMenu: (ev, k) => {
        const entry = entries.find((x) => guiKey(x.m, x.w.id) === k);
        if (entry) openMenu(ev, guiWindowMenu(entry.m, entry.w));
      },
    });
    setOpen(false);
    if (key?.startsWith('gpu:') && gpus) return void actions.split(gpus.m, gpus.pane, 'right', undefined, key.slice(4));
    const e = entries.find((x) => guiKey(x.m, x.w.id) === key);
    if (e) openOne(e);
  };
  const direct = entries.length === 1 && gpuItems.length === 0;
  return (
    <Tooltip content={direct ? t('gui.openTitle', { title: title(entries[0]) }) : t('gui.windows')}>
      <button
        type="button"
        className={`gui-windows ${className ?? ''} ${unseen ? 'attention' : ''}`}
        aria-label={direct ? t('gui.openTitle', { title: title(entries[0]) }) : t('gui.windows')}
        aria-haspopup={direct ? undefined : 'listbox'}
        aria-expanded={direct ? undefined : open}
        onClick={(ev) => (direct ? openOne(entries[0]) : void choose(ev.currentTarget))}
        onContextMenu={(ev) => entries.length > 0 && openMenu(ev, windowsMenu(entries))}
      >
        {entries.length === 0 ? <Cpu /> : <AppWindow />}
        {(label || entries.length > 1) && <span className="gui-count">{label ?? entries.length}</span>}
      </button>
    </Tooltip>
  );
}

/** Pane header button for the windows of programs started in the
 * terminal; on a machine with several NVIDIA GPUs its menu also opens a
 * new pane on one of them (its programs get that GPU when they name
 * none). */
export function PaneGuiButton({ m, terminal }: { m: string; terminal: string }) {
  const windows = useGui(useShallow((g) => terminalWindows(g, m, terminal)));
  const entries = useMemo(() => windows.map((w) => ({ m, w })), [windows, m]);
  const st = useGui((g) => g.machines[m]);
  const viewOnly = useStore((s) => s.viewOnly);
  const list = st?.phase === 'ready' && !viewOnly && !st.overrides?.no_gpu && (st.gpus?.length ?? 0) > 1 ? st.gpus! : [];
  const blocked = st?.overrides?.blocked ?? [];
  const gpus = list.length ? { m, pane: terminal, list: list.filter((g) => !blocked.includes(g.uuid)) } : undefined;
  return <WindowsButton entries={entries} gpus={gpus} />;
}

const X11_UNIX_DIR = '/tmp/.X11-unix';

export interface GuiErrorView {
  hint?: string;
  command?: string;
}

/** Localized explanation and safe remediation command for known display errors.
 * Commands are only constructed for the standard /tmp/.X11-unix path, never
 * trusted from arbitrary wire strings. */
export function describeGuiError(error?: string, detail?: GuiErrorDetail): GuiErrorView {
  const path = detail?.path || X11_UNIX_DIR;
  const standardPath = path === X11_UNIX_DIR;
  switch (detail?.code) {
    case 'x11_dir_owner':
      return {
        hint: t('gui.errorHint.x11DirOwner', {
          path,
          owner: detail.owner || '?',
          user: detail.user || '?',
          mode: detail.mode || '?',
        }),
        ...(standardPath ? { command: `sudo chown root:root ${X11_UNIX_DIR} && sudo chmod 1777 ${X11_UNIX_DIR}` } : {}),
      };
    case 'x11_dir_mode':
      return {
        hint: t('gui.errorHint.x11DirMode', { path, mode: detail.mode || '?' }),
        ...(standardPath ? { command: `${detail.owned_by_self ? '' : 'sudo '}chmod 1777 ${X11_UNIX_DIR}` } : {}),
      };
    case 'x11_dir_symlink':
      return { hint: t('gui.errorHint.x11DirSymlink', { path }) };
    case 'x11_dir_not_dir':
      return { hint: t('gui.errorHint.x11DirNotDir', { path }) };
  }
  if (!detail && error?.includes(`${X11_UNIX_DIR} is not a directory owned by root or the user with the sticky bit`)) {
    return {
      hint: t('gui.errorHint.x11DirLegacy', { path: X11_UNIX_DIR }),
      command: `sudo chown root:root ${X11_UNIX_DIR} && sudo chmod 1777 ${X11_UNIX_DIR}`,
    };
  }
  return {};
}

/** A machine's failed display in the status bar: a press shows the error
 * the hub reported (the agent's or Xvfb's message) in a popover (the
 * kit's: Escape or a press outside closes it, the keyboard back on the
 * note); the hub retries on its own. Dismissing hides it until the display
 * fails again after recovering. */
export function GuiErrorNote({ m, label, error, detail }: { m: string; label: string; error?: string; detail?: GuiErrorDetail }) {
  const pop = usePopoverTrigger<HTMLButtonElement>();
  const close = () => pop.setOpen(false);
  const title = t('gui.phase.error', { m: label });
  const view = describeGuiError(error, detail);
  const preText = view.command ?? (view.hint ? error : error || t('gui.errorNoDetail'));
  const copyText = view.command ?? error;
  const copyLabel = view.command ? t('gui.copyCommand') : t('gui.copyError');
  return (
    <>
      <Tooltip content={t('gui.errorShow')}>
        <button type="button" {...pop.triggerProps} className="gui-note error">
          <MonitorX />
          {title}
        </button>
      </Tooltip>
      <Popover {...pop.popoverProps} placement="top end" label={title} className="gui-error">
        <div className="gui-error-title">{title}</div>
        {view.hint && <div className="gui-error-hint">{view.hint}</div>}
        {preText && (
          <pre className="gui-error-text" {...selectScope}>
            {preText}
          </pre>
        )}
        <div className="muted small">{t('gui.errorRetry')}</div>
        <div className="gui-error-actions">
          {copyText && (
            <button
              type="button"
              onClick={() => {
                void copyWithFeedback(copyText);
                close();
              }}
            >
              {copyLabel}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              close();
              useStore.getState().openSettings({ page: 'gui', machine: m });
            }}
          >
            {t('menu.machineSettings')}
          </button>
          <button
            type="button"
            onClick={() => {
              close();
              useGui.getState().dismiss(m);
            }}
          >
            {t('gui.dismiss')}
          </button>
        </div>
      </Popover>
    </>
  );
}

/** Status bar entry: every program window, and displays being prepared or
 * failing on connected machines (an error the user dismissed stays
 * hidden). */
export function GuiTray() {
  const machines = useGui((g) => g.machines);
  const dismissed = useGui((g) => g.dismissed);
  const connected = useStore(
    useShallow((s) =>
      Object.entries(s.machines)
        .filter(([, st]) => st.status === 'ready')
        .map(([id]) => id),
    ),
  );
  const entries = useMemo(() => Object.values(machines).flatMap((st) => st.windows.map((w) => ({ m: st.m, w }))), [machines]);
  const notes = useMemo(
    () =>
      Object.values(machines).filter(
        (st) =>
          connected.includes(st.m) && (st.phase === 'installing' || st.phase === 'starting' || (st.phase === 'error' && !dismissed[st.m])),
      ),
    [machines, dismissed, connected],
  );
  const labels = useStore(useShallow((s) => Object.fromEntries(Object.entries(s.machines).map(([id, st]) => [id, st.label]))));
  const temporary = useMemo(
    () => Object.values(machines).filter((st) => connected.includes(st.m) && (overridden(st.overrides) || st.pending)),
    [machines, connected],
  );
  return (
    <>
      {temporary.map((st) => (
        <GuiOverridesNote key={`o-${st.m}`} m={st.m} label={labels[st.m] ?? st.m} />
      ))}
      {notes.map((n) =>
        n.phase === 'error' ? (
          <GuiErrorNote key={n.m} m={n.m} label={labels[n.m] ?? n.m} error={n.error} detail={n.error_detail} />
        ) : (
          <span key={n.m} className={`gui-note ${n.phase}`}>
            {t(`gui.phase.${n.phase}` as 'gui.phase.installing', { m: labels[n.m] ?? n.m })}
          </span>
        ),
      )}
      <WindowsButton entries={entries} className="gui-tray" label={String(entries.length)} />
    </>
  );
}

/** A machine's display state, for the settings tab. */
export function GuiMachineStatus({ m }: { m: string }) {
  const st = useGui((g) => g.machines[m]);
  if (!st) return null;
  const view = st.phase === 'error' ? describeGuiError(st.error, st.error_detail) : undefined;
  const errTitle = view?.hint ? (view.command ? `${view.hint} ${view.command}` : view.hint) : st.error;
  return (
    <Tooltip content={errTitle}>
      <span className={`gui-state ${st.phase}`}>
        {t(`gui.state.${st.phase}` as 'gui.state.ready')}
        {st.phase === 'ready' && st.display === 'xwayland' && ` · ${t('gui.state.gpuDisplay')}`}
        {st.phase === 'ready' && st.view_only && ` · ${t('gui.state.viewOnly')}`}
        {overridden(st.overrides) && (
          <>
            {' '}
            <Badge tone="warning" title={t('gui.override.temporary.desc')}>
              {t('gui.override.temporary')}
            </Badge>
          </>
        )}
        {st.gpu && st.phase === 'ready' && ' · VirtualGL'}
        {st.phase === 'ready' && st.vulkan_gpu !== undefined && (
          <Tooltip content={t(st.pick ? 'gui.state.vulkanPick.desc' : 'gui.state.vulkanGpu.desc', { n: st.vulkan_gpu })}>
            <span data-vulkan-gpu={st.vulkan_gpu}>
              {` · ${t(st.pick ? 'gui.state.vulkanPick' : 'gui.state.vulkanGpu', { n: st.vulkan_gpu })}`}
            </span>
          </Tooltip>
        )}
      </span>
    </Tooltip>
  );
}

/** Enables program windows in the machine's open terminals. */
export function GuiEnableButton({ m, disabled }: { m: string; disabled?: boolean }) {
  const ready = useGui((g) => g.machines[m]?.phase === 'ready');
  const [busy, setBusy] = useState(false);
  return (
    <IconButton
      icon={MonitorUp}
      label={t('gui.enableOpen')}
      busy={busy}
      disabledReason={disabled ? 'viewOnly' : busy ? 'running' : !ready ? { text: t('gui.enableNotReady') } : undefined}
      onPress={async () => {
        setBusy(true);
        await enableGui(m);
        setBusy(false);
      }}
    />
  );
}

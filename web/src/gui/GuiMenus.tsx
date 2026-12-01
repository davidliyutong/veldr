import { useCallback, useMemo, useRef, useState } from 'react';
import { AppWindow, MonitorUp, MonitorX } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '../state/store';
import { t } from '../i18n';
import { selectScope } from '../selectionScope';
import { guiKey, openGuiWindow, terminalWindows, useGui, type GuiErrorDetail, type GuiWindow } from './state';
import { enableGui } from './enable';
import { useDismiss } from '../components/useDismiss';
import { pick } from '../components/Picker';

interface Entry {
  m: string;
  w: GuiWindow;
}

/** A button listing program windows (one opens directly) in a searchable
 * list, grouped by machine when they are on several. */
function WindowsButton({ entries, className, label }: { entries: Entry[]; className?: string; label?: string }) {
  const [open, setOpen] = useState(false);
  const unseen = useGui((g) => entries.some((e) => g.unseen[guiKey(e.m, e.w.id)]));
  const labels = useStore(useShallow((s) => Object.fromEntries(Object.entries(s.machines).map(([id, st]) => [id, st.label]))));
  if (entries.length === 0) return null;
  const title = (e: Entry) => e.w.title || t('gui.untitled');
  const machines = new Set(entries.map((e) => e.m));
  const openOne = (e: Entry) => {
    if (!openGuiWindow(e.m, e.w)) useStore.getState().toast(t('gui.popupBlocked'), undefined, undefined, 'warning');
  };
  const choose = async (anchor: HTMLElement) => {
    setOpen(true);
    const key = await pick(anchor, {
      items: entries.map((e) => ({
        value: guiKey(e.m, e.w.id),
        label: title(e),
        description: `${e.w.w}×${e.w.h}`,
        icon: <AppWindow />,
        group: machines.size > 1 ? (labels[e.m] ?? e.m) : undefined,
      })),
      keepOrder: true,
      label: t('gui.windows'),
      placeholder: t('gui.findWindow'),
    });
    setOpen(false);
    const e = entries.find((x) => guiKey(x.m, x.w.id) === key);
    if (e) openOne(e);
  };
  return (
    <span className="gui-menu-anchor">
      <button
        className={`${className ?? ''} ${unseen ? 'attention' : ''}`}
        title={entries.length === 1 ? t('gui.openTitle', { title: title(entries[0]) }) : t('gui.windows')}
        aria-haspopup={entries.length > 1 ? 'listbox' : undefined}
        aria-expanded={entries.length > 1 ? open : undefined}
        onClick={(ev) => (entries.length === 1 ? openOne(entries[0]) : void choose(ev.currentTarget))}
      >
        <AppWindow />
        {(label || entries.length > 1) && <span className="gui-count">{label ?? entries.length}</span>}
      </button>
    </span>
  );
}

/** Pane header button for the windows of programs started in the terminal. */
export function PaneGuiButton({ m, terminal }: { m: string; terminal: string }) {
  const windows = useGui(useShallow((g) => terminalWindows(g, m, terminal)));
  const entries = useMemo(() => windows.map((w) => ({ m, w })), [windows, m]);
  return <WindowsButton entries={entries} />;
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

/** A machine's failed display in the status bar: clicking shows the error
 * the hub reported (the agent's or Xvfb's message); the hub retries on
 * its own. Dismissing hides it until the display fails again after
 * recovering. */
export function GuiErrorNote({ m, label, error, detail }: { m: string; label: string; error?: string; detail?: GuiErrorDetail }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, ref, close);
  const title = t('gui.phase.error', { m: label });
  const view = describeGuiError(error, detail);
  const preText = view.command ?? (view.hint ? error : error || t('gui.errorNoDetail'));
  const copyText = view.command ?? error;
  const copyLabel = view.command ? t('gui.copyCommand') : t('gui.copyError');
  return (
    <span className="gui-menu-anchor" ref={ref}>
      <button className="gui-note error" aria-expanded={open} title={t('gui.errorShow')} onClick={() => setOpen(!open)}>
        <MonitorX />
        {title}
      </button>
      {open && (
        <div className="gui-menu gui-error" data-float="" role="dialog" aria-label={title}>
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
                onClick={() => {
                  void navigator.clipboard?.writeText(copyText).catch(() => {});
                  setOpen(false);
                }}
              >
                {copyLabel}
              </button>
            )}
            <button
              onClick={() => {
                setOpen(false);
                useStore.getState().openSettings({ page: 'gui', machine: m });
              }}
            >
              {t('menu.machineSettings')}
            </button>
            <button
              onClick={() => {
                setOpen(false);
                useGui.getState().dismiss(m);
              }}
            >
              {t('gui.dismiss')}
            </button>
          </div>
        </div>
      )}
    </span>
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
  return (
    <>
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
    <span className={`gui-state ${st.phase}`} title={errTitle}>
      {t(`gui.state.${st.phase}` as 'gui.state.ready')}
      {st.phase === 'ready' && st.display === 'xwayland' && ` · ${t('gui.state.gpuDisplay')}`}
      {st.phase === 'ready' && st.view_only && ` · ${t('gui.state.viewOnly')}`}
      {st.gpu && st.phase === 'ready' && ' · VirtualGL'}
      {st.phase === 'ready' && st.vulkan_gpu !== undefined && (
        <span
          data-vulkan-gpu={st.vulkan_gpu}
          title={t(st.pick ? 'gui.state.vulkanPick.desc' : 'gui.state.vulkanGpu.desc', { n: st.vulkan_gpu })}
        >
          {` · ${t(st.pick ? 'gui.state.vulkanPick' : 'gui.state.vulkanGpu', { n: st.vulkan_gpu })}`}
        </span>
      )}
    </span>
  );
}

/** Enables program windows in the machine's open terminals. */
export function GuiEnableButton({ m, disabled }: { m: string; disabled?: boolean }) {
  const ready = useGui((g) => g.machines[m]?.phase === 'ready');
  const [busy, setBusy] = useState(false);
  return (
    <button
      className="icon"
      title={t('gui.enableOpen')}
      aria-label={t('gui.enableOpen')}
      disabled={disabled || !ready || busy}
      onClick={async () => {
        setBusy(true);
        await enableGui(m);
        setBusy(false);
      }}
    >
      <MonitorUp />
    </button>
  );
}

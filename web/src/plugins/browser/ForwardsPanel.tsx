// Right-hand "Port Forwards" panel (`browser.forwards`), laid out as the
// other panels are: a toolbar (Current machine / All machines, Refresh), the
// forwards as a list in a box per Hub, and the add form at the bottom.
// - Defaults to current machine with a toggle to All machines.
// - Grouped cleanly by Hub (`ForwardGroup[]`) so P5c multi-hub grouping slots
//   in without changing row rendering.
// - Each row shows `machine:remotePort → localhost:localPort`, the machine's
//   status, the auto/manual tag, label and connections, and its actions:
//   copy URL, Open in Browser / Open in OS Browser for probed http(s) ports,
//   then change local port (409 port_in_use handling), rename, convert to
//   manual and stop; a failed action's error is shown in its row.
// - Adding a forward from the panel grants that port on this client; its
//   machine is chosen in the app's searchable list (components/Picker.tsx),
//   each machine with its status, as the rows show it.
// - Non-same-host clients (`available === false`) get a read-only view.

import { useEffect, useMemo, useState } from 'react';
import { ArrowRight, Copy, ExternalLink, Globe, Lock, Network, Pencil, Pin, Plus, RefreshCw, Square, Wrench } from 'lucide-react';
import { Picker, type PickerItem } from '../../components/Picker';
import { host, hostCaps } from '../../host';
import { t } from '../../i18n';
import { machineStatusLabel } from '../../lib/machine';
import { useStore } from '../../state/store';
import {
  applyRemoteForwardsEvent,
  browserApi,
  BrowserError,
  errorText,
  grantForward,
  loadForwards,
  noteForward,
  openBrowserTab,
  revokeForward,
  useForwards,
  type Forward,
  type PortProtocol,
} from './api';
import { forwardKey, markForwardStopped, unloadForward } from './frames';
import './browser.css';

export interface ForwardGroup {
  hubId: string;
  hubLabel?: string;
  forwards: Forward[];
}

/** Groups forwards by Hub (`hubId ?? 'local'`), placing `'local'` first and
 * sorting remote Hubs by display label (or ID) and rows by machine then port. */
export function groupForwardsByHub(forwards: readonly Forward[], hubLabels?: Readonly<Record<string, string>>): ForwardGroup[] {
  if (!forwards.length) return [];
  const byHub = new Map<string, Forward[]>();
  for (const f of forwards) {
    const hubId = f.hubId || 'local';
    let list = byHub.get(hubId);
    if (!list) {
      list = [];
      byHub.set(hubId, list);
    }
    list.push(f);
  }
  const hubIds = [...byHub.keys()].sort((a, b) => {
    if (a === 'local') return -1;
    if (b === 'local') return 1;
    const la = hubLabels?.[a] ?? a;
    const lb = hubLabels?.[b] ?? b;
    return la.localeCompare(lb) || a.localeCompare(b);
  });
  return hubIds.map((hubId) => ({
    hubId,
    hubLabel: hubLabels?.[hubId] ?? (hubId !== 'local' ? hubId : undefined),
    forwards: [...byHub.get(hubId)!].sort((a, b) => a.m.localeCompare(b.m) || a.port - b.port),
  }));
}

const isHttpProto = (p?: PortProtocol): p is 'http' | 'https' => p === 'http' || p === 'https';

const copyToClipboard = async (text: string): Promise<boolean> => {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
};

type RowEdit = { kind: 'local'; key: string; value: string } | { kind: 'label'; key: string; value: string };
/** A failed row action: shown in the row it belongs to. */
type RowError = { key: string; text: string };

export function ForwardsPanel() {
  const machineId = useStore((s) => s.machineId);
  const machines = useStore((s) => s.machines);
  const order = useStore((s) => s.order);
  const viewOnly = useStore((s) => s.viewOnly);
  const toast = useStore((s) => s.toast);

  const forwards = useForwards((s) => s.forwards);
  const available = useForwards((s) => s.available);

  const [scope, setScope] = useState<'current' | 'all'>('current');
  const [protos, setProtos] = useState<Record<string, PortProtocol>>({});
  const [edit, setEdit] = useState<RowEdit | undefined>();
  const [rowError, setRowError] = useState<RowError | undefined>();
  const [busyKey, setBusyKey] = useState<string | undefined>();

  const caps = hostCaps();
  const remoteMode = caps.forwards || caps.mode === 'remote';
  const [hubLabels, setHubLabels] = useState<Record<string, string>>({});

  // Add-forward form state: in remote Hub mode every machine on the remote Hub
  // (including its own `local` machine) can be forwarded to this desktop.
  const remoteMachines = useMemo(
    () => order.map((id) => machines[id]).filter((m): m is NonNullable<typeof m> => !!m && (remoteMode || m.kind === 'ssh')),
    [order, machines, remoteMode],
  );
  // The machine the user chose in the form; until then (or once it is gone)
  // the form shows the main view's machine, else the first one. Derived, not
  // synced by an effect, so the main view's machine never overrides a choice.
  const [pickedMachine, setPickedMachine] = useState<string | undefined>();
  const addMachine = useMemo(() => {
    const eligible = (id: string | undefined) => !!id && remoteMachines.some((m) => m.id === id);
    if (eligible(pickedMachine)) return pickedMachine!;
    if (eligible(machineId)) return machineId!;
    return remoteMachines[0]?.id ?? '';
  }, [pickedMachine, machineId, remoteMachines]);
  const machineItems = useMemo<PickerItem[]>(
    () =>
      remoteMachines.map((m) => ({
        value: m.id,
        label: m.label,
        description: machineStatusLabel(m),
        icon: <span className={`mstatus ms-${m.status}`} aria-hidden />,
      })),
    [remoteMachines],
  );
  const [addRemotePort, setAddRemotePort] = useState('');
  const [addLocalPort, setAddLocalPort] = useState('');
  const [addLabel, setAddLabel] = useState('');
  const [addError, setAddError] = useState('');
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    void loadForwards();
    if (!caps.forwards) return;
    return host().forwards.onChanged(applyRemoteForwardsEvent);
  }, [caps.forwards]);

  useEffect(() => {
    if (!caps.hubs) return;
    let dead = false;
    const refresh = () => {
      void host()
        .hubs.list()
        .then((snap) => {
          if (dead) return;
          const labels: Record<string, string> = {};
          for (const h of snap.hubs) labels[h.id] = h.name || h.id;
          setHubLabels(labels);
        })
        .catch(() => {});
    };
    refresh();
    const off = host().hubs.onStatus(refresh);
    return () => {
      dead = true;
      off();
    };
  }, [caps.hubs]);

  const visibleForwards = useMemo(
    () => (scope === 'all' || !machineId ? forwards : forwards.filter((f) => f.m === machineId)),
    [forwards, scope, machineId],
  );

  // Lazily probe listening ports for visible forwarded machines so http(s)
  // forwards offer Open in Browser / Open in OS Browser actions.
  const probeMachineList = useMemo(() => {
    const ids = new Set<string>();
    for (const f of visibleForwards) {
      if (machines[f.m]?.status === 'ready') ids.add(f.m);
    }
    return [...ids].sort().join('\n');
  }, [visibleForwards, machines]);

  useEffect(() => {
    if (!probeMachineList) return;
    const ac = new AbortController();
    const ids = probeMachineList.split('\n');
    for (const id of ids) {
      browserApi
        .listening(id, ac.signal, true)
        .then((ports) => {
          if (ac.signal.aborted) return;
          setProtos((prev) => {
            const next = { ...prev };
            let changed = false;
            for (const p of ports) {
              if (!p.protocol) continue;
              const pk = forwardKey(id, p.port);
              if (next[pk] !== p.protocol) {
                next[pk] = p.protocol;
                changed = true;
              }
            }
            return changed ? next : prev;
          });
        })
        .catch(() => {
          /* ignore transient probe failures */
        });
    }
    return () => ac.abort();
  }, [probeMachineList]);

  const groups = useMemo(() => groupForwardsByHub(visibleForwards, hubLabels), [visibleForwards, hubLabels]);
  const readOnly = available === false || viewOnly;

  const handleCopy = async (f: Forward, proto?: PortProtocol) => {
    const scheme = proto === 'https' ? 'https' : 'http';
    const url = `${scheme}://localhost:${f.local}`;
    await copyToClipboard(url);
    toast(t('browser.forwardsPanel.copiedUrl', { url }));
  };

  const handleOpenBrowser = (f: Forward, proto: 'http' | 'https') => {
    grantForward(f.m, f.port);
    void openBrowserTab(f.m, `${proto}://localhost:${f.port}/`);
  };

  const handleOpenOs = (f: Forward, proto: 'http' | 'https') => {
    window.open(`${proto}://localhost:${f.local}/`, '_blank', 'noopener,noreferrer');
  };

  const handleToManual = async (f: Forward) => {
    const k = forwardKey(f.m, f.port);
    setRowError(undefined);
    setBusyKey(k);
    try {
      const updated = await browserApi.set(f.m, f.port, { mode: 'manual' });
      noteForward(updated);
    } catch (e) {
      setRowError({ key: k, text: errorText(e, machines[f.m]?.label ?? f.m, f.local) });
    } finally {
      setBusyKey(undefined);
    }
  };

  const handleStop = async (f: Forward) => {
    const k = forwardKey(f.m, f.port);
    setRowError(undefined);
    setBusyKey(k);
    revokeForward(f.m, f.port);
    markForwardStopped(f.m, f.port);
    try {
      await browserApi.stop(f.m, f.port);
    } catch {
      /* already gone */
    } finally {
      unloadForward(f.m, f.port);
      void loadForwards();
      setBusyKey(undefined);
    }
  };

  const handleSaveEdit = async (f: Forward) => {
    if (!edit) return;
    const k = forwardKey(f.m, f.port);
    const label = machines[f.m]?.label ?? f.m;
    const fail = (text: string) => setRowError({ key: k, text });
    setRowError(undefined);
    if (edit.kind === 'local') {
      const nextLocal = Number(edit.value.trim());
      if (!Number.isInteger(nextLocal) || nextLocal < 1024 || nextLocal > 65535) {
        fail(t('browser.forwardsPanel.invalidLocalPort'));
        return;
      }
      setBusyKey(k);
      try {
        const updated = await browserApi.set(f.m, f.port, { local: nextLocal });
        noteForward(updated);
        setEdit(undefined);
      } catch (e) {
        if (e instanceof BrowserError && e.code === 'port_in_use') {
          fail(t('browser.error.port_in_use', { port: nextLocal }));
        } else {
          fail(errorText(e, label, nextLocal));
        }
      } finally {
        setBusyKey(undefined);
      }
      return;
    }

    const nextLabel = edit.value.trim();
    setBusyKey(k);
    try {
      const updated = await browserApi.set(f.m, f.port, { label: nextLabel ? nextLabel : null });
      noteForward(updated);
      setEdit(undefined);
    } catch (e) {
      fail(errorText(e, label, f.port));
    } finally {
      setBusyKey(undefined);
    }
  };

  const handleAdd = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setAddError('');
    if (!addMachine) return;
    const remotePort = Number(addRemotePort.trim());
    if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
      setAddError(t('browser.forwardsPanel.invalidPort'));
      return;
    }
    const localStr = addLocalPort.trim();
    let localPort: number | undefined;
    if (localStr) {
      const n = Number(localStr);
      if (!Number.isInteger(n) || n < 1024 || n > 65535) {
        setAddError(t('browser.forwardsPanel.invalidLocalPort'));
        return;
      }
      localPort = n;
    }
    const labelText = addLabel.trim();
    setAdding(true);
    try {
      const created = await browserApi.set(addMachine, remotePort, {
        mode: 'manual',
        ...(localPort !== undefined ? { local: localPort } : {}),
        ...(labelText ? { label: labelText } : {}),
      });
      // Grant this port only after the hub accepts the forward.
      grantForward(addMachine, remotePort);
      noteForward(created);
      setAddRemotePort('');
      setAddLocalPort('');
      setAddLabel('');
      if (scope === 'current' && addMachine !== machineId) setScope('all');
    } catch (e) {
      if (e instanceof BrowserError && e.code === 'port_in_use' && localPort !== undefined) {
        setAddError(t('browser.error.port_in_use', { port: localPort }));
      } else {
        setAddError(errorText(e, machines[addMachine]?.label ?? addMachine, localPort ?? remotePort));
      }
    } finally {
      setAdding(false);
    }
  };

  const currentLabel = machineId ? (machines[machineId]?.label ?? machineId) : '';
  const startEdit = (next: RowEdit) => {
    setRowError(undefined);
    setEdit(next);
  };
  const cancelEdit = () => {
    setEdit(undefined);
    setRowError(undefined);
  };

  return (
    <div className="forwards-panel" data-testid="forwards-panel">
      <div className="forwards-toolbar">
        <div className="segmented sm forwards-scope" role="tablist" aria-label={t('browser.forwardsPanel.title')}>
          <button
            type="button"
            role="tab"
            aria-selected={scope === 'current'}
            className={scope === 'current' ? 'on' : ''}
            data-testid="forwards-scope-current"
            onClick={() => setScope('current')}
          >
            {t('browser.forwardsPanel.currentMachine')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={scope === 'all'}
            className={scope === 'all' ? 'on' : ''}
            data-testid="forwards-scope-all"
            onClick={() => setScope('all')}
          >
            {t('browser.forwardsPanel.allMachines')}
          </button>
        </div>
        <span className="spacer" />
        <button
          type="button"
          className="icon"
          title={t('browser.reload')}
          aria-label={t('browser.reload')}
          onClick={() => void loadForwards()}
        >
          <RefreshCw />
        </button>
      </div>

      <div className="forwards-body">
        {available === false && (
          <div className="callout" data-testid="forwards-readonly">
            <Lock />
            <span>{t('browser.forwardsPanel.readOnly')}</span>
          </div>
        )}

        {groups.length === 0 ? (
          <div className="empty-note">
            <Network />
            <span>
              {scope === 'current' && currentLabel
                ? t('browser.forwardsPanel.emptyMachine', { machine: currentLabel })
                : t('browser.forwardsPanel.empty')}
            </span>
          </div>
        ) : (
          groups.map((group) => (
            <section key={group.hubId} className="forwards-group" data-hub={group.hubId} aria-label={group.hubLabel}>
              {(groups.length > 1 || group.hubLabel) && <h4 className="forwards-group-head">{group.hubLabel ?? group.hubId}</h4>}
              <ul className="forwards-list">
                {group.forwards.map((f) => {
                  const k = forwardKey(f.m, f.port);
                  const rowKey = `${group.hubId}|${k}`;
                  const machine = machines[f.m];
                  const mLabel = machine?.label ?? f.m;
                  const status = machine?.status ?? 'offline';
                  const statusText = machine ? machineStatusLabel(machine) : undefined;
                  const proto = protos[k];
                  const httpProto = isHttpProto(proto) ? proto : undefined;
                  const isManual = f.mode === 'manual';
                  const editingThis = edit?.key === k ? edit : undefined;
                  const busy = busyKey === k;
                  const error = rowError?.key === k ? rowError.text : undefined;
                  const editLabel = t(editingThis?.kind === 'local' ? 'browser.forwardsPanel.changeLocal' : 'browser.forwardsPanel.rename');

                  return (
                    <li key={rowKey} className="forward-row" data-testid={`forward-row-${f.m}-${f.port}`}>
                      <span
                        className={`mstatus ms-${status}`}
                        role={statusText ? 'img' : undefined}
                        title={statusText}
                        aria-label={statusText}
                        aria-hidden={statusText ? undefined : true}
                      />
                      <div className="forward-main">
                        <div className="forward-head">
                          <span className="forward-mapping" title={`${mLabel}:${f.port} → localhost:${f.local}`}>
                            <span className="forward-machine">{mLabel}</span>:{f.port} → localhost:{f.local}
                          </span>
                          <span className="tag forward-mode">
                            {isManual && <Pin aria-hidden />}
                            {t(isManual ? 'browser.forwardsPanel.modeManual' : 'browser.forwardsPanel.modeAuto')}
                          </span>
                        </div>
                        {(f.label || f.connections > 0) && (
                          <div className="forward-meta">
                            {f.label && <span className="forward-label ellipsis">{f.label}</span>}
                            {f.connections > 0 && (
                              <span className="forward-conns">{t('browser.forwardsPanel.connections', { n: f.connections })}</span>
                            )}
                          </div>
                        )}
                        {editingThis ? (
                          <form
                            className="forward-edit"
                            onSubmit={(e) => {
                              e.preventDefault();
                              void handleSaveEdit(f);
                            }}
                          >
                            <input
                              autoFocus
                              className="input"
                              type={editingThis.kind === 'local' ? 'number' : 'text'}
                              min={editingThis.kind === 'local' ? 1024 : undefined}
                              max={editingThis.kind === 'local' ? 65535 : undefined}
                              maxLength={editingThis.kind === 'label' ? 64 : undefined}
                              value={editingThis.value}
                              aria-label={editLabel}
                              placeholder={editLabel}
                              onChange={(e) => setEdit({ ...editingThis, value: e.target.value })}
                              onKeyDown={(e) => {
                                if (e.key === 'Escape') cancelEdit();
                              }}
                            />
                            <button type="button" className="sm ghost" onClick={cancelEdit}>
                              {t('browser.forwardsPanel.cancel')}
                            </button>
                            <button type="submit" className="sm primary" disabled={busy}>
                              {t('browser.forwardsPanel.save')}
                            </button>
                          </form>
                        ) : (
                          <div className="forward-actions">
                            <button
                              type="button"
                              className="icon sm"
                              title={t('browser.forwardsPanel.copyUrl')}
                              aria-label={t('browser.forwardsPanel.copyUrl')}
                              onClick={() => void handleCopy(f, proto)}
                            >
                              <Copy />
                            </button>
                            {httpProto && (
                              <>
                                <button
                                  type="button"
                                  className="icon sm"
                                  title={t('browser.forwardsPanel.openBrowser')}
                                  aria-label={t('browser.forwardsPanel.openBrowser')}
                                  onClick={() => handleOpenBrowser(f, httpProto)}
                                >
                                  <Globe />
                                </button>
                                <button
                                  type="button"
                                  className="icon sm"
                                  title={t('browser.forwardsPanel.openOsBrowser')}
                                  aria-label={t('browser.forwardsPanel.openOsBrowser')}
                                  onClick={() => handleOpenOs(f, httpProto)}
                                >
                                  <ExternalLink />
                                </button>
                              </>
                            )}
                            {!readOnly && (
                              <span className="forward-manage">
                                <button
                                  type="button"
                                  className="icon sm"
                                  title={t('browser.forwardsPanel.changeLocal')}
                                  aria-label={t('browser.forwardsPanel.changeLocal')}
                                  disabled={busy}
                                  onClick={() => startEdit({ kind: 'local', key: k, value: String(f.local) })}
                                >
                                  <Wrench />
                                </button>
                                <button
                                  type="button"
                                  className="icon sm"
                                  title={t('browser.forwardsPanel.rename')}
                                  aria-label={t('browser.forwardsPanel.rename')}
                                  disabled={busy}
                                  onClick={() => startEdit({ kind: 'label', key: k, value: f.label ?? '' })}
                                >
                                  <Pencil />
                                </button>
                                {!isManual && (
                                  <button
                                    type="button"
                                    className="icon sm"
                                    title={t('browser.forwardsPanel.toManual')}
                                    aria-label={t('browser.forwardsPanel.toManual')}
                                    disabled={busy}
                                    onClick={() => void handleToManual(f)}
                                  >
                                    <Pin />
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="icon sm danger"
                                  title={t('browser.forwardsPanel.stop')}
                                  aria-label={t('browser.forwardsPanel.stop')}
                                  disabled={busy}
                                  onClick={() => void handleStop(f)}
                                >
                                  <Square />
                                </button>
                              </span>
                            )}
                          </div>
                        )}
                        {error && (
                          <div className="callout error" role="alert" data-testid="forwards-error">
                            {error}
                          </div>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))
        )}
      </div>

      {!readOnly && (
        <form className="forwards-add" onSubmit={(e) => void handleAdd(e)} data-testid="forwards-add-form">
          <h4 className="forwards-add-title">{t('browser.forwardsPanel.addTitle')}</h4>
          {remoteMachines.length === 0 ? (
            <div className="muted small">{t('browser.forwardsPanel.noRemoteMachines')}</div>
          ) : (
            <>
              <Picker
                className="forwards-add-machine"
                items={machineItems}
                value={addMachine}
                keepOrder
                label={t('browser.forwardsPanel.machine')}
                aria-label={t('browser.forwardsPanel.machine')}
                onChange={setPickedMachine}
              />
              <div className="forwards-add-ports">
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={65535}
                  placeholder={t('browser.forwardsPanel.remotePort')}
                  aria-label={t('browser.forwardsPanel.remotePort')}
                  value={addRemotePort}
                  onChange={(e) => setAddRemotePort(e.target.value)}
                />
                <ArrowRight className="forwards-add-arrow" aria-hidden />
                <input
                  className="input"
                  type="number"
                  min={1024}
                  max={65535}
                  placeholder={t('browser.forwardsPanel.localPort')}
                  aria-label={t('browser.forwardsPanel.localPort')}
                  value={addLocalPort}
                  onChange={(e) => setAddLocalPort(e.target.value)}
                />
              </div>
              <div className="forwards-add-last">
                <input
                  className="input"
                  type="text"
                  maxLength={64}
                  placeholder={t('browser.forwardsPanel.label')}
                  aria-label={t('browser.forwardsPanel.label')}
                  value={addLabel}
                  onChange={(e) => setAddLabel(e.target.value)}
                />
                <button type="submit" className="primary" disabled={adding}>
                  <Plus /> {t('browser.forwardsPanel.add')}
                </button>
              </div>
              {addError && (
                <div className="callout error" role="alert" data-testid="forwards-add-error">
                  {addError}
                </div>
              )}
            </>
          )}
        </form>
      )}
    </div>
  );
}

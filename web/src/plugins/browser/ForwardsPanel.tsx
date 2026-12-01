// Right-hand "Port Forwards" panel (`browser.forwards`):
// - Defaults to current machine with a toggle to All machines.
// - Grouped cleanly by Hub (`ForwardGroup[]`) so P5c multi-hub grouping slots
//   in without changing row rendering.
// - Shows `machine:remotePort → localhost:localPort`, label, auto/manual badge,
//   machine online status, and row actions (copy URL, change local port with
//   409 port_in_use handling, rename, convert to manual, stop, plus Open in
//   Browser / Open in OS Browser for probed http(s) ports).
// - Adding a forward from the panel grants that port on this client.
// - Non-same-host clients (`available === false`) get a read-only view.

import { useEffect, useMemo, useState } from 'react';
import { Copy, ExternalLink, Globe, Pencil, Pin, Plus, RefreshCw, Square, Wrench } from 'lucide-react';
import { host, hostCaps } from '../../host';
import { t } from '../../i18n';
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
import { markForwardStopped, unloadForward } from './frames';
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
  const [rowError, setRowError] = useState<string>('');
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
              const pk = `${id}|${p.port}`;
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
    const k = `${f.m}|${f.port}`;
    setRowError('');
    setBusyKey(k);
    try {
      const updated = await browserApi.set(f.m, f.port, { mode: 'manual' });
      noteForward(updated);
    } catch (e) {
      setRowError(errorText(e, machines[f.m]?.label ?? f.m, f.local));
    } finally {
      setBusyKey(undefined);
    }
  };

  const handleStop = async (f: Forward) => {
    const k = `${f.m}|${f.port}`;
    setRowError('');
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
    const k = `${f.m}|${f.port}`;
    const label = machines[f.m]?.label ?? f.m;
    setRowError('');
    if (edit.kind === 'local') {
      const nextLocal = Number(edit.value.trim());
      if (!Number.isInteger(nextLocal) || nextLocal < 1024 || nextLocal > 65535) {
        setRowError(t('browser.forwardsPanel.invalidLocalPort'));
        return;
      }
      setBusyKey(k);
      try {
        const updated = await browserApi.set(f.m, f.port, { local: nextLocal });
        noteForward(updated);
        setEdit(undefined);
      } catch (e) {
        if (e instanceof BrowserError && e.code === 'port_in_use') {
          setRowError(t('browser.error.port_in_use', { port: nextLocal }));
        } else {
          setRowError(errorText(e, label, nextLocal));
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
      setRowError(errorText(e, label, f.port));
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

  return (
    <div className="forwards-panel" data-testid="forwards-panel">
      <div className="forwards-head">
        <div className="forwards-scope" role="tablist" aria-label={t('browser.forwardsPanel.title')}>
          <button
            type="button"
            role="tab"
            aria-selected={scope === 'current'}
            className={`sm ${scope === 'current' ? 'active' : ''}`}
            data-testid="forwards-scope-current"
            onClick={() => setScope('current')}
          >
            {t('browser.forwardsPanel.currentMachine')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={scope === 'all'}
            className={`sm ${scope === 'all' ? 'active' : ''}`}
            data-testid="forwards-scope-all"
            onClick={() => setScope('all')}
          >
            {t('browser.forwardsPanel.allMachines')}
          </button>
        </div>
        <button
          type="button"
          className="icon sm"
          title={t('browser.reload')}
          aria-label={t('browser.reload')}
          onClick={() => void loadForwards()}
        >
          <RefreshCw />
        </button>
      </div>

      {available === false && (
        <div className="forwards-banner muted" data-testid="forwards-readonly">
          {t('browser.forwardsPanel.readOnly')}
        </div>
      )}

      {rowError && (
        <div className="forwards-error" role="alert" data-testid="forwards-error">
          {rowError}
        </div>
      )}

      <div className="forwards-list">
        {groups.length === 0 ? (
          <div className="forwards-empty muted">
            {scope === 'current' && currentLabel
              ? t('browser.forwardsPanel.emptyMachine', { machine: currentLabel })
              : t('browser.forwardsPanel.empty')}
          </div>
        ) : (
          groups.map((group) => (
            <div key={group.hubId} className="forwards-group" data-hub={group.hubId}>
              {(groups.length > 1 || group.hubLabel) && <div className="forwards-group-head">{group.hubLabel ?? group.hubId}</div>}
              {group.forwards.map((f) => {
                const k = `${f.m}|${f.port}`;
                const rowKey = `${group.hubId}|${k}`;
                const machine = machines[f.m];
                const mLabel = machine?.label ?? f.m;
                const status = machine?.status ?? 'offline';
                const proto = protos[k];
                const httpProto = isHttpProto(proto) ? proto : undefined;
                const isManual = f.mode === 'manual';
                const editingThis = edit?.key === k ? edit : undefined;
                const busy = busyKey === k;

                return (
                  <div key={rowKey} className="forward-row" data-testid={`forward-row-${f.m}-${f.port}`}>
                    <div className="forward-row-top">
                      <span className={`mstatus ms-${status}`} title={status} aria-label={status} />
                      <span className="forward-mapping ellipsis" title={`${mLabel}:${f.port} → localhost:${f.local}`}>
                        <span className="forward-machine">{mLabel}</span>:{f.port} → localhost:{f.local}
                      </span>
                      <span className={`forward-badge ${isManual ? 'manual' : 'auto'}`}>
                        {t(isManual ? 'browser.forwardsPanel.modeManual' : 'browser.forwardsPanel.modeAuto')}
                      </span>
                    </div>
                    {(f.label || f.connections > 0) && (
                      <div className="forward-row-meta">
                        {f.label && <span className="forward-label ellipsis">{f.label}</span>}
                        {f.connections > 0 && (
                          <span className="forward-conns muted">{t('browser.forwardsPanel.connections', { n: f.connections })}</span>
                        )}
                      </div>
                    )}
                    {editingThis ? (
                      <form
                        className="forward-inline-edit"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void handleSaveEdit(f);
                        }}
                      >
                        <input
                          autoFocus
                          type={editingThis.kind === 'local' ? 'number' : 'text'}
                          min={editingThis.kind === 'local' ? 1024 : undefined}
                          max={editingThis.kind === 'local' ? 65535 : undefined}
                          maxLength={editingThis.kind === 'label' ? 64 : undefined}
                          value={editingThis.value}
                          aria-label={t(
                            editingThis.kind === 'local' ? 'browser.forwardsPanel.changeLocal' : 'browser.forwardsPanel.rename',
                          )}
                          onChange={(e) => setEdit({ ...editingThis, value: e.target.value })}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              setEdit(undefined);
                              setRowError('');
                            }
                          }}
                        />
                        <button type="submit" className="sm primary" disabled={busy}>
                          {t('browser.forwardsPanel.save')}
                        </button>
                        <button
                          type="button"
                          className="sm"
                          onClick={() => {
                            setEdit(undefined);
                            setRowError('');
                          }}
                        >
                          {t('browser.forwardsPanel.cancel')}
                        </button>
                      </form>
                    ) : (
                      <div className="forward-row-actions">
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
                          <>
                            <button
                              type="button"
                              className="icon sm"
                              title={t('browser.forwardsPanel.changeLocal')}
                              aria-label={t('browser.forwardsPanel.changeLocal')}
                              disabled={busy}
                              onClick={() => {
                                setRowError('');
                                setEdit({ kind: 'local', key: k, value: String(f.local) });
                              }}
                            >
                              <Wrench />
                            </button>
                            <button
                              type="button"
                              className="icon sm"
                              title={t('browser.forwardsPanel.rename')}
                              aria-label={t('browser.forwardsPanel.rename')}
                              disabled={busy}
                              onClick={() => {
                                setRowError('');
                                setEdit({ kind: 'label', key: k, value: f.label ?? '' });
                              }}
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
                          </>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ))
        )}
      </div>

      {!readOnly && (
        <form className="forwards-add" onSubmit={(e) => void handleAdd(e)} data-testid="forwards-add-form">
          <div className="forwards-add-title">{t('browser.forwardsPanel.addTitle')}</div>
          {remoteMachines.length === 0 ? (
            <div className="muted forwards-add-note">{t('browser.forwardsPanel.noRemoteMachines')}</div>
          ) : (
            <>
              <select value={addMachine} aria-label={t('browser.forwardsPanel.machine')} onChange={(e) => setPickedMachine(e.target.value)}>
                {remoteMachines.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </select>
              <div className="forwards-add-ports">
                <input
                  type="number"
                  min={1}
                  max={65535}
                  placeholder={t('browser.forwardsPanel.remotePort')}
                  aria-label={t('browser.forwardsPanel.remotePort')}
                  value={addRemotePort}
                  onChange={(e) => setAddRemotePort(e.target.value)}
                />
                <input
                  type="number"
                  min={1024}
                  max={65535}
                  placeholder={t('browser.forwardsPanel.localPort')}
                  aria-label={t('browser.forwardsPanel.localPort')}
                  value={addLocalPort}
                  onChange={(e) => setAddLocalPort(e.target.value)}
                />
              </div>
              <input
                type="text"
                maxLength={64}
                placeholder={t('browser.forwardsPanel.label')}
                aria-label={t('browser.forwardsPanel.label')}
                value={addLabel}
                onChange={(e) => setAddLabel(e.target.value)}
              />
              {addError && (
                <div className="forwards-error" role="alert" data-testid="forwards-add-error">
                  {addError}
                </div>
              )}
              <button type="submit" className="primary sm forwards-add-btn" disabled={adding}>
                <Plus /> {t('browser.forwardsPanel.add')}
              </button>
            </>
          )}
        </form>
      )}
    </div>
  );
}

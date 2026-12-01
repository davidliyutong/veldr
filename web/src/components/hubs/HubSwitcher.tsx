// Desktop Hub switcher & SSH pairing popover (PLAN.md §6.6, §8.1).
// Works strictly through host().hubs — no direct window.desktopShell access.
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Bell, BellOff, ChevronDown, Plus, RefreshCw, Server, Trash2, X } from 'lucide-react';
import { host, hostCaps } from '../../host';
import type { HubAddress, HubConnectionState, HubListSnapshot, HubStatusEvent, PairedHubSummary } from '../../host/contract';
import { hasMessage, t, type MessageKey } from '../../i18n';
import { codeText } from '../../lib/api';
import './hubs.css';

function addressSummary(addr: HubAddress): string {
  if (addr.kind === 'ssh' && typeof addr.target === 'string') {
    const inst = typeof addr.instance === 'string' && addr.instance ? ` (${addr.instance})` : '';
    return `ssh://${addr.target}${inst}`;
  }
  if (addr.kind === 'wss' && typeof addr.url === 'string') return addr.url;
  if (addr.kind === 'rtc' && typeof addr.hubId === 'string') return `rtc://${addr.hubId}`;
  return `${addr.kind}`;
}

function stateLabel(state: HubConnectionState): string {
  const key = `hubs.state.${state}`;
  return hasMessage(key) ? t(key as MessageKey) : state;
}

/** The text of a pairing's failure code (hubs.pairError.<code>, then the
 * common ones). */
const pairErrorText = (code: string): string => codeText(code, 'hubs.pairError');

export function applyHubStatusEvent(snap: HubListSnapshot, ev: HubStatusEvent): HubListSnapshot {
  const activeHubId = ev.activeHubId ?? snap.activeHubId;
  const hubs = snap.hubs.map((h) =>
    h.id === ev.hubId
      ? {
          ...h,
          state: ev.state,
          build: ev.build ?? h.build,
          apiVersion: ev.apiVersion ?? h.apiVersion,
          caps: ev.caps ?? h.caps,
          error: ev.error,
          errorCode: ev.errorCode,
          stderr: ev.stderr,
        }
      : h,
  );
  return { ...snap, activeHubId, hubs };
}

export function HubSwitcher() {
  const available = hostCaps().hubs;
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<HubListSnapshot | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [showPair, setShowPair] = useState(false);
  const [target, setTarget] = useState('');
  const [instance, setInstance] = useState('');
  const [name, setName] = useState('');
  const [serverPubkey, setServerPubkey] = useState('');
  const [pairing, setPairing] = useState(false);
  const [pairFeedback, setPairFeedback] = useState<{ kind: 'error' | 'pending'; message: string; stderr?: string } | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const refresh = useCallback(async () => {
    if (!available) return;
    try {
      const snap = await host().hubs.list();
      setSnapshot(snap);
    } catch {
      // Keep last known snapshot if IPC fails transiently.
    }
  }, [available]);

  useEffect(() => {
    if (!available) return;
    void refresh();
    const off = host().hubs.onStatus((ev) => {
      setSnapshot((prev) => (prev ? applyHubStatusEvent(prev, ev) : prev));
    });
    return off;
  }, [available, refresh]);

  useEffect(() => {
    if (!open) return;
    void refresh();
    const onDown = (ev: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(ev.target as Node)) setOpen(false);
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, refresh]);

  if (!available) return null;

  const activeHubId = snapshot?.activeHubId ?? 'local';
  const activeRemote: PairedHubSummary | undefined = activeHubId !== 'local' ? snapshot?.hubs.find((h) => h.id === activeHubId) : undefined;
  const activeState: HubConnectionState = activeRemote ? activeRemote.state : 'local';
  const activeLabel = activeRemote ? activeRemote.name : t('hubs.local');

  const onSwitch = async (hubId: string) => {
    if (hubId === activeHubId || busyId) return;
    setBusyId(hubId);
    try {
      const ok = await host().hubs.switchWindowHub(hubId);
      if (ok) {
        setOpen(false);
        await refresh();
      }
    } finally {
      setBusyId(null);
    }
  };

  const onReconnect = async (hubId: string) => {
    if (busyId) return;
    setBusyId(hubId);
    try {
      await host().hubs.reconnect(hubId);
      await refresh();
    } finally {
      setBusyId(null);
    }
  };

  const onToggleNotifications = async (hub: PairedHubSummary) => {
    if (busyId) return;
    setBusyId(hub.id);
    try {
      await host().hubs.setNotifications(hub.id, !hub.notifications);
      await refresh();
    } finally {
      setBusyId(null);
    }
  };

  const onRemove = async (hubId: string) => {
    if (busyId) return;
    setBusyId(hubId);
    try {
      await host().hubs.remove(hubId);
      await refresh();
    } finally {
      setBusyId(null);
    }
  };

  const onSubmitPair = async (ev: FormEvent) => {
    ev.preventDefault();
    const cleanTarget = target.trim();
    if (!cleanTarget || pairing) return;
    setPairing(true);
    setPairFeedback(null);
    try {
      const res = await host().hubs.pairSsh({
        target: cleanTarget,
        ...(instance.trim() ? { instance: instance.trim() } : {}),
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(serverPubkey.trim() ? { serverPubkey: serverPubkey.trim() } : {}),
      });
      if (res.ok && res.status === 'paired') {
        setTarget('');
        setInstance('');
        setName('');
        setServerPubkey('');
        setShowPair(false);
        await refresh();
      } else if (res.ok && res.status === 'pending_approval') {
        setPairFeedback({
          kind: 'pending',
          message: t('hubs.pairPending', { id: res.requestId }),
        });
      } else if (!res.ok) {
        setPairFeedback({
          kind: 'error',
          message: pairErrorText(res.error),
          stderr: res.stderr,
        });
      }
    } finally {
      setPairing(false);
    }
  };

  return (
    <div className="hub-switcher" ref={rootRef}>
      <button
        type="button"
        className="hub-switcher-btn"
        aria-expanded={open}
        aria-haspopup="dialog"
        data-testid="hub-switcher-trigger"
        onClick={() => setOpen((v) => !v)}
        title={t('hubs.switcherTitle')}
      >
        <span className={`hub-switcher-dot state-${activeState}`} aria-hidden />
        <Server size={12} aria-hidden />
        <span className="hub-switcher-name">{activeLabel}</span>
        {activeRemote?.build && <span className="hub-switcher-build">{activeRemote.build}</span>}
        <ChevronDown size={11} aria-hidden />
      </button>

      {open && (
        <div
          className="hub-switcher-popover"
          data-float=""
          role="dialog"
          aria-label={t('hubs.switcherTitle')}
          data-testid="hub-switcher-popover"
        >
          <div className="hub-switcher-head">
            <h3>{t('hubs.switcherTitle')}</h3>
            <div className="hub-switcher-actions">
              <button
                type="button"
                className="sm"
                data-testid="hub-pair-toggle"
                onClick={() => {
                  setShowPair((v) => !v);
                  setPairFeedback(null);
                }}
              >
                <Plus size={12} aria-hidden /> {t('hubs.pairButton')}
              </button>
              <button type="button" className="sm ghost" aria-label={t('hubs.close')} onClick={() => setOpen(false)}>
                <X size={13} aria-hidden />
              </button>
            </div>
          </div>

          <div className="hub-switcher-list">
            <div className={`hub-switcher-row ${activeHubId === 'local' ? 'active' : ''}`} data-hub-id="local">
              <div className="hub-switcher-row-top">
                <button
                  type="button"
                  className="hub-switcher-select"
                  disabled={activeHubId === 'local' || busyId !== null}
                  onClick={() => void onSwitch('local')}
                >
                  <span className="hub-switcher-dot state-local" aria-hidden />
                  <span className="hub-switcher-name">{t('hubs.local')}</span>
                </button>
                {activeHubId === 'local' && <span className="hub-badge ok">{t('hubs.active')}</span>}
              </div>
              <div className="hub-switcher-meta">{t('hubs.localDescription')}</div>
            </div>

            {(snapshot?.hubs ?? []).map((hub) => {
              const isActive = activeHubId === hub.id;
              const unsupported = !hub.supportedAddress;
              const isErr =
                hub.state === 'revoked' ||
                hub.state === 'upgrade_required' ||
                hub.state === 'key_mismatch' ||
                hub.state === 'unsupported_address' ||
                hub.state === 'error';
              return (
                <div key={hub.id} className={`hub-switcher-row ${isActive ? 'active' : ''}`} data-hub-id={hub.id}>
                  <div className="hub-switcher-row-top">
                    <button
                      type="button"
                      className="hub-switcher-select"
                      disabled={isActive || unsupported || busyId !== null}
                      onClick={() => void onSwitch(hub.id)}
                    >
                      <span className={`hub-switcher-dot state-${hub.state}`} aria-hidden />
                      <span className="hub-switcher-name">{hub.name}</span>
                    </button>
                    {isActive && <span className="hub-badge ok">{t('hubs.active')}</span>}
                    {unsupported && <span className="hub-badge warn">{t('hubs.updateDesktopApp')}</span>}
                    {!unsupported && (
                      <span className={`hub-badge ${isErr ? 'err' : hub.state === 'connected' ? 'ok' : ''}`}>{stateLabel(hub.state)}</span>
                    )}
                  </div>
                  <div className="hub-switcher-meta">
                    <span>{addressSummary(hub.address)}</span>
                    {hub.build && <span>· {hub.build}</span>}
                    {hub.apiVersion !== undefined && <span>· API v{hub.apiVersion}</span>}
                  </div>
                  <div className="hub-switcher-actions">
                    {!unsupported && (
                      <button
                        type="button"
                        className="sm"
                        disabled={busyId !== null}
                        onClick={() => void onToggleNotifications(hub)}
                        title={t('hubs.notificationsToggle')}
                      >
                        {hub.notifications ? <Bell size={12} aria-hidden /> : <BellOff size={12} aria-hidden />}{' '}
                        {hub.notifications ? t('hubs.notificationsOn') : t('hubs.notificationsOff')}
                      </button>
                    )}
                    {!unsupported && hub.state !== 'connected' && (
                      <button type="button" className="sm" disabled={busyId !== null} onClick={() => void onReconnect(hub.id)}>
                        <RefreshCw size={12} aria-hidden /> {t('hubs.retry')}
                      </button>
                    )}
                    <button
                      type="button"
                      className="sm danger"
                      disabled={busyId !== null}
                      onClick={() => void onRemove(hub.id)}
                      aria-label={t('hubs.remove')}
                    >
                      <Trash2 size={12} aria-hidden /> {t('hubs.remove')}
                    </button>
                  </div>
                </div>
              );
            })}

            {snapshot && snapshot.hubs.length === 0 && !showPair && <div className="hub-switcher-meta">{t('hubs.empty')}</div>}
          </div>

          {showPair && (
            <form className="hub-pair-form" onSubmit={onSubmitPair} data-testid="hub-pair-form">
              <div className="hub-pair-field">
                <label htmlFor="hub-pair-target">{t('hubs.pair.target')}</label>
                <input
                  id="hub-pair-target"
                  type="text"
                  required
                  value={target}
                  onChange={(e) => setTarget(e.target.value)}
                  placeholder={t('hubs.pair.targetPlaceholder')}
                />
              </div>
              <div className="hub-pair-field">
                <label htmlFor="hub-pair-name">{t('hubs.pair.name')}</label>
                <input
                  id="hub-pair-name"
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t('hubs.pair.namePlaceholder')}
                />
              </div>
              <div className="hub-pair-field">
                <label htmlFor="hub-pair-instance">{t('hubs.pair.instance')}</label>
                <input
                  id="hub-pair-instance"
                  type="text"
                  value={instance}
                  onChange={(e) => setInstance(e.target.value)}
                  placeholder={t('hubs.pair.instancePlaceholder')}
                />
              </div>
              <div className="hub-pair-field">
                <label htmlFor="hub-pair-pubkey">{t('hubs.pair.serverPubkey')}</label>
                <input
                  id="hub-pair-pubkey"
                  type="text"
                  value={serverPubkey}
                  onChange={(e) => setServerPubkey(e.target.value)}
                  placeholder={t('hubs.pair.serverPubkeyPlaceholder')}
                />
              </div>

              {pairFeedback && (
                <div role={pairFeedback.kind === 'error' ? 'alert' : 'status'} className="hub-switcher-meta">
                  <span className={pairFeedback.kind === 'error' ? 'hub-badge err' : 'hub-badge warn'}>{pairFeedback.message}</span>
                  {pairFeedback.stderr && <pre className="hub-pair-stderr">{pairFeedback.stderr}</pre>}
                </div>
              )}

              <div className="hub-switcher-actions">
                <button type="submit" className="sm primary" disabled={pairing || !target.trim()}>
                  {pairing ? t('hubs.pair.submitting') : t('hubs.pair.submit')}
                </button>
                <button type="button" className="sm" onClick={() => setShowPair(false)}>
                  {t('hubs.cancel')}
                </button>
              </div>
            </form>
          )}
        </div>
      )}
    </div>
  );
}

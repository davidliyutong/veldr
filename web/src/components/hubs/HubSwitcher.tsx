// Desktop Hub switcher & pairing popover (PLAN.md §6.6, §8.1): pairing over
// SSH, or by a one-time pairing code (docs/features/46-remote-mode.md,
// "Desktop client"), whose wait shows this device's key fingerprint for the
// administrator to compare. Works strictly through host().hubs — no direct
// window.desktopShell access.
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Bell, BellOff, ChevronDown, Plus, RefreshCw, Server, Trash2, X } from 'lucide-react';
import { host, hostCaps } from '../../host';
import {
  HubPairStage,
  isValidHubBinary,
  isValidHubKey,
  type HubAddress,
  type HubConnectionState,
  type HubListSnapshot,
  type HubPairProgress,
  type HubStatusEvent,
  type PairedHubSummary,
} from '../../host/contract';
import { hasMessage, t, type MessageKey } from '../../i18n';
import { codeText } from '../../lib/api';
import { confirmDialog } from '../../dialog';
import { Badge, StatusBadge, StatusDot, TabPanel, Tabs, type Status } from '../../ui';

/** What a hub's connection state means to the user (ui/status.ts): an
 * unreachable hub is offline, not an error; what the user must act on
 * (revoked, too old, a changed key) asks for them; only a failure is an
 * error. */
export function hubStatus(state: string): Status {
  switch (state) {
    case 'local':
    case 'connected':
      return 'running';
    case 'connecting':
    case 'pairing':
      return 'busy';
    case 'disconnected':
      return 'offline';
    case 'error':
      return 'error';
    default:
      return 'attention';
  }
}
import { useSecondTick } from '../../lib/scheduler';
import './hubs.css';

/** The two ways to add a hub. */
export const PairTab = {
  Ssh: 'ssh',
  Code: 'code',
} as const;
export type PairTab = (typeof PairTab)[keyof typeof PairTab];

// A pairing code as people type it: 10 characters of Crockford's base32 with
// any dashes or spaces (backend/shared/proto/hublink/pairing.ts
// normalizePairingCode, which the desktop shell applies).
const CROCKFORD_CODE_RE = /^[0-9A-HJKMNP-TV-Z]{10}$/;

/** Whether text is a bare pairing code rather than a pairing offer. */
export function looksLikePairingCode(text: string): boolean {
  const c = text.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return CROCKFORD_CODE_RE.test(c);
}

/** m:ss until deadline (never negative). */
export function countdownText(deadline: number, now: number): string {
  const s = Math.max(0, Math.ceil((deadline - now) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function addressSummary(addr: HubAddress): string {
  if (addr.kind === 'ssh' && typeof addr.target === 'string') {
    const inst = typeof addr.instance === 'string' && addr.instance ? ` (${addr.instance})` : '';
    return `ssh://${addr.target}${inst}`;
  }
  if (addr.kind === 'wss' && typeof addr.url === 'string') return addr.url;
  if (addr.kind === 'rtc' && typeof addr.hubId === 'string') return `rtc://${addr.hubId}`;
  return `${addr.kind}`;
}

export function stateLabel(state: HubConnectionState): string {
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
  const [pairTab, setPairTab] = useState<PairTab>(PairTab.Ssh);
  const [target, setTarget] = useState('');
  const [instance, setInstance] = useState('');
  const [name, setName] = useState('');
  const [serverPubkey, setServerPubkey] = useState('');
  const [binary, setBinary] = useState('');
  const [offerText, setOfferText] = useState('');
  const [deviceName, setDeviceName] = useState('');
  const [hubKey, setHubKey] = useState('');
  const [pairing, setPairing] = useState(false);
  const [progress, setProgress] = useState<HubPairProgress | null>(null);
  const [pairFeedback, setPairFeedback] = useState<{ kind: 'error' | 'pending' | 'success'; message: string; stderr?: string } | null>(
    null,
  );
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
    const offProgress = host().hubs.onPairProgress((p) => setProgress(p));
    return () => {
      off();
      offProgress();
    };
  }, [available, refresh]);

  // The countdown of the administrator's decision (shared visibility-aware 1s clock).
  const waitingUntil = pairing && progress?.stage === HubPairStage.Waiting ? progress.decideBy : undefined;
  const now = useSecondTick(waitingUntil !== undefined);

  useEffect(() => {
    if (!open) return;
    void refresh();
    const onDown = (ev: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(ev.target as Node)) setOpen(false);
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.defaultPrevented || ev.key !== 'Escape') return;
      ev.preventDefault();
      setOpen(false);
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

  const onRemove = async (hubId: string, name: string) => {
    if (busyId) return;
    // Pairing again needs a new code an administrator approves.
    if (
      !(await confirmDialog({
        title: t('hubs.removeTitle', { hub: name }),
        message: t('hubs.removeMessage'),
        confirm: t('hubs.remove'),
        danger: true,
      }))
    )
      return;
    setBusyId(hubId);
    try {
      await host().hubs.remove(hubId);
      await refresh();
    } finally {
      setBusyId(null);
    }
  };

  const cleanBinary = binary.trim();
  const binaryInvalid = cleanBinary !== '' && !isValidHubBinary(cleanBinary);
  const bareCode = looksLikePairingCode(offerText);
  const cleanHubKey = hubKey.trim();
  const hubKeyInvalid = cleanHubKey !== '' && !isValidHubKey(cleanHubKey);

  const resetFields = () => {
    setTarget('');
    setInstance('');
    setName('');
    setServerPubkey('');
    setBinary('');
    setOfferText('');
    setDeviceName('');
    setHubKey('');
  };

  const onSubmitPair = async (ev: FormEvent) => {
    ev.preventDefault();
    const cleanTarget = target.trim();
    if (!cleanTarget || pairing || binaryInvalid) return;
    setPairing(true);
    setPairFeedback(null);
    try {
      const res = await host().hubs.pairSsh({
        target: cleanTarget,
        ...(instance.trim() ? { instance: instance.trim() } : {}),
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(serverPubkey.trim() ? { serverPubkey: serverPubkey.trim() } : {}),
        ...(cleanBinary ? { binary: cleanBinary } : {}),
      });
      if (res.ok && res.status === 'paired') {
        resetFields();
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

  const onSubmitCode = async (ev: FormEvent) => {
    ev.preventDefault();
    const offer = offerText.trim();
    if (!offer || pairing || binaryInvalid || hubKeyInvalid) return;
    setPairing(true);
    setPairFeedback(null);
    setProgress({ stage: HubPairStage.Connecting });
    try {
      const res = await host().hubs.pairOffer({
        offer,
        ...(deviceName.trim() ? { deviceName: deviceName.trim() } : {}),
        ...(name.trim() ? { name: name.trim() } : {}),
        // A link carries the hub's key and where to reach it; a bare code needs them here.
        ...(bareCode && target.trim() ? { sshTarget: target.trim() } : {}),
        ...(bareCode && instance.trim() ? { instance: instance.trim() } : {}),
        ...(bareCode && cleanBinary ? { binary: cleanBinary } : {}),
        ...(bareCode && cleanHubKey ? { hubKey: cleanHubKey } : {}),
      });
      if (res.ok) {
        resetFields();
        setPairFeedback({ kind: 'success', message: t('hubs.pairCode.paired', { name: res.hub.name }) });
        await refresh();
      } else if (res.error !== 'cancelled') {
        setPairFeedback({ kind: 'error', message: pairErrorText(res.error), stderr: res.stderr });
      }
    } finally {
      setPairing(false);
      setProgress(null);
    }
  };

  const onCancelCode = () => {
    void host().hubs.cancelPair();
  };

  const waiting = pairing && progress?.stage === HubPairStage.Waiting ? progress : null;

  const binaryField = (
    <div className="hub-pair-field">
      <label htmlFor="hub-pair-binary">{t('hubs.pair.binary')}</label>
      <input
        id="hub-pair-binary"
        type="text"
        value={binary}
        aria-invalid={binaryInvalid}
        onChange={(e) => setBinary(e.target.value)}
        placeholder={t('hubs.pair.binaryPlaceholder')}
      />
      {binaryInvalid && <span className="hub-pair-invalid">{t('hubs.pair.binaryInvalid')}</span>}
    </div>
  );
  const instanceField = (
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
  );
  const nameField = (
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
  );
  const targetField = (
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
  );
  const feedback = pairFeedback && (
    <div role={pairFeedback.kind === 'error' ? 'alert' : 'status'} className="hub-switcher-meta" data-testid="hub-pair-feedback">
      <Badge tone={pairFeedback.kind === 'error' ? 'danger' : pairFeedback.kind === 'success' ? 'success' : 'warning'}>
        {pairFeedback.message}
      </Badge>
      {pairFeedback.stderr && <pre className="hub-pair-stderr">{pairFeedback.stderr}</pre>}
    </div>
  );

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
        <StatusDot status={hubStatus(activeState)} />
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
                  <StatusDot status="running" />
                  <span className="hub-switcher-name">{t('hubs.local')}</span>
                </button>
                {activeHubId === 'local' && <Badge tone="accent">{t('hubs.active')}</Badge>}
              </div>
              <div className="hub-switcher-meta">{t('hubs.localDescription')}</div>
            </div>

            {(snapshot?.hubs ?? []).map((hub) => {
              const isActive = activeHubId === hub.id;
              const unsupported = !hub.supportedAddress;
              return (
                <div key={hub.id} className={`hub-switcher-row ${isActive ? 'active' : ''}`} data-hub-id={hub.id}>
                  <div className="hub-switcher-row-top">
                    <button
                      type="button"
                      className="hub-switcher-select"
                      disabled={isActive || unsupported || busyId !== null}
                      onClick={() => void onSwitch(hub.id)}
                    >
                      <StatusDot status={hubStatus(hub.state)} />
                      <span className="hub-switcher-name">{hub.name}</span>
                    </button>
                    {isActive && <Badge tone="accent">{t('hubs.active')}</Badge>}
                    {unsupported && <Badge tone="warning">{t('hubs.updateDesktopApp')}</Badge>}
                    {!unsupported && <StatusBadge status={hubStatus(hub.state)}>{stateLabel(hub.state)}</StatusBadge>}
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
                      onClick={() => void onRemove(hub.id, hub.name || hub.id)}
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
            <div className="hub-pair">
              <div className="hub-pair-tabs">
                <Tabs<PairTab>
                  size="sm"
                  idBase="hub-pair"
                  aria-label={t('hubs.pair.tabs')}
                  tabs={[
                    { value: PairTab.Ssh, label: t('hubs.pair.tabSsh') },
                    { value: PairTab.Code, label: t('hubs.pair.tabCode') },
                  ]}
                  value={pairTab}
                  onChange={(id) => {
                    // The way stays while a pairing runs.
                    if (pairing) return;
                    setPairTab(id);
                    setPairFeedback(null);
                  }}
                />
              </div>
              <TabPanel idBase="hub-pair" value={pairTab}>
                {pairTab === PairTab.Ssh && (
                  <form className="hub-pair-form" onSubmit={onSubmitPair} data-testid="hub-pair-form">
                    {targetField}
                    {nameField}
                    {instanceField}
                    {binaryField}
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

                    {feedback}

                    <div className="hub-switcher-actions">
                      <button type="submit" className="sm primary" disabled={pairing || !target.trim() || binaryInvalid}>
                        {pairing ? t('hubs.pair.submitting') : t('hubs.pair.submit')}
                      </button>
                      <button type="button" className="sm" onClick={() => setShowPair(false)}>
                        {t('hubs.cancel')}
                      </button>
                    </div>
                  </form>
                )}

                {pairTab === PairTab.Code && waiting && (
                  <div className="hub-pair-form" role="status" data-testid="hub-pair-waiting">
                    <strong>{t('hubs.pairCode.waitingTitle')}</strong>
                    <span className="hub-switcher-meta">{t('hubs.pairCode.compare')}</span>
                    <div className="hub-pair-field">
                      <span className="hub-pair-label">{t('hubs.pairCode.fingerprint')}</span>
                      <code className="hub-pair-fingerprint" data-testid="hub-pair-fingerprint">
                        {waiting.fingerprint}
                      </code>
                    </div>
                    {waiting.decideBy !== undefined && (
                      <span className="hub-switcher-meta" data-testid="hub-pair-countdown">
                        {t('hubs.pairCode.countdown', { time: countdownText(waiting.decideBy, now) })}
                      </span>
                    )}
                    <div className="hub-switcher-actions">
                      <button type="button" className="sm" data-testid="hub-pair-cancel" onClick={onCancelCode}>
                        {t('hubs.cancel')}
                      </button>
                    </div>
                  </div>
                )}

                {pairTab === PairTab.Code && !waiting && (
                  <form className="hub-pair-form" onSubmit={onSubmitCode} data-testid="hub-pair-code-form">
                    <div className="hub-pair-field">
                      <label htmlFor="hub-pair-offer">{t('hubs.pairCode.offer')}</label>
                      <textarea
                        id="hub-pair-offer"
                        required
                        rows={3}
                        spellCheck={false}
                        value={offerText}
                        onChange={(e) => setOfferText(e.target.value)}
                        placeholder={t('hubs.pairCode.offerPlaceholder')}
                      />
                    </div>
                    {bareCode && (
                      <>
                        <span className="hub-switcher-meta">{t('hubs.pairCode.bareCodeHint')}</span>
                        {targetField}
                        <div className="hub-pair-field">
                          <label htmlFor="hub-pair-hubkey">{t('hubs.pairCode.hubKey')}</label>
                          <input
                            id="hub-pair-hubkey"
                            type="text"
                            required
                            value={hubKey}
                            aria-invalid={hubKeyInvalid}
                            onChange={(e) => setHubKey(e.target.value)}
                            placeholder={t('hubs.pairCode.hubKeyPlaceholder')}
                          />
                          {hubKeyInvalid && <span className="hub-pair-invalid">{t('hubs.pairCode.hubKeyInvalid')}</span>}
                        </div>
                        {instanceField}
                        {binaryField}
                      </>
                    )}
                    <div className="hub-pair-field">
                      <label htmlFor="hub-pair-device">{t('hubs.pairCode.deviceName')}</label>
                      <input
                        id="hub-pair-device"
                        type="text"
                        value={deviceName}
                        onChange={(e) => setDeviceName(e.target.value)}
                        placeholder={t('hubs.pairCode.deviceNamePlaceholder')}
                      />
                    </div>
                    {nameField}

                    {feedback}

                    <div className="hub-switcher-actions">
                      <button
                        type="submit"
                        className="sm primary"
                        disabled={
                          pairing || !offerText.trim() || hubKeyInvalid || (bareCode && (!target.trim() || !cleanHubKey || binaryInvalid))
                        }
                      >
                        {pairing ? t('hubs.pairCode.connecting') : t('hubs.pairCode.submit')}
                      </button>
                      <button type="button" className="sm" onClick={() => (pairing ? onCancelCode() : setShowPair(false))}>
                        {t('hubs.cancel')}
                      </button>
                    </div>
                  </form>
                )}
              </TabPanel>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

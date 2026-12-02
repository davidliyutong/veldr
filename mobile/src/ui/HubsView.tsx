import { useEffect, useState, type FormEvent } from 'react';
import { Bell, BellOff, Camera, KeyRound, LogOut, QrCode, Server, ShieldCheck, Trash2, X } from 'lucide-react';
import { keyFingerprint } from '../../../backend/shared/proto/hublink/pairing.ts';
import { PAIRING_OFFER_SCHEME } from '../../../backend/shared/proto/pairing/offer.ts';
import { base64UrlDecode } from '../../../backend/shared/push/hpke.ts';
import { CloudPairingStage, DirectPairingStage, type DirectPairingProgress } from '../auth/index.ts';
import type { CloudAccount } from '../auth/cloudClient.ts';
import { t } from '../i18n/index.ts';
import { evaluatePushSupport } from '../push/subscription.ts';
import { LOCAL_ACCOUNT_ID, formatKeyFingerprint, type HubPairingRecord } from '../storage/index.ts';
import { pairingErrorText, isPairingAborted } from './pairingText.ts';
import { QrScanner, qrScanSupported } from './QrScanner.tsx';

/** How a pairing goes: the cloud flow's stages (a version 1 QR payload) or
 * the direct flow's (a pairing offer, by code over WSS). */
export type PairingProgress = { readonly stage: CloudPairingStage } | DirectPairingProgress;

export interface HubsViewProps {
  readonly account: CloudAccount | null;
  readonly pairings: readonly HubPairingRecord[];
  readonly activeHubId: string | null;
  /** The account part of the active Hub's isolated namespace. */
  readonly namespaceAccountId: string | null;
  readonly leaseExpiresAt: number | null;
  readonly connected: boolean;
  readonly onSendOtp: (email: string) => Promise<void>;
  readonly onVerifyOtp: (email: string, code: string) => Promise<void>;
  readonly onLogout: () => Promise<void>;
  /** Pairs with what a QR code or a pasted text holds. */
  readonly onPair: (raw: string, deviceName: string, onProgress: (progress: PairingProgress) => void) => Promise<void>;
  readonly onCancelPair: () => void;
  readonly onSelectHub: (hubId: string) => void;
  readonly onConnectHub: (pairing: HubPairingRecord) => Promise<void>;
  readonly onDisconnectHub: () => void;
  readonly onRemovePairing: (pairing: HubPairingRecord) => Promise<void>;
  readonly onEnablePush: (pairing: HubPairingRecord) => Promise<void>;
  readonly onDisablePush: (pairing: HubPairingRecord) => Promise<void>;
}

/** A pinned Hub key as the Hub's own screen shows it. */
function hubKeyFingerprint(pubkey: string): string {
  try {
    return keyFingerprint(base64UrlDecode(pubkey));
  } catch {
    return formatKeyFingerprint(pubkey);
  }
}

/** `m:ss` until a moment, updated every second. */
function Countdown({ until }: { readonly until: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const left = Math.max(0, Math.ceil((until - now) / 1000));
  const time = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  return <span className="pill warn pair-countdown">{t('pair.timeLeft', { time })}</span>;
}

/** The status line of a pairing in progress or just done; null when there is none. */
function progressText(progress: PairingProgress): string | null {
  switch (progress.stage) {
    case CloudPairingStage.Claiming:
      return t('pair.claiming');
    case CloudPairingStage.WaitingConfirm:
      return t('pair.waitingConfirm');
    case CloudPairingStage.Confirmed:
      return t('pair.confirmed');
    case DirectPairingStage.Connecting:
      return t('pair.connecting');
    case DirectPairingStage.Approved:
      return t('pair.paired', { hub: progress.pairing.hubName });
    default:
      return null;
  }
}

export function HubsView({
  account,
  pairings,
  activeHubId,
  namespaceAccountId,
  leaseExpiresAt,
  connected,
  onSendOtp,
  onVerifyOtp,
  onLogout,
  onPair,
  onCancelPair,
  onSelectHub,
  onConnectHub,
  onDisconnectHub,
  onRemovePairing,
  onEnablePush,
  onDisablePush,
}: HubsViewProps) {
  const [email, setEmail] = useState('');
  const [otpSent, setOtpSent] = useState(false);
  const [code, setCode] = useState('');
  const [qrInput, setQrInput] = useState('');
  const [deviceName, setDeviceName] = useState(t('pair.deviceNameDefault'));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pairing, setPairing] = useState(false);
  const [progress, setProgress] = useState<PairingProgress | null>(null);
  const [pairNotice, setPairNotice] = useState<string | null>(null);
  const [pairError, setPairError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);

  const pushSupport = evaluatePushSupport();
  const canScan = qrScanSupported();

  const handleOtpSend = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await onSendOtp(email.trim());
      setOtpSent(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleOtpVerify = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await onVerifyOtp(email.trim(), code.trim());
      setCode('');
      setOtpSent(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const startPairing = async (raw: string) => {
    setPairError(null);
    setPairNotice(null);
    setProgress(null);
    setPairing(true);
    try {
      await onPair(raw, deviceName, setProgress);
      setQrInput('');
    } catch (err) {
      setProgress(null);
      if (isPairingAborted(err)) setPairNotice(t('pair.cancelled'));
      else setPairError(pairingErrorText(err));
    } finally {
      setPairing(false);
    }
  };

  const handlePairSubmit = (e: FormEvent) => {
    e.preventDefault();
    void startPairing(qrInput);
  };

  const leaseMinutes =
    leaseExpiresAt && leaseExpiresAt > Date.now() ? Math.max(1, Math.ceil((leaseExpiresAt - Date.now()) / 60_000)) : null;
  const status = progress ? progressText(progress) : null;

  return (
    <div className="main-scroll">
      {/* Account Cookie Session Card */}
      <section className="card">
        <div className="card-head">
          <div className="card-title">
            <ShieldCheck size={16} />
            <span>{account ? t('auth.signedInAs', { email: account.email }) : t('auth.signInTitle')}</span>
          </div>
          {account && (
            <button type="button" className="btn sm" onClick={() => void onLogout()}>
              <LogOut size={13} />
              {t('auth.signOut')}
            </button>
          )}
        </div>

        {!account && (
          <>
            <div className="card-subtitle">{t('auth.signInHint')}</div>
            <form className="field" onSubmit={otpSent ? handleOtpVerify : handleOtpSend}>
              <label className="field-label" htmlFor="mobile-auth-email">
                {t('auth.emailLabel')}
              </label>
              <input
                id="mobile-auth-email"
                type="email"
                className="input"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder={t('auth.emailPlaceholder')}
                required
              />
              {otpSent && (
                <>
                  <label className="field-label" htmlFor="mobile-auth-code">
                    {t('auth.codeLabel')}
                  </label>
                  <input
                    id="mobile-auth-code"
                    type="text"
                    inputMode="numeric"
                    className="input mono"
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    placeholder={t('auth.codePlaceholder')}
                    required
                  />
                </>
              )}
              <button type="submit" className="btn primary" disabled={busy}>
                {otpSent ? t('auth.verify') : t('auth.sendCode')}
              </button>
            </form>
            {error && <div className="error-text">{error}</div>}
          </>
        )}
      </section>

      {/* Paired Hubs List */}
      <section className="card">
        <div className="section-header">
          <div className="card-title">
            <Server size={16} />
            <span>{t('hubs.title')}</span>
          </div>
          {leaseMinutes !== null && <span className="pill ok">{t('hubs.leaseActive', { min: leaseMinutes })}</span>}
        </div>

        {namespaceAccountId && activeHubId && (
          <div className="card-subtitle mono">{t('hubs.namespace', { account: namespaceAccountId, hub: activeHubId })}</div>
        )}

        {pairings.length === 0 ? (
          <div className="card-subtitle">{t('hubs.empty')}</div>
        ) : (
          pairings.map((p) => {
            const isActive = p.hubId === activeHubId;
            const direct = p.accountId === LOCAL_ACCOUNT_ID;
            return (
              <div key={p.nsKey} className="uncertain-item">
                <div className="card-head">
                  <button type="button" className="hub-chip" onClick={() => onSelectHub(p.hubId)}>
                    <span className={`status-dot ${isActive && connected ? 'connected' : ''}`} />
                    <span>{p.hubName}</span>
                  </button>
                  <div className="badge-row">
                    {direct && <span className="pill">{t('hubs.direct')}</span>}
                    {isActive && <span className="pill ok">{t('hubs.active')}</span>}
                  </div>
                </div>
                <div className="card-subtitle mono">{t('hubs.pinnedKey', { fp: hubKeyFingerprint(p.hubPubkey) })}</div>
                <div className="btn-row">
                  {isActive && connected ? (
                    <button type="button" className="btn sm" onClick={onDisconnectHub}>
                      {t('hubs.disconnect')}
                    </button>
                  ) : (
                    <button type="button" className="btn sm primary" onClick={() => void onConnectHub(p)}>
                      {t('hubs.connect')}
                    </button>
                  )}
                  {/* Web Push is relayed by the cloud: only for cloud pairings. */}
                  {!direct &&
                    (p.pushRoutingId ? (
                      <button type="button" className="btn sm" onClick={() => void onDisablePush(p)}>
                        <BellOff size={12} />
                        {t('push.disable')}
                      </button>
                    ) : (
                      <button type="button" className="btn sm" disabled={pushSupport !== 'ready'} onClick={() => void onEnablePush(p)}>
                        <Bell size={12} />
                        {t('push.enable')}
                      </button>
                    ))}
                  <button type="button" className="btn sm danger" onClick={() => void onRemovePairing(p)}>
                    <Trash2 size={12} />
                    {t('hubs.remove')}
                  </button>
                </div>
              </div>
            );
          })
        )}

        {pushSupport === 'needs_ios_homescreen' && <div className="card-subtitle">{t('push.iosHomeScreenHint')}</div>}
        {pushSupport === 'permission_denied' && <div className="error-text">{t('push.denied')}</div>}
      </section>

      {/* Pairing Card: a pairing offer's text or QR code, no account needed for the direct flow */}
      <section className="card">
        <div className="card-title">
          <QrCode size={16} />
          <span>{t('pair.title')}</span>
        </div>
        <div className="card-subtitle">{t('pair.hint')}</div>
        <div className="badge-row">
          <span className="pill ok">
            <KeyRound size={11} />
            {t('pair.keyStatus')}
          </span>
        </div>
        <form className="field" onSubmit={handlePairSubmit}>
          <label className="field-label" htmlFor="mobile-qr-device">
            {t('pair.deviceNameLabel')}
          </label>
          <input
            id="mobile-qr-device"
            type="text"
            className="input"
            value={deviceName}
            onChange={(e) => setDeviceName(e.target.value)}
            maxLength={64}
            disabled={pairing}
          />
          <label className="field-label" htmlFor="mobile-qr-payload">
            {t('pair.payloadLabel')}
          </label>
          <textarea
            id="mobile-qr-payload"
            className="textarea mono"
            value={qrInput}
            onChange={(e) => setQrInput(e.target.value)}
            placeholder={t('pair.payloadPlaceholder', { scheme: PAIRING_OFFER_SCHEME })}
            disabled={pairing}
          />
          <div className="btn-row">
            <button type="submit" className="btn primary" disabled={!qrInput.trim() || pairing}>
              {t('pair.claimButton')}
            </button>
            {canScan && (
              <button type="button" className="btn" disabled={pairing} onClick={() => setScanning((s) => !s)}>
                {scanning ? <X size={13} /> : <Camera size={13} />}
                {scanning ? t('pair.scanStop') : t('pair.scan')}
              </button>
            )}
          </div>
        </form>

        {scanning && (
          <QrScanner
            onResult={(text) => {
              setScanning(false);
              setQrInput(text);
              void startPairing(text);
            }}
          />
        )}

        {progress?.stage === DirectPairingStage.Waiting && (
          <div className="pair-waiting" role="status">
            <div className="card-subtitle">{t('pair.waitingApproval', { hub: progress.hubName })}</div>
            <div className="field-label">{t('pair.fingerprintLabel')}</div>
            <div className="pair-fingerprint mono">{progress.fingerprint}</div>
            <div className="card-subtitle">{t('pair.fingerprintHint')}</div>
            <Countdown until={progress.decideBy} />
          </div>
        )}
        {status && <div className="pill ok">{status}</div>}
        {pairing && (
          <div className="btn-row">
            <button type="button" className="btn sm" onClick={onCancelPair}>
              {t('pair.cancel')}
            </button>
          </div>
        )}
        {pairNotice && <div className="card-subtitle">{pairNotice}</div>}
        {pairError && <div className="error-text">{pairError}</div>}
      </section>
    </div>
  );
}

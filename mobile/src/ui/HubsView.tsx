import { useState, type FormEvent } from 'react';
import { Bell, BellOff, KeyRound, LogOut, QrCode, Server, ShieldCheck, Trash2 } from 'lucide-react';
import type { CloudAccount } from '../auth/cloudClient.ts';
import { t } from '../i18n/index.ts';
import { evaluatePushSupport } from '../push/subscription.ts';
import { formatKeyFingerprint, type HubPairingRecord } from '../storage/index.ts';

export interface HubsViewProps {
  readonly account: CloudAccount | null;
  readonly pairings: readonly HubPairingRecord[];
  readonly activeHubId: string | null;
  readonly leaseExpiresAt: number | null;
  readonly connected: boolean;
  readonly onSendOtp: (email: string) => Promise<void>;
  readonly onVerifyOtp: (email: string, code: string) => Promise<void>;
  readonly onLogout: () => Promise<void>;
  readonly onClaimQr: (
    rawQr: string,
    deviceName: string,
    onProgress?: (stage: 'claiming' | 'waiting_confirm' | 'confirmed') => void,
  ) => Promise<void>;
  readonly onSelectHub: (hubId: string) => void;
  readonly onConnectHub: (pairing: HubPairingRecord) => Promise<void>;
  readonly onDisconnectHub: () => void;
  readonly onRemovePairing: (hubId: string) => Promise<void>;
  readonly onEnablePush: (pairing: HubPairingRecord) => Promise<void>;
  readonly onDisablePush: (pairing: HubPairingRecord) => Promise<void>;
}

export function HubsView({
  account,
  pairings,
  activeHubId,
  leaseExpiresAt,
  connected,
  onSendOtp,
  onVerifyOtp,
  onLogout,
  onClaimQr,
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
  const [pairStatus, setPairStatus] = useState<string | null>(null);

  const pushSupport = evaluatePushSupport();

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

  const handleQrSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setPairStatus(t('pair.claiming'));
    setBusy(true);
    try {
      await onClaimQr(qrInput, deviceName, (stage) => {
        if (stage === 'claiming') setPairStatus(t('pair.claiming'));
        else if (stage === 'waiting_confirm') setPairStatus(t('pair.waitingConfirm'));
        else if (stage === 'confirmed') setPairStatus(t('pair.confirmed'));
      });
      setQrInput('');
    } catch (err) {
      setPairStatus(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const leaseMinutes =
    leaseExpiresAt && leaseExpiresAt > Date.now() ? Math.max(1, Math.ceil((leaseExpiresAt - Date.now()) / 60_000)) : null;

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
          </>
        )}

        {account && activeHubId && (
          <div className="card-subtitle mono">{t('hubs.namespace', { account: account.id, hub: activeHubId })}</div>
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

        {pairings.length === 0 ? (
          <div className="card-subtitle">{t('hubs.empty')}</div>
        ) : (
          pairings.map((p) => {
            const isActive = p.hubId === activeHubId;
            return (
              <div key={p.nsKey} className="uncertain-item">
                <div className="card-head">
                  <button type="button" className="hub-chip" onClick={() => onSelectHub(p.hubId)}>
                    <span className={`status-dot ${isActive && connected ? 'connected' : ''}`} />
                    <span>{p.hubName}</span>
                  </button>
                  {isActive && <span className="pill ok">{t('hubs.active')}</span>}
                </div>
                <div className="card-subtitle mono">{t('hubs.pinnedKey', { fp: formatKeyFingerprint(p.hubPubkey) })}</div>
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
                  {p.pushRoutingId ? (
                    <button type="button" className="btn sm" onClick={() => void onDisablePush(p)}>
                      <BellOff size={12} />
                      {t('push.disable')}
                    </button>
                  ) : (
                    <button type="button" className="btn sm" disabled={pushSupport !== 'ready'} onClick={() => void onEnablePush(p)}>
                      <Bell size={12} />
                      {t('push.enable')}
                    </button>
                  )}
                  <button type="button" className="btn sm danger" onClick={() => void onRemovePairing(p.hubId)}>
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

      {/* QR Pairing Card */}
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
        <form className="field" onSubmit={handleQrSubmit}>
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
          />
          <label className="field-label" htmlFor="mobile-qr-payload">
            {t('pair.payloadLabel')}
          </label>
          <textarea
            id="mobile-qr-payload"
            className="textarea"
            value={qrInput}
            onChange={(e) => setQrInput(e.target.value)}
            placeholder={t('pair.payloadPlaceholder')}
          />
          <button type="submit" className="btn primary" disabled={!account || !qrInput.trim() || busy}>
            {t('pair.claimButton')}
          </button>
        </form>
        {pairStatus && <div className="pill ok">{pairStatus}</div>}
        {error && <div className="error-text">{error}</div>}
      </section>
    </div>
  );
}

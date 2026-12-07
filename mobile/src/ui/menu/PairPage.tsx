// Pairing this phone with a Hub: the Hub's pairing text (what its QR code
// holds), scanned or pasted; a pairing code goes directly to the Hub over
// its WSS endpoint and waits for its administrator to approve this phone's
// key, a Cloud QR payload goes through the signed-in Cloud account.
import { lazy, Suspense, useEffect, useState, type FormEvent } from 'react';
import { Camera, X } from 'lucide-react';
import { PAIRING_OFFER_SCHEME } from '../../../../backend/shared/proto/pairing/offer.ts';
import { Spinner } from '../../../../web/src/ui/Spinner.tsx';
import { useApp } from '../../app/context.ts';
import { navigateBack } from '../../app/navigation.ts';
import { CloudPairingStage, DirectPairingStage, type DirectPairingProgress } from '../../auth/index.ts';
import { t } from '../../i18n/index.ts';
import { hubLabel } from '../../model/hubName.ts';
import { pairingErrorText, isPairingAborted } from '../pairingText.ts';
import { qrScanSupported } from '../qrSupport.ts';
import { Group, Note } from '../Page.tsx';
import { MenuFrame } from './MenuLayer.tsx';

/** The camera's scanner: a chunk of its own, loaded when it is first opened. */
const QrScanner = lazy(() => import('../QrScanner.tsx').then((m) => ({ default: m.QrScanner })));

/** How a pairing goes: the cloud flow's stages (a version 1 QR payload) or
 * the direct flow's (a pairing offer, by code over WSS). */
export type PairingProgress = { readonly stage: CloudPairingStage } | DirectPairingProgress;

/** `m:ss` until a moment, updated every second. */
function Countdown({ until }: { readonly until: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const left = Math.max(0, Math.ceil((until - now) / 1000));
  const time = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  return <span className="pair-countdown">{t('pair.timeLeft', { time })}</span>;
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
      return t('pair.paired', { hub: hubLabel(progress.pairing) });
    default:
      return null;
  }
}

export function PairPage() {
  const { auth } = useApp();
  const [text, setText] = useState('');
  const [deviceName, setDeviceName] = useState(t('pair.deviceNameDefault'));
  const [pairing, setPairing] = useState(false);
  const [progress, setProgress] = useState<PairingProgress | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const canScan = qrScanSupported();

  const start = async (raw: string) => {
    setError(null);
    setNotice(null);
    setProgress(null);
    setPairing(true);
    try {
      await auth.handlePair(raw, deviceName, setProgress);
      setText('');
    } catch (err) {
      setProgress(null);
      if (isPairingAborted(err)) setNotice(t('pair.cancelled'));
      else setError(pairingErrorText(err));
    } finally {
      setPairing(false);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void start(text);
  };
  const status = progress ? progressText(progress) : null;
  const done = progress?.stage === DirectPairingStage.Approved || progress?.stage === CloudPairingStage.Confirmed;

  return (
    <MenuFrame title={t('pair.title')}>
      <p className="m-note">{t('pair.hint')}</p>
      <Group title={t('pair.title')}>
        <form className="m-form" onSubmit={submit}>
          <label className="m-field">
            <span>{t('pair.payloadLabel')}</span>
            <textarea
              id="mobile-qr-payload"
              className="input mono"
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={t('pair.payloadPlaceholder', { scheme: PAIRING_OFFER_SCHEME })}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              disabled={pairing}
            />
          </label>
          <label className="m-field">
            <span>{t('pair.deviceNameLabel')}</span>
            <input
              id="mobile-qr-device"
              className="input"
              value={deviceName}
              onChange={(e) => setDeviceName(e.target.value)}
              maxLength={64}
              disabled={pairing}
            />
          </label>
          <div className="m-buttons">
            <button type="submit" className="primary" disabled={!text.trim() || pairing}>
              {t('pair.claimButton')}
            </button>
            {canScan && (
              <button type="button" disabled={pairing} onClick={() => setScanning((s) => !s)}>
                {scanning ? <X /> : <Camera />}
                {scanning ? t('pair.scanStop') : t('pair.scan')}
              </button>
            )}
            {pairing && (
              <button type="button" onClick={auth.handleCancelPair}>
                {t('pair.cancel')}
              </button>
            )}
          </div>
        </form>
        {scanning && (
          <Suspense fallback={<Spinner />}>
            <QrScanner
              onResult={(value) => {
                setScanning(false);
                setText(value);
                void start(value);
              }}
            />
          </Suspense>
        )}
      </Group>

      {progress?.stage === DirectPairingStage.Waiting && (
        <Group title={t('pair.fingerprintLabel')}>
          <div className="pair-waiting" role="status">
            <p className="m-form-hint">
              {t('pair.waitingApproval', {
                hub: hubLabel({ hubId: progress.hubId, hubName: progress.hubName, hubPubkey: progress.hubPubkey }),
              })}
            </p>
            <div className="pair-fingerprint mono">{progress.fingerprint}</div>
            <p className="m-form-hint">{t('pair.fingerprintHint')}</p>
            <Countdown until={progress.decideBy} />
          </div>
        </Group>
      )}
      {status && (
        <p className="m-note m-pair-status" role="status">
          {!done && <Spinner />}
          {status}
        </p>
      )}
      {done && (
        <div className="m-form">
          <div className="m-buttons">
            <button type="button" onClick={navigateBack}>
              {t('pair.done')}
            </button>
          </div>
        </div>
      )}
      {notice && <Note>{notice}</Note>}
      {error && (
        <Note tone="error">
          <span className="error-text">{error}</span>
        </Note>
      )}
    </MenuFrame>
  );
}

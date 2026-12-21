// Direct offers go to the hub over WSS. Cloud invitations use the signed-in account.
import { localPreferences } from '@workspace/client-core/preferences';
import { deferredView } from '@workspace/ui/States';
import { useLayoutEffect, useRef, useState } from 'react';
import { Camera, X } from 'lucide-react';
import { PAIRING_OFFER_SCHEME } from '../../../../backend/shared/proto/pairing/offer.ts';
import { useSecondTick } from '@workspace/ui/scheduler';
import { Spinner } from '@workspace/ui/Spinner';
import { APP_SLUG } from '../../brand.ts';
import { useApp } from '../../app/context.ts';
import type { PairingProgress } from '../../app/usePairingAndAuth.ts';
import { navigateBack } from '../../app/navigation.ts';
import { type CloudDirectoryHub, CloudPairingStage, DirectPairingStage, MAX_DEVICE_NAME } from '../../auth/index.ts';
import { t } from '../../i18n/index.ts';
import { hubLabel } from '../../model/hubName.ts';
import { pairingErrorText, isPairingAborted } from '../pairingText.ts';
import { qrScanSupported } from '../qrSupport.ts';
import { Group, Note } from '../Page.tsx';
import { MenuFrame } from './MenuFrame.tsx';

/** The camera's scanner: a chunk of its own, loaded when it is first opened. */
const QrScanner = deferredView(() => import('../QrScanner.tsx').then((m) => m.QrScanner));

type Step =
  | { kind: 'idle' }
  | { kind: 'scanning'; request: symbol }
  | { kind: 'pairing'; request: symbol; progress?: PairingProgress }
  | { kind: 'paired'; hub: string }
  | { kind: 'cancelled' }
  | { kind: 'failed'; message: string };

/** `m:ss` until a moment, updated every second while visible. */
function Countdown({ until }: { readonly until: number }) {
  const now = useSecondTick(true);
  const left = Math.max(0, Math.ceil((until - now) / 1000));
  const time = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  return <span className="pair-countdown">{t('pair.timeLeft', { time })}</span>;
}

function statusText(step: Step): string | null {
  if (step.kind === 'paired') return t('pair.paired', { hub: step.hub });
  if (step.kind !== 'pairing') return null;
  switch (step.progress?.stage) {
    case CloudPairingStage.Claiming:
      return t('pair.claiming');
    case CloudPairingStage.WaitingConfirm:
      return t('pair.waitingConfirm');
    case DirectPairingStage.Connecting:
      return t('pair.connecting');
    default:
      return null;
  }
}

/** Where the pairing device name is kept on this phone (localStorage). */
export const DEVICE_NAME_KEY = `${APP_SLUG}.mobile.deviceName`;

function readSavedDeviceName() {
  return localPreferences.get(DEVICE_NAME_KEY)?.trim().slice(0, MAX_DEVICE_NAME) || t('pair.deviceNameDefault');
}

function writeSavedDeviceName(name: string) {
  const trimmed = name.trim().slice(0, MAX_DEVICE_NAME);
  if (trimmed) localPreferences.set(DEVICE_NAME_KEY, trimmed);
}

export function PairPage({ hubId }: { hubId?: string }) {
  const { auth, hub } = useApp();
  const selected = hubId ? hub.directoryHubs.find((d) => d.hubId === hubId) : undefined;
  const { handleCancelPair } = auth;
  const [text, setText] = useState('');
  const [deviceName, setDeviceName] = useState(() => readSavedDeviceName());
  const [step, setStep] = useState<Step>({ kind: 'idle' });
  const active = useRef<symbol | null>(null);
  // Transfer ownership synchronously, before another submit or camera result
  // can arrive. Only the current request may advance or finish its step.
  const transition = (from: symbol | null, next: Step) => {
    if (active.current !== from) return false;
    active.current = 'request' in next ? next.request : null;
    setStep(next);
    return true;
  };
  useLayoutEffect(
    () => () => {
      active.current = null;
      handleCancelPair();
    },
    [handleCancelPair],
  );

  const start = async (raw: string | CloudDirectoryHub, scan: symbol | null = null) => {
    const request = Symbol();
    if (!transition(scan, { kind: 'pairing', request })) return;
    if (scan && typeof raw === 'string') setText(raw);
    writeSavedDeviceName(deviceName);
    try {
      const paired = await auth.handlePair(raw, deviceName, (progress) => transition(request, { kind: 'pairing', request, progress }));
      if (transition(request, { kind: 'paired', hub: hubLabel(paired) })) setText('');
    } catch (err) {
      transition(request, isPairingAborted(err) ? { kind: 'cancelled' } : { kind: 'failed', message: pairingErrorText(err) });
    }
  };
  const scanning = step.kind === 'scanning';
  const pairing = step.kind === 'pairing';
  const progress = pairing ? step.progress : undefined;
  const status = statusText(step);
  return (
    <MenuFrame title={t('pair.title')}>
      <p className="m-note">{hubId ? t('pair.directoryHint', { command: APP_SLUG + ' pair --cloud' }) : t('pair.hint')}</p>
      {hubId && !selected && <Note tone="error">{t('pair.error.changed')}</Note>}
      <Group title={selected ? selected.name : t('pair.title')}>
        <form
          className="m-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (selected) void start(selected);
            else if (!hubId && text.trim()) void start(text);
          }}
        >
          {!hubId && (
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
                disabled={pairing || scanning}
              />
            </label>
          )}
          <label className="m-field">
            <span>{t('pair.deviceNameLabel')}</span>
            <input
              id="mobile-qr-device"
              className="input"
              value={deviceName}
              onChange={(e) => setDeviceName(e.target.value)}
              maxLength={MAX_DEVICE_NAME}
              disabled={pairing}
            />
          </label>
          <div className="m-buttons">
            {(!hubId || (!pairing && step.kind !== 'paired')) && (
              <button type="submit" className="primary" disabled={(hubId ? !selected : !text.trim()) || pairing || scanning}>
                {t(hubId ? 'pair.request' : 'pair.claimButton')}
              </button>
            )}
            {!hubId && qrScanSupported() && (
              <button
                type="button"
                disabled={pairing}
                onClick={() =>
                  scanning ? transition(step.request, { kind: 'idle' }) : transition(null, { kind: 'scanning', request: Symbol() })
                }
              >
                {scanning ? <X /> : <Camera />}
                {scanning ? t('pair.scanStop') : t('pair.scan')}
              </button>
            )}
            {pairing && (
              <button
                type="button"
                onClick={() => {
                  if (transition(step.request, { kind: 'cancelled' })) handleCancelPair();
                }}
              >
                {t('dialog.cancel')}
              </button>
            )}
          </div>
        </form>
        {scanning && <QrScanner onResult={(value) => void start(value, step.request)} />}
      </Group>

      {progress?.stage === 'verify' && (
        <Group title={t('pair.fingerprintLabel')}>
          <div className="pair-waiting" role="status">
            <p className="m-form-hint">{t('pair.compare')}</p>
            <div>{t('pair.hubKey')}</div>
            <div className="pair-fingerprint mono">{progress.hubFingerprint}</div>
            <div>{t('pair.deviceKey')}</div>
            <div className="pair-fingerprint mono">{progress.fingerprint}</div>
            <Countdown until={progress.expiresAt} />
            <button type="button" className="primary" onClick={progress.confirm}>
              {t('pair.match')}
            </button>
          </div>
        </Group>
      )}
      {progress?.stage === DirectPairingStage.Waiting && (
        <Group title={t('pair.fingerprintLabel')}>
          <div className="pair-waiting" role="status">
            <p className="m-form-hint">{t('pair.waitingApproval', { hub: hubLabel(progress) })}</p>
            <div className="pair-fingerprint mono">{progress.fingerprint}</div>
            <p className="m-form-hint">{t('pair.fingerprintHint')}</p>
            <Countdown until={progress.decideBy} />
          </div>
        </Group>
      )}
      {status && (
        <p className="m-note m-pair-status" role="status">
          {pairing && <Spinner />}
          {status}
        </p>
      )}
      {step.kind === 'paired' && (
        <div className="m-form">
          <div className="m-buttons">
            <button type="button" onClick={navigateBack}>
              {t('pair.done')}
            </button>
          </div>
        </div>
      )}
      {step.kind === 'cancelled' && <Note>{t('pair.cancelled')}</Note>}
      {step.kind === 'failed' && (
        <Note tone="error">
          <span className="error-text">{step.message}</span>
        </Note>
      )}
    </MenuFrame>
  );
}

// Settings › Remote Access › Pairing (docs/features/46): how unknown
// devices may ask to pair (one-time codes, requests over SSH), the codes
// open now, every administrator's, and the requests waiting for a
// decision.
import { useState } from 'react';
import { Plus } from 'lucide-react';
import { accessErrorText, type AccessAdminSnapshot } from '../../accessApi';
import { t, type MessageKey } from '../../i18n';
import { setSetting, useSettings } from '../../settings';
import { deviceClassLabel, formatCountdown } from './labels';
import { PendingRequests } from './PendingRequests';
import { useNow } from './ui';
import {
  approvePairCode,
  cancelPairCode,
  isLiveCode,
  PairCodeState,
  RemoteSetting,
  type PairCodesSnapshot,
  type PairCodeView,
  type RemoteStatus,
} from './remoteApi';

/** A pairing mode's switch: the hub's setting, else what its status says. */
function ModeSwitch({
  setting,
  fallback,
  label,
  desc,
  disabled,
}: {
  setting: RemoteSetting;
  fallback: boolean;
  label: string;
  desc: string;
  disabled?: boolean;
}) {
  const state = useSettings((s) => s.values[setting]);
  const on = typeof state?.value === 'boolean' ? state.value : fallback;
  const [error, setError] = useState<string>();
  return (
    <div className="setting" data-key={setting}>
      <div className="setting-head">
        <span className="setting-title">{label}</span>
        <span className="spacer" />
        <button
          type="button"
          role="switch"
          className="switch"
          aria-checked={on}
          aria-label={label}
          disabled={disabled || state?.locked === true}
          onClick={() => void setSetting(setting, !on).then(setError)}
        />
      </div>
      <div className="setting-desc">{desc}</div>
      {error && <div className="error small">{error}</div>}
    </div>
  );
}

export function PairingTab({
  status,
  codes,
  codesError,
  access,
  accessError,
  onPair,
  onError,
  onChanged,
}: {
  status: RemoteStatus | undefined;
  codes: PairCodesSnapshot | undefined;
  codesError?: string;
  access: AccessAdminSnapshot | undefined;
  accessError?: string;
  onPair(): void;
  onError(msg: string | undefined): void;
  onChanged(): void;
}) {
  return (
    <div className="remote-tab">
      <section className="remote-card">
        <div className="remote-card-head">
          <h3>{t('remote.pairing.title')}</h3>
          <span className="spacer" />
          <button type="button" className="sm primary" data-action="pair" onClick={onPair}>
            <Plus aria-hidden /> {t('remote.pairing.pair')}
          </button>
        </div>
        <ModeSwitch
          setting={RemoteSetting.PairingCode}
          fallback={status?.pairing.code ?? false}
          label={t('remote.pairing.code')}
          desc={t('remote.pairing.codeDesc')}
        />
        <ModeSwitch
          setting={RemoteSetting.PairingRequests}
          fallback={status?.pairing.requests ?? false}
          label={t('remote.pairing.requests')}
          desc={t('remote.pairing.requestsDesc')}
          disabled={status !== undefined && !status.ssh.supported}
        />
      </section>

      <h3 className="remote-heading">
        {t('remote.pairing.codes')}
        {codes && (
          <span className="muted">
            {' '}
            {t('remote.count', { n: codes.codes.filter((c) => isLiveCode(c.state)).length, max: codes.limits.max })}
          </span>
        )}
      </h3>
      {codesError && (
        <p className="error small" role="alert">
          {codesError}
        </p>
      )}
      {codes && <CodesTable codes={codes.codes} onError={onError} onChanged={onChanged} />}

      <h3 className="remote-heading">
        {t('remote.pairing.requestsTitle')}
        {access && access.pendingPairRequests.length > 0 && <span className="muted"> ({access.pendingPairRequests.length})</span>}
      </h3>
      {access ? (
        <PendingRequests
          requests={access.pendingPairRequests}
          users={access.users}
          readOnly={access.readOnly}
          onError={onError}
          onChanged={onChanged}
        />
      ) : accessError ? (
        <p className="error small" role="alert">
          {accessError}
        </p>
      ) : (
        <p className="muted small">{t('access.loading')}</p>
      )}
    </div>
  );
}

function CodesTable({
  codes,
  onError,
  onChanged,
}: {
  codes: readonly PairCodeView[];
  onError(msg: string | undefined): void;
  onChanged(): void;
}) {
  const now = useNow(codes.some((c) => isLiveCode(c.state)));
  const [busy, setBusy] = useState<string>();
  const run = async (id: string, op: () => ReturnType<typeof cancelPairCode>) => {
    if (busy) return;
    setBusy(id);
    const res = await op();
    setBusy(undefined);
    onError(res.ok ? undefined : accessErrorText(res.error));
    if (res.ok) onChanged();
  };
  if (codes.length === 0) return <p className="muted small">{t('remote.pairing.codesEmpty')}</p>;
  return (
    <table className="access-table">
      <thead>
        <tr>
          <th>{t('remote.code.state')}</th>
          <th>{t('devices.col.user')}</th>
          <th>{t('devices.col.class')}</th>
          <th>{t('remote.code.issuedBy')}</th>
          <th>{t('remote.code.device')}</th>
          <th>{t('access.pairing.expires')}</th>
          <th>{t('access.actions')}</th>
        </tr>
      </thead>
      <tbody>
        {codes.map((c) => {
          const claimed = c.state === PairCodeState.Claimed && c.claim;
          const until = claimed ? c.claim!.decideBy : c.expiresAt;
          return (
            <tr key={c.id} data-pair-code-row={c.id} data-state={c.state}>
              <td>
                <span className={`access-badge remote-state-${c.state}`}>{t(`remote.code.state.${c.state}` as MessageKey)}</span>
              </td>
              <td className="remote-mono">{c.user}</td>
              <td>{deviceClassLabel(c.deviceClass)}</td>
              <td className="remote-mono">{c.issuedBy}</td>
              <td>
                {c.claim ? (
                  <>
                    {c.claim.deviceName}
                    <div className="muted small remote-mono" title={t('remote.pair.fingerprint')}>
                      {c.claim.fingerprint}
                    </div>
                  </>
                ) : (
                  <span className="muted">—</span>
                )}
              </td>
              <td>{isLiveCode(c.state) ? formatCountdown(until - now) : '—'}</td>
              <td>
                <div className="access-actions">
                  {claimed && (
                    <button
                      type="button"
                      className="sm primary"
                      data-action="approve"
                      disabled={busy !== undefined}
                      onClick={() => void run(c.id, () => approvePairCode(c.id))}
                    >
                      {t('remote.pair.approve')}
                    </button>
                  )}
                  {isLiveCode(c.state) && (
                    <button
                      type="button"
                      className="sm danger"
                      data-action="cancel"
                      disabled={busy !== undefined}
                      onClick={() => void run(c.id, () => cancelPairCode(c.id))}
                    >
                      {claimed ? t('remote.pair.reject') : t('remote.code.cancel')}
                    </button>
                  )}
                </div>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

// Settings › Remote Access › Devices (docs/features/46): the devices
// paired with the hub (GET /api/devices), whether each has a session open,
// and revocation, which disconnects it at once (DELETE /api/devices/:did);
// the hub's own key, which the devices pinned.
import { useState } from 'react';
import { Trash2 } from 'lucide-react';
import { accessErrorText } from '../../accessApi';
import { confirmDialog } from '../../dialog';
import { t } from '../../i18n';
import { revokePairedDevice, type PairedDeviceInfo, type PairedDevicesSnapshot } from '../hubs/devicesApi';
import { CopyValue } from './CopyButton';
import { deviceClassLabel, formatTime, shortKey } from './labels';

export function DevicesTab({
  devices,
  fingerprint,
  error,
  onChanged,
}: {
  devices: PairedDevicesSnapshot | undefined;
  /** The hub key's fingerprint (RemoteStatus), when known. */
  fingerprint?: string;
  error?: string;
  onChanged(): void;
}) {
  const [busy, setBusy] = useState<string>();
  const [revokeError, setRevokeError] = useState<string>();
  const online = new Set(devices?.online ?? []);

  const revoke = async (d: PairedDeviceInfo) => {
    if (busy) return;
    const ok = await confirmDialog({
      title: t('remote.devices.revokeTitle', { name: d.name }),
      message: t('remote.devices.revokeMessage', { name: d.name, user: d.user }),
      confirm: t('devices.revoke'),
      danger: true,
    });
    if (!ok) return;
    setBusy(d.id);
    const res = await revokePairedDevice(d.id);
    setBusy(undefined);
    setRevokeError(res.ok ? undefined : accessErrorText(res.error));
    if (res.ok) onChanged();
  };

  return (
    <div className="remote-tab">
      {(error || revokeError) && (
        <p className="error small" role="alert">
          {revokeError ?? error}
        </p>
      )}
      {devices?.readOnly && <p className="settings-note">{t('devices.readOnlyDb')}</p>}
      {devices && (
        <section className="remote-card">
          <div className="remote-fields">
            <span className="remote-label">{t('devices.hubId')}</span>
            <CopyValue value={devices.hubId} />
            <span className="remote-label">{t('devices.hubPubkey')}</span>
            <CopyValue value={devices.pubkey} />
            {fingerprint && (
              <>
                <span className="remote-label">{t('remote.identity.fingerprint')}</span>
                <CopyValue value={fingerprint} />
              </>
            )}
          </div>
        </section>
      )}

      <h3 className="remote-heading">
        {t('devices.listTitle')}
        {devices && <span className="muted"> {t('remote.count', { n: devices.devices.length, max: devices.maxDevices })}</span>}
      </h3>
      {!devices ? (
        !error && <p className="muted small">{t('devices.loading')}</p>
      ) : devices.devices.length === 0 ? (
        <p className="muted small">{t('devices.empty')}</p>
      ) : (
        <table className="access-table">
          <thead>
            <tr>
              <th>{t('devices.col.name')}</th>
              <th>{t('devices.col.user')}</th>
              <th>{t('devices.col.class')}</th>
              <th>{t('devices.col.pubkey')}</th>
              <th>{t('devices.col.lastSeen')}</th>
              <th>{t('access.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {devices.devices.map((d) => {
              const on = online.has(d.id);
              return (
                <tr key={d.id} data-device-id={d.id}>
                  <td>
                    <span className="remote-device-name">
                      <span
                        className={`remote-dot ${on ? 'on' : ''}`}
                        role="img"
                        data-online={on}
                        aria-label={on ? t('remote.devices.online') : t('remote.devices.offline')}
                        title={on ? t('remote.devices.online') : t('remote.devices.offline')}
                      />
                      {d.name}
                    </span>
                  </td>
                  <td className="remote-mono">{d.user}</td>
                  <td>{deviceClassLabel(d.deviceClass)}</td>
                  <td className="remote-mono" title={d.pubkey}>
                    {shortKey(d.pubkey)}
                  </td>
                  <td>{on ? t('remote.devices.now') : formatTime(d.lastSeen)}</td>
                  <td>
                    <button
                      type="button"
                      className="sm danger"
                      disabled={devices.readOnly || busy !== undefined}
                      onClick={() => void revoke(d)}
                      data-testid={`revoke-device-${d.id}`}
                    >
                      <Trash2 aria-hidden /> {t('devices.revoke')}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}

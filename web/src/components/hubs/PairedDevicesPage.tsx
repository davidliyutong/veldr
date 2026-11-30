// Settings › Paired Devices (PLAN.md §6.3, §6.6, P6 pairing approvals):
// Shows this Hub's identity public key, lists paired devices (GET /api/devices)
// with immediate revocation (DELETE /api/devices/:did), and displays pending P6
// pairing requests for approval/rejection.
import { useCallback, useEffect, useState } from 'react';
import { Check, Copy, Trash2 } from 'lucide-react';
import { loadCapabilities, subscribeAccessChanges, useAccess } from '../../access';
import { approvePairRequest, fetchAccessSnapshot, rejectPairRequest, type AccessUser, type PendingPairRequest } from '../../accessApi';
import { hasMessage, t, type MessageKey } from '../../i18n';
import type { CorePageProps } from '../settings/pages';
import { fetchPairedDevices, revokePairedDevice, type PairedDevicesSnapshot } from './devicesApi';
import './hubs.css';

export const DEVICES_PAGE = 'devices';

function shortPubkey(pk: string): string {
  return pk.length > 18 ? `${pk.slice(0, 10)}…${pk.slice(-6)}` : pk;
}

function formatTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return String(ms);
  }
}

function formatExpiry(expiresAt: number): string {
  const remMs = expiresAt - Date.now();
  if (remMs <= 0) return t('access.pairing.expired');
  const hours = Math.floor(remMs / 3_600_000);
  const mins = Math.max(1, Math.floor((remMs % 3_600_000) / 60_000));
  return hours > 0 ? t('access.pairing.expiresHours', { hours, mins }) : t('access.pairing.expiresMins', { mins });
}

function errorText(code: string, message?: string): string {
  const key = `access.error.${code}`;
  if (hasMessage(key)) return t(key as MessageKey);
  return message || code;
}

export function PairedDevicesPage({ visit }: CorePageProps) {
  const caps = useAccess((s) => s.capabilities);
  const canManage = caps?.canAdmin === true;

  const [snapshot, setSnapshot] = useState<PairedDevicesSnapshot | null>(null);
  const [users, setUsers] = useState<AccessUser[]>([]);
  const [pending, setPending] = useState<PendingPairRequest[]>([]);
  const [selectedUser, setSelectedUser] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const reload = useCallback(async () => {
    await loadCapabilities();
    const latest = useAccess.getState().capabilities;
    if (!latest?.canAdmin) {
      setSnapshot(null);
      setPending([]);
      setUsers([]);
      return;
    }
    setLoading(true);
    const [devRes, accRes] = await Promise.all([fetchPairedDevices(), fetchAccessSnapshot()]);
    setLoading(false);
    if (devRes.ok) {
      setSnapshot(devRes.data);
      setError(undefined);
    } else {
      setError(errorText(devRes.error, devRes.message));
    }
    if (accRes.ok) {
      setUsers(accRes.data.users.filter((u) => !u.disabled));
      setPending(accRes.data.pendingPairRequests);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload, visit, canManage]);

  useEffect(() => subscribeAccessChanges(() => void reload()), [reload]);

  const onCopyPubkey = async () => {
    if (!snapshot?.pubkey) return;
    try {
      await navigator.clipboard.writeText(snapshot.pubkey);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API may be unavailable in restricted contexts.
    }
  };

  const onRevoke = async (deviceId: string) => {
    if (busyId) return;
    setBusyId(deviceId);
    setError(undefined);
    try {
      const res = await revokePairedDevice(deviceId);
      if (!res.ok) setError(errorText(res.error, res.message));
      else await reload();
    } finally {
      setBusyId(null);
    }
  };

  const onApprove = async (req: PendingPairRequest) => {
    if (busyId) return;
    const defaultUser = users[0]?.id ?? '';
    const user = selectedUser[req.id] ?? defaultUser;
    if (!user) return;
    setBusyId(req.id);
    setError(undefined);
    try {
      const res = await approvePairRequest(req.id, user);
      if (!res.ok) setError(errorText(res.error, res.message));
      else await reload();
    } finally {
      setBusyId(null);
    }
  };

  const onReject = async (req: PendingPairRequest) => {
    if (busyId) return;
    setBusyId(req.id);
    setError(undefined);
    try {
      const res = await rejectPairRequest(req.id);
      if (!res.ok) setError(errorText(res.error, res.message));
      else await reload();
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="devices-page" data-testid="paired-devices-page">
      <p className="settings-note">{t('devices.intro')}</p>

      {!canManage ? (
        <div className="settings-note">{t('devices.adminRequired')}</div>
      ) : (
        <>
          {error && (
            <div className="settings-error" role="alert">
              {error}
            </div>
          )}

          {snapshot?.readOnly && <div className="settings-note">{t('devices.readOnlyDb')}</div>}

          {snapshot && (
            <div className="devices-identity">
              <div className="devices-identity-row">
                <span>{t('devices.hubId')}</span>
                <span className="devices-mono">{snapshot.hubId}</span>
              </div>
              <div className="devices-identity-row">
                <span>{t('devices.hubPubkey')}</span>
                <div className="devices-actions">
                  <span className="devices-mono" title={snapshot.pubkey}>
                    {shortPubkey(snapshot.pubkey)}
                  </span>
                  <button type="button" className="sm" onClick={() => void onCopyPubkey()}>
                    {copied ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}{' '}
                    {copied ? t('devices.copied') : t('devices.copyPubkey')}
                  </button>
                </div>
              </div>
            </div>
          )}

          <div className="devices-section">
            <div className="devices-section-head">
              <h3>
                {t('devices.listTitle')}
                {snapshot ? ` (${snapshot.devices.length}/${snapshot.maxDevices})` : ''}
              </h3>
            </div>

            {loading && !snapshot ? (
              <div className="settings-note">{t('devices.loading')}</div>
            ) : snapshot && snapshot.devices.length > 0 ? (
              <table className="devices-table">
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
                  {snapshot.devices.map((d) => (
                    <tr key={d.id} data-device-id={d.id}>
                      <td>{d.name}</td>
                      <td>{d.user}</td>
                      <td>{t(`access.deviceClass.${d.deviceClass}` as MessageKey)}</td>
                      <td className="devices-mono" title={d.pubkey}>
                        {shortPubkey(d.pubkey)}
                      </td>
                      <td>{formatTime(d.lastSeen)}</td>
                      <td>
                        <button
                          type="button"
                          className="sm danger"
                          disabled={snapshot.readOnly || busyId !== null}
                          onClick={() => void onRevoke(d.id)}
                          data-testid={`revoke-device-${d.id}`}
                        >
                          <Trash2 size={12} aria-hidden /> {t('devices.revoke')}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <div className="settings-note">{t('devices.empty')}</div>
            )}
          </div>

          <div className="devices-section">
            <div className="devices-section-head">
              <h3>
                {t('devices.pendingTitle')}
                {pending.length > 0 ? ` (${pending.length})` : ''}
              </h3>
            </div>

            {pending.length === 0 ? (
              <div className="settings-note">{t('access.pairing.empty')}</div>
            ) : (
              <table className="devices-table">
                <thead>
                  <tr>
                    <th>{t('access.pairing.device')}</th>
                    <th>{t('access.pairing.class')}</th>
                    <th>{t('access.pairing.pubkey')}</th>
                    <th>{t('access.pairing.expires')}</th>
                    <th>{t('access.pairing.assignUser')}</th>
                    <th>{t('access.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {pending.map((req) => {
                    const chosen = selectedUser[req.id] ?? users[0]?.id ?? '';
                    return (
                      <tr key={req.id} data-pair-request-id={req.id}>
                        <td>{req.deviceName}</td>
                        <td>{t(`access.deviceClass.${req.deviceClass}` as MessageKey)}</td>
                        <td className="devices-mono" title={req.pubkey}>
                          {shortPubkey(req.pubkey)}
                        </td>
                        <td>{formatExpiry(req.expiresAt)}</td>
                        <td>
                          {users.length > 0 ? (
                            <select
                              aria-label={t('access.pairing.assignUser')}
                              value={chosen}
                              onChange={(e) => setSelectedUser((prev) => ({ ...prev, [req.id]: e.target.value }))}
                            >
                              {users.map((u) => (
                                <option key={u.id} value={u.id}>
                                  {u.name || u.id} ({u.id})
                                </option>
                              ))}
                            </select>
                          ) : (
                            <span className="settings-note">{t('access.pairing.noActiveUsers')}</span>
                          )}
                        </td>
                        <td>
                          <div className="devices-actions">
                            <button
                              type="button"
                              className="sm primary"
                              disabled={!chosen || busyId !== null}
                              onClick={() => void onApprove(req)}
                              data-testid={`approve-pair-${req.id}`}
                            >
                              {t('access.pairing.approve')}
                            </button>
                            <button
                              type="button"
                              className="sm danger"
                              disabled={busyId !== null}
                              onClick={() => void onReject(req)}
                              data-testid={`reject-pair-${req.id}`}
                            >
                              {t('access.pairing.reject')}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </>
      )}
    </div>
  );
}

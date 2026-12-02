// The pairing requests waiting for an administrator (devices that reached
// the hub over SSH and asked without a code, docs/features/08): approve
// one for an active user, or reject it.
import { useMemo, useState } from 'react';
import { accessErrorText, approvePairRequest, rejectPairRequest, type AccessUser, type PendingPairRequest } from '../../accessApi';
import { t } from '../../i18n';
import { deviceClassLabel, formatExpiry, shortKey } from './labels';

export function PendingRequests({
  requests,
  users,
  readOnly,
  onError,
  onChanged,
}: {
  requests: readonly PendingPairRequest[];
  users: readonly AccessUser[];
  readOnly: boolean;
  onError(msg: string | undefined): void;
  onChanged(): void;
}) {
  const activeUsers = useMemo(() => users.filter((u) => !u.disabled), [users]);
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string>();
  const userOf = (rid: string) => chosen[rid] ?? activeUsers[0]?.id ?? '';

  const run = async (rid: string, op: () => Promise<{ ok: true } | { ok: false; error: string }>) => {
    if (busy) return;
    setBusy(rid);
    const res = await op();
    setBusy(undefined);
    onError(res.ok ? undefined : accessErrorText(res.error));
    if (res.ok) onChanged();
  };

  if (requests.length === 0) return <p className="muted small">{t('access.pairing.empty')}</p>;

  return (
    <table className="access-table">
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
        {requests.map((req) => (
          <tr key={req.id} data-pair-request-row={req.id}>
            <td>
              {req.deviceName}
              {req.remote && <div className="muted small remote-mono">{req.remote}</div>}
            </td>
            <td>
              <span className="access-badge">{deviceClassLabel(req.deviceClass)}</span>
            </td>
            <td className="remote-mono" title={req.pubkey}>
              {shortKey(req.pubkey)}
            </td>
            <td>{formatExpiry(req.expiresAt)}</td>
            <td>
              <select
                aria-label={t('access.pairing.assignUser')}
                value={userOf(req.id)}
                disabled={readOnly || activeUsers.length === 0}
                onChange={(e) => setChosen((s) => ({ ...s, [req.id]: e.target.value }))}
              >
                {activeUsers.length === 0 ? (
                  <option value="">{t('access.pairing.noActiveUsers')}</option>
                ) : (
                  activeUsers.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.name && u.name !== u.id ? `${u.name} (${u.id})` : u.id}
                    </option>
                  ))
                )}
              </select>
            </td>
            <td>
              <div className="access-actions">
                <button
                  type="button"
                  className="sm primary"
                  data-action="approve"
                  disabled={readOnly || !userOf(req.id) || busy !== undefined}
                  onClick={() => void run(req.id, () => approvePairRequest(req.id, userOf(req.id)))}
                >
                  {t('access.pairing.approve')}
                </button>
                <button
                  type="button"
                  className="sm danger"
                  data-action="reject"
                  disabled={readOnly || busy !== undefined}
                  onClick={() => void run(req.id, () => rejectPairRequest(req.id))}
                >
                  {t('access.pairing.reject')}
                </button>
              </div>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

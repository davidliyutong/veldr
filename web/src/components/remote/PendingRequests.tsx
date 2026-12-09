// The pairing requests waiting for an administrator (devices that reached
// the hub over SSH and asked without a code, docs/features/08): approve
// one for an active user (named as people know them), or reject it.
// Approving grants that user's access to the device: it asks first, naming
// the device, its key and the user. Requests are selected together
// (table.tsx): the bar and a row's menu approve (each for its user) or
// reject several after one question that names them.
import { useMemo, useState } from 'react';
import { Check, Copy, X } from 'lucide-react';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { confirmDialog } from '../../dialog';
import { accessErrorText, approvePairRequest, rejectPairRequest, type AccessUser, type PendingPairRequest } from '../../accessApi';
import { t } from '../../i18n';
import { copyWithFeedback, Select, useSelection } from '../../ui';
import { deviceClassLabel, formatExpiry, shortKey, userItems } from './labels';
import { eachAccess, namesOf, SelectableTable, selectableRow } from './table';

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
  const items = useMemo(() => userItems(activeUsers), [activeUsers]);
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

  const idsKey = requests.map((r) => r.id).join('\n');
  const ids = useMemo(() => (idsKey ? idsKey.split('\n') : []), [idsKey]);
  const requestsOf = (picked: readonly string[]) => requests.filter((r) => picked.includes(r.id));
  const sel = useSelection({ ids, selectOnClick: true, onDelete: readOnly ? undefined : (picked) => void rejectMany(requestsOf(picked)) });
  const nameOfUser = (uid: string) => activeUsers.find((u) => u.id === uid)?.name || uid;

  /** Approves a request for the user chosen on its row, after the question
   * that names the device, its key and the user. */
  const approve = async (req: PendingPairRequest) => {
    const uid = userOf(req.id);
    const ok = await confirmDialog({
      title: t('access.pairing.approveTitle', { device: req.deviceName }),
      message: t('access.pairing.approveConfirm', { device: req.deviceName, key: shortKey(req.pubkey), user: nameOfUser(uid) }),
      confirm: t('access.pairing.approve'),
    });
    if (ok) void run(req.id, () => approvePairRequest(req.id, uid));
  };

  /** Approves several, each for the user chosen on its row, after one
   * question naming each device, its key and its user. */
  const approveMany = async (list: PendingPairRequest[]) => {
    const ready = list.filter((r) => userOf(r.id));
    if (busy || readOnly || !ready.length) return;
    if (ready.length === 1) return approve(ready[0]!);
    const n = ready.length;
    const ok = await confirmDialog({
      title: t('access.pairing.approveNTitle', { n }),
      message: t('access.pairing.approveNMessage', {
        n,
        names: namesOf(
          ready.map((r) => t('remote.pair.deviceFor', { device: r.deviceName, key: shortKey(r.pubkey), user: nameOfUser(userOf(r.id)) })),
        ),
      }),
      confirm: t('access.pairing.approveNConfirm', { n }),
    });
    if (!ok) return;
    setBusy('*');
    await eachAccess(ready, (r) => approvePairRequest(r.id, userOf(r.id)), { onError, onChanged });
    setBusy(undefined);
  };

  /** Rejects several after one question that names them: each device must
   * ask again to pair. */
  const rejectMany = async (list: PendingPairRequest[]) => {
    if (busy || readOnly || !list.length) return;
    if (list.length === 1) return run(list[0]!.id, () => rejectPairRequest(list[0]!.id));
    const n = list.length;
    const ok = await confirmDialog({
      title: t('access.pairing.rejectNTitle', { n }),
      message: t('access.pairing.rejectNMessage', { n, names: namesOf(list.map((r) => r.deviceName)) }),
      confirm: t('access.pairing.rejectNConfirm', { n }),
      danger: true,
    });
    if (!ok) return;
    setBusy('*');
    await eachAccess(list, (r) => rejectPairRequest(r.id), { onError, onChanged });
    setBusy(undefined);
  };

  /** A request's menu; on one of several selected, the menu of them all. */
  const requestMenu = (req: PendingPairRequest): MenuEntry[] => {
    const picked = sel.menu(req.id);
    const list = picked.length > 1 ? requestsOf(picked) : [req];
    const many = list.length > 1;
    const ready = list.filter((r) => userOf(r.id));
    return [
      {
        label: ready.length > 1 ? t('access.pairing.approveN', { n: ready.length }) : t('access.pairing.approve'),
        icon: <Check />,
        disabled: readOnly || busy !== undefined || !ready.length,
        run: () => void approveMany(ready),
      },
      {
        label: many ? t('access.pairing.rejectN', { n: list.length }) : t('access.pairing.reject'),
        icon: <X />,
        danger: true,
        disabled: readOnly || busy !== undefined,
        run: () => void rejectMany(list),
      },
      'sep',
      {
        label: many ? t('access.pairing.copyKeysN', { n: list.length }) : t('access.pairing.copyKey'),
        icon: <Copy />,
        run: () => void copyWithFeedback(list.map((r) => r.pubkey).join('\n')),
      },
    ];
  };

  if (requests.length === 0) return <p className="muted small">{t('access.pairing.empty')}</p>;

  const picked = requestsOf(sel.selected);
  const ready = picked.filter((r) => userOf(r.id));
  return (
    <SelectableTable
      sel={sel}
      actions={
        !readOnly && (
          <>
            {ready.length > 0 && (
              <button type="button" className="sm primary" disabled={busy !== undefined} onClick={() => void approveMany(ready)}>
                {ready.length > 1 ? t('access.pairing.approveN', { n: ready.length }) : t('access.pairing.approve')}
              </button>
            )}
            <button type="button" className="sm danger" disabled={busy !== undefined} onClick={() => void rejectMany(picked)}>
              {t('access.pairing.rejectN', { n: picked.length })}
            </button>
          </>
        )
      }
    >
      <table className="access-table" data-table="requests" role="grid" aria-multiselectable>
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
            <tr
              key={req.id}
              data-pair-request-row={req.id}
              {...selectableRow(sel, req.id)}
              onContextMenu={(e) => openMenu(e, requestMenu(req))}
            >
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
                <Select
                  items={items}
                  aria-label={t('access.pairing.assignUserFor', { device: req.deviceName })}
                  value={userOf(req.id) || undefined}
                  placeholder={t('access.pairing.noActiveUsers')}
                  disabled={readOnly || activeUsers.length === 0}
                  onChange={(v) => setChosen((s) => ({ ...s, [req.id]: v }))}
                />
              </td>
              <td>
                <div className="access-actions">
                  <button
                    type="button"
                    className="sm primary"
                    data-action="approve"
                    disabled={readOnly || !userOf(req.id) || busy !== undefined}
                    onClick={() => void approve(req)}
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
    </SelectableTable>
  );
}

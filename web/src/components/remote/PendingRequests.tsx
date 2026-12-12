// The pairing requests waiting for an administrator (devices that reached
// the hub over SSH and asked without a code, docs/features/08): approve
// one for an active user (named as people know them), or reject it.
// Approving grants that user's access to the device: it asks first, naming
// the device, its key and the user. The requests are the kit's Table
// (table.tsx): a row's decision stays on it, and its menu, the selection
// bar and Delete approve (each for its user) or reject several after one
// question that names them.
import { useMemo, useState } from 'react';
import { Check, Copy, RefreshCw, X } from 'lucide-react';
import type { MenuEntry } from '../../contextMenu';
import { confirmDialog } from '../../dialog';
import { accessErrorText, approvePairRequest, rejectPairRequest, type AccessUser, type PendingPairRequest } from '../../accessApi';
import { t } from '../../i18n';
import { copyWithFeedback, EmptyState, Select, Tooltip, type CollectionTargets } from '../../ui';
import { deviceClassLabel, formatExpiry, shortKey, userItems } from './labels';
import { AccessTable, changeReason, eachAccess, namesOf, TableButton, useTableView } from './table';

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
  const reason = changeReason(readOnly && t('access.readOnlyDb'), busy !== undefined);
  const noUser = { text: t('access.pairing.noActiveUsers') };

  const view = useTableView(
    'requests',
    requests,
    null,
    (r) => [r.deviceName, r.remote ?? '', deviceClassLabel(r.deviceClass), r.pubkey].join(' '),
    {
      device: (r) => r.deviceName,
      class: (r) => deviceClassLabel(r.deviceClass),
      expires: (r) => r.expiresAt,
    },
  );

  const run = async (rid: string, op: () => Promise<{ ok: true } | { ok: false; error: string }>) => {
    if (busy) return;
    setBusy(rid);
    const res = await op();
    setBusy(undefined);
    onError(res.ok ? undefined : accessErrorText(res.error));
    if (res.ok) onChanged();
  };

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
  const approveMany = async (list: readonly PendingPairRequest[]) => {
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
  const rejectMany = async (list: readonly PendingPairRequest[]) => {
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
  const requestMenu = ({ items: list }: CollectionTargets<PendingPairRequest>): MenuEntry[] => {
    const many = list.length > 1;
    const ready = list.filter((r) => userOf(r.id));
    const approveWhy = reason ?? (ready.length ? undefined : noUser);
    return [
      {
        label: ready.length > 1 ? t('access.pairing.approveN', { n: ready.length }) : t('access.pairing.approve'),
        icon: <Check />,
        disabled: !!approveWhy,
        disabledReason: approveWhy,
        run: () => void approveMany(ready),
      },
      {
        label: many ? t('access.pairing.rejectN', { n: list.length }) : t('access.pairing.reject'),
        icon: <X />,
        danger: true,
        disabled: !!reason,
        disabledReason: reason,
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

  if (requests.length === 0) return <EmptyState>{t('access.pairing.empty')}</EmptyState>;

  return (
    <AccessTable<PendingPairRequest, 'device' | 'class' | 'expires'>
      id="requests"
      label={t('remote.pairing.requestsTitle')}
      view={view}
      filterLabel={t('access.pairing.filter')}
      getKey={(r) => r.id}
      textValue={(r) => r.deviceName}
      onDelete={readOnly ? undefined : ({ items: list }) => void rejectMany(list)}
      rowMenu={requestMenu}
      blankMenu={() => [{ label: t('ui.refresh'), icon: <RefreshCw />, run: onChanged }]}
      batchActions={({ items: list }) => {
        const ready = list.filter((r) => userOf(r.id));
        return (
          <>
            {ready.length > 0 && (
              <TableButton
                primary
                label={ready.length > 1 ? t('access.pairing.approveN', { n: ready.length }) : t('access.pairing.approve')}
                reason={reason}
                onPress={() => void approveMany(ready)}
              />
            )}
            <TableButton
              danger
              label={list.length > 1 ? t('access.pairing.rejectN', { n: list.length }) : t('access.pairing.reject')}
              reason={reason}
              onPress={() => void rejectMany(list)}
            />
          </>
        );
      }}
      columns={[
        {
          key: 'device',
          header: t('access.pairing.device'),
          sortable: true,
          width: 'minmax(0, 1.3fr)',
          cell: (req) => (
            <div className="access-who">
              <span className="access-who-name">{req.deviceName}</span>
              {req.remote && <span className="muted small remote-mono">{req.remote}</span>}
            </div>
          ),
        },
        {
          key: 'class',
          header: t('access.pairing.class'),
          sortable: true,
          width: 'minmax(0, 0.7fr)',
          cell: (req) => <span className="access-badge">{deviceClassLabel(req.deviceClass)}</span>,
        },
        {
          key: 'pubkey',
          header: t('access.pairing.pubkey'),
          width: 'minmax(0, 1fr)',
          cell: (req) => (
            <Tooltip content={req.pubkey}>
              <span className="remote-mono ellipsis">{shortKey(req.pubkey)}</span>
            </Tooltip>
          ),
        },
        {
          key: 'expires',
          header: t('access.pairing.expires'),
          sortable: true,
          width: 'minmax(0, 0.7fr)',
          cell: (req) => formatExpiry(req.expiresAt),
        },
        {
          key: 'user',
          header: t('access.pairing.assignUser'),
          width: 'minmax(0, 1.2fr)',
          cell: (req) => (
            <Select
              items={items}
              aria-label={t('access.pairing.assignUserFor', { device: req.deviceName })}
              value={userOf(req.id) || undefined}
              placeholder={t('access.pairing.noActiveUsers')}
              disabledReason={readOnly ? { text: t('access.readOnlyDb') } : activeUsers.length === 0 ? noUser : undefined}
              onChange={(v) => setChosen((s) => ({ ...s, [req.id]: v }))}
            />
          ),
        },
        {
          key: 'decide',
          header: t('access.actions'),
          width: 'max-content',
          cell: (req) => (
            <div className="access-actions">
              <TableButton
                primary
                action="approve"
                label={t('access.pairing.approve')}
                reason={reason ?? (userOf(req.id) ? undefined : noUser)}
                onPress={() => void approve(req)}
              />
              <TableButton
                danger
                action="reject"
                label={t('access.pairing.reject')}
                reason={reason}
                onPress={() => void run(req.id, () => rejectPairRequest(req.id))}
              />
            </div>
          ),
        },
      ]}
    />
  );
}

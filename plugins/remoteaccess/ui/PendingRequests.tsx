import { Check, Copy, RefreshCw, X } from 'lucide-react';
import type { MenuEntry } from '@workspace/ui/contextMenu';
import { confirmDialog } from '@workspace/ui/dialogState';
import { approvePairRequest, rejectPairRequest, type PendingPairRequest } from './accessApi';
import { t } from '@host/i18n';
import { copyWithFeedback, EmptyState, Tooltip, type CollectionTargets } from '@workspace/ui';
import { deviceClassLabel, formatExpiry, shortKey } from './labels';
import { AccessTable, confirmPairing, useTableChanges, namesOf, TableButton, useTableView } from './table';

export function PendingRequests({
  requests,
  readOnly,
  onError,
  onChanged,
}: {
  requests: readonly PendingPairRequest[];
  readOnly: boolean;
  onError(msg: string | undefined): void;
  onChanged(): void;
}) {
  const { reason, run } = useTableChanges('pairing:requests', onError, onChanged, readOnly && t('access.readOnlyDb'));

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

  const approveMany = (list: readonly PendingPairRequest[]) =>
    run(list, approvePairRequest, (signal) =>
      confirmPairing(
        list.map((r) => ({ device: r.deviceName, key: shortKey(r.pubkey) })),
        signal,
      ),
    );
  const rejectMany = (list: readonly PendingPairRequest[]) => {
    const n = list.length;
    return run(
      list,
      rejectPairRequest,
      n === 1
        ? undefined
        : (signal) =>
            confirmDialog(
              {
                title: t('access.pairing.rejectNTitle', { n }),
                message: t('access.pairing.rejectNMessage', { n, names: namesOf(list.map((r) => r.deviceName)) }),
                confirm: t('access.pairing.rejectNConfirm', { n }),
                danger: true,
              },
              signal,
            ),
    );
  };

  /** A request's menu; on one of several selected, the menu of them all. */
  const requestMenu = ({ items: list }: CollectionTargets<PendingPairRequest>): MenuEntry[] => {
    const many = list.length > 1;
    return [
      {
        label: list.length > 1 ? t('remote.pair.approveN', { n: list.length }) : t('remote.pair.approve'),
        icon: <Check />,
        disabled: !!reason,
        disabledReason: reason,
        run: () => void approveMany(list),
      },
      {
        label: many ? t('access.pairing.rejectN', { n: list.length }) : t('remote.pair.reject'),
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
        return (
          <>
            <TableButton
              primary
              label={list.length > 1 ? t('remote.pair.approveN', { n: list.length }) : t('remote.pair.approve')}
              reason={reason}
              onPress={() => void approveMany(list)}
            />
            <TableButton
              danger
              label={list.length > 1 ? t('access.pairing.rejectN', { n: list.length }) : t('remote.pair.reject')}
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
          key: 'decide',
          header: t('access.actions'),
          width: 'max-content',
          cell: (req) => (
            <div className="access-actions">
              <TableButton
                primary
                action="approve"
                label={t('remote.pair.approve')}
                reason={reason}
                onPress={() => void approveMany([req])}
              />
              <TableButton danger action="reject" label={t('remote.pair.reject')} reason={reason} onPress={() => void rejectMany([req])} />
            </div>
          ),
        },
      ]}
    />
  );
}

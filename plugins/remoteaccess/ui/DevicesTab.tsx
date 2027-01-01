// Settings › Remote Access › Devices (docs/features/46): the devices
// paired with the hub (GET /api/devices), whether each has a session open,
// and revocation, which disconnects it at once (DELETE /api/devices/:did);
import { useState } from 'react';
import { Copy, RefreshCw, Trash2 } from 'lucide-react';
import type { MenuEntry } from '@workspace/ui/contextMenu';
import { confirmDialog } from '@workspace/ui/dialogState';
import { t } from '@host/i18n';
import { copyWithFeedback, EmptyState, Tooltip, type CollectionTargets } from '@workspace/ui';
import { revokePairedDevice, type PairedDeviceInfo, type PairedDevicesSnapshot } from './devicesApi';
import { CopyValue } from './CopyButton';
import { deviceClassLabel, formatTime, shortKey } from './labels';
import { AccessTable, useTableChanges, namesOf, TableButton, useTableView } from './table';

const NO_DEVICES: readonly PairedDeviceInfo[] = [];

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
  const [revokeError, setRevokeError] = useState<string>();
  const online = new Set(devices?.online);
  const view = useTableView(
    'devices',
    devices?.devices ?? NO_DEVICES,
    { key: 'name', dir: 'asc' },
    (d) => [d.name, deviceClassLabel(d.deviceClass), d.pubkey].join(' '),
    {
      name: (d) => d.name,
      class: (d) => deviceClassLabel(d.deviceClass),
      // Online now first when the latest come first.
      lastSeen: (d) => (online.has(d.id) ? Number.MAX_SAFE_INTEGER : d.lastSeen),
    },
  );

  const readOnly = !!devices?.readOnly;

  const { reason, run } = useTableChanges('devices:revoke', setRevokeError, onChanged, readOnly && t('devices.readOnlyDb'));
  const revokeMany = (list: readonly PairedDeviceInfo[]) =>
    run(list, revokePairedDevice, (signal) => {
      const n = list.length;
      if (n === 1) {
        const d = list[0]!;
        return confirmDialog(
          {
            title: t('remote.devices.revokeTitle', { name: d.name }),
            message: t('remote.devices.revokeMessage', { name: d.name }),
            confirm: t('devices.revoke'),
            danger: true,
          },
          signal,
        );
      }
      return confirmDialog(
        {
          title: t('remote.devices.revokeNTitle', { n }),
          message: t('remote.devices.revokeNMessage', { n, names: namesOf(list.map((d) => d.name)) }),
          confirm: t('remote.devices.revokeNConfirm', { n }),
          danger: true,
        },
        signal,
      );
    });

  /** A device's menu: copy what names it, revoke it; on a device of
   * several selected, the same for all of them. */
  const deviceMenu = ({ items: list }: CollectionTargets<PairedDeviceInfo>): MenuEntry[] => {
    if (list.length > 1)
      return [
        {
          label: t('remote.devices.copyKeysN', { n: list.length }),
          icon: <Copy />,
          run: () => void copyWithFeedback(list.map((x) => x.pubkey).join('\n')),
        },
        'sep',
        {
          label: t('remote.devices.revokeN', { n: list.length }),
          icon: <Trash2 />,
          danger: true,
          disabled: !!reason,
          disabledReason: reason,
          run: () => void revokeMany(list),
        },
      ];
    const d = list[0]!;
    return [
      { label: t('remote.devices.copyName'), icon: <Copy />, run: () => void copyWithFeedback(d.name) },
      { label: t('remote.devices.copyKey'), run: () => void copyWithFeedback(d.pubkey) },
      { label: t('remote.devices.copyId'), run: () => void copyWithFeedback(d.id) },
      'sep',
      {
        label: t('remote.devices.revokeOne'),
        icon: <Trash2 />,
        danger: true,
        disabled: !!reason,
        disabledReason: reason,
        run: () => void revokeMany([d]),
      },
    ];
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
        <EmptyState>{t('devices.empty')}</EmptyState>
      ) : (
        <AccessTable<PairedDeviceInfo, 'name' | 'class' | 'lastSeen'>
          id="devices"
          label={t('devices.listTitle')}
          view={view}
          filterLabel={t('devices.filter')}
          getKey={(d) => d.id}
          textValue={(d) => d.name}
          onDelete={readOnly ? undefined : ({ items }) => void revokeMany(items)}
          rowMenu={deviceMenu}
          blankMenu={() => [{ label: t('ui.refresh'), icon: <RefreshCw />, run: onChanged }]}
          batchActions={({ items }) => (
            <TableButton
              danger
              icon={<Trash2 aria-hidden />}
              label={items.length > 1 ? t('remote.devices.revokeN', { n: items.length }) : t('remote.devices.revokeOne')}
              reason={reason}
              action="revoke"
              onPress={() => void revokeMany(items)}
            />
          )}
          columns={[
            {
              key: 'name',
              header: t('devices.col.name'),
              sortable: true,
              width: 'minmax(0, 1.4fr)',
              cell: (d) => {
                const on = online.has(d.id);
                const state = on ? t('remote.devices.online') : t('remote.devices.offline');
                return (
                  <span className="remote-device-name">
                    <Tooltip content={state}>
                      <span className={`remote-dot ${on ? 'on' : ''}`} role="img" data-online={on} aria-label={state} />
                    </Tooltip>
                    <span className="ellipsis">{d.name}</span>
                  </span>
                );
              },
            },
            {
              key: 'class',
              header: t('devices.col.class'),
              sortable: true,
              width: 'minmax(0, 0.8fr)',
              cell: (d) => deviceClassLabel(d.deviceClass),
            },
            {
              key: 'pubkey',
              header: t('devices.col.pubkey'),
              width: 'minmax(0, 1.2fr)',
              cell: (d) => (
                <Tooltip content={d.pubkey}>
                  <span className="remote-mono ellipsis">{shortKey(d.pubkey)}</span>
                </Tooltip>
              ),
            },
            {
              key: 'lastSeen',
              header: t('devices.col.lastSeen'),
              sortable: true,
              width: 'minmax(0, 1.2fr)',
              cell: (d) => <span className="ellipsis">{online.has(d.id) ? t('remote.devices.now') : formatTime(d.lastSeen)}</span>,
            },
          ]}
        />
      )}
    </div>
  );
}

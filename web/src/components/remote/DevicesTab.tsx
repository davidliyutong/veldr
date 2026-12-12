// Settings › Remote Access › Devices (docs/features/46): the devices
// paired with the hub (GET /api/devices), whether each has a session open,
// and revocation, which disconnects it at once (DELETE /api/devices/:did);
// the hub's own key, which the devices pinned. The list is the kit's Table
// (table.tsx): it filters and sorts by its columns, a device's user is
// named as the access list names them, and a row's menu, the selection bar
// and Delete revoke one or several after one question that names them.
import { useState } from 'react';
import { Copy, RefreshCw, Trash2 } from 'lucide-react';
import { accessErrorText, type AccessUser } from '../../accessApi';
import type { MenuEntry } from '../../contextMenu';
import { confirmDialog } from '../../dialog';
import { t } from '../../i18n';
import { copyWithFeedback, EmptyState, Tooltip, type CollectionTargets } from '../../ui';
import { revokePairedDevice, type PairedDeviceInfo, type PairedDevicesSnapshot } from '../hubs/devicesApi';
import { CopyValue } from './CopyButton';
import { showUser } from './UsersAccess';
import { deviceClassLabel, formatTime, shortKey, userName } from './labels';
import { AccessTable, changeReason, eachAccess, namesOf, TableButton, useTableView } from './table';

const NO_DEVICES: readonly PairedDeviceInfo[] = [];

export function DevicesTab({
  devices,
  users = [],
  fingerprint,
  error,
  onChanged,
}: {
  devices: PairedDevicesSnapshot | undefined;
  /** The hub's users (the access snapshot), which name the devices' users. */
  users?: readonly AccessUser[];
  /** The hub key's fingerprint (RemoteStatus), when known. */
  fingerprint?: string;
  error?: string;
  onChanged(): void;
}) {
  const [busy, setBusy] = useState<string>();
  const [revokeError, setRevokeError] = useState<string>();
  const online = new Set(devices?.online ?? []);
  const view = useTableView(
    'devices',
    devices?.devices ?? NO_DEVICES,
    { key: 'name', dir: 'asc' },
    (d) => [d.name, userName(d.user, users), d.user, deviceClassLabel(d.deviceClass), d.pubkey].join(' '),
    {
      name: (d) => d.name,
      user: (d) => userName(d.user, users),
      class: (d) => deviceClassLabel(d.deviceClass),
      // Online now first when the latest come first.
      lastSeen: (d) => (online.has(d.id) ? Number.MAX_SAFE_INTEGER : d.lastSeen),
    },
  );

  const readOnly = !!devices?.readOnly;
  const reason = changeReason(readOnly && t('devices.readOnlyDb'), busy !== undefined);

  /** Revokes several devices after one question that names them and their
   * users: each is disconnected at once and must pair again. */
  const revokeMany = async (list: readonly PairedDeviceInfo[]) => {
    if (busy || readOnly || !list.length) return;
    if (list.length === 1) return revoke(list[0]!);
    const n = list.length;
    const ok = await confirmDialog({
      title: t('remote.devices.revokeNTitle', { n }),
      message: t('remote.devices.revokeNMessage', { n, names: namesOf(list.map((d) => `${d.name} (${userName(d.user, users)})`)) }),
      confirm: t('remote.devices.revokeNConfirm', { n }),
      danger: true,
    });
    if (!ok) return;
    setBusy('*');
    await eachAccess(list, (d) => revokePairedDevice(d.id), { onError: setRevokeError, onChanged });
    setBusy(undefined);
  };

  const revoke = async (d: PairedDeviceInfo) => {
    if (busy) return;
    const ok = await confirmDialog({
      title: t('remote.devices.revokeTitle', { name: d.name }),
      message: t('remote.devices.revokeMessage', { name: d.name, user: userName(d.user, users) }),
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
        run: () => void revoke(d),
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
        <AccessTable<PairedDeviceInfo, 'name' | 'user' | 'class' | 'lastSeen'>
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
              key: 'user',
              header: t('devices.col.user'),
              sortable: true,
              width: 'minmax(0, 1.2fr)',
              cell: (d) => (
                <div className="access-who">
                  {/* Its user, on the Users tab. */}
                  <button type="button" className="link access-who-name" onClick={() => showUser(d.user)}>
                    {userName(d.user, users)}
                  </button>
                  {userName(d.user, users) !== d.user && <span className="muted small remote-mono">{d.user}</span>}
                </div>
              ),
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

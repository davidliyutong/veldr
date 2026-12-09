// Settings › Remote Access › Devices (docs/features/46): the devices
// paired with the hub (GET /api/devices), whether each has a session open,
// and revocation, which disconnects it at once (DELETE /api/devices/:did);
// the hub's own key, which the devices pinned. The list filters and sorts
// by its columns; a device's user is named as the access list names them.
// Devices are selected together (table.tsx): the bar and a row's menu
// revoke several after one question that names them.
import { useMemo, useState } from 'react';
import { Copy, Trash2 } from 'lucide-react';
import { accessErrorText, type AccessUser } from '../../accessApi';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { confirmDialog } from '../../dialog';
import { t } from '../../i18n';
import { copyWithFeedback, useSelection } from '../../ui';
import { revokePairedDevice, type PairedDeviceInfo, type PairedDevicesSnapshot } from '../hubs/devicesApi';
import { CopyValue } from './CopyButton';
import { showUser } from './UsersAccess';
import { deviceClassLabel, formatTime, shortKey, userName } from './labels';
import { eachAccess, namesOf, NoMatch, SelectableTable, selectableRow, SortHeader, TableFilter, useTableView } from './table';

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
  const shownKey = view.shown.map((d) => d.id).join('\n');
  const ids = useMemo(() => (shownKey ? shownKey.split('\n') : []), [shownKey]);
  const devicesOf = (picked: readonly string[]) => view.shown.filter((d) => picked.includes(d.id));
  const sel = useSelection({
    ids,
    selectOnClick: true,
    onDelete: readOnly ? undefined : (picked) => void revokeMany(devicesOf(picked)),
  });

  /** Revokes several devices after one question that names them and their
   * users: each is disconnected at once and must pair again. */
  const revokeMany = async (list: PairedDeviceInfo[]) => {
    if (busy || !list.length) return;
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
    sel.clear();
  };

  /** A device's menu: copy what names it, revoke it; on a device of
   * several selected, the same for all of them. */
  const deviceMenu = (d: PairedDeviceInfo): MenuEntry[] => {
    const picked = sel.menu(d.id);
    if (picked.length > 1) {
      const list = devicesOf(picked);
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
          disabled: readOnly,
          run: () => void revokeMany(list),
        },
      ];
    }
    return [
      { label: t('remote.devices.copyName'), icon: <Copy />, run: () => void copyWithFeedback(d.name) },
      { label: t('remote.devices.copyKey'), run: () => void copyWithFeedback(d.pubkey) },
      { label: t('remote.devices.copyId'), run: () => void copyWithFeedback(d.id) },
      'sep',
      { label: t('remote.devices.revokeOne'), icon: <Trash2 />, danger: true, disabled: readOnly, run: () => void revoke(d) },
    ];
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
        <>
          <TableFilter
            query={view.query}
            onQuery={view.setQuery}
            label={t('devices.filter')}
            shown={view.shown.length}
            total={devices.devices.length}
          />
          {view.shown.length === 0 ? (
            <NoMatch query={view.query} />
          ) : (
            <SelectableTable
              sel={sel}
              actions={
                !readOnly && (
                  <button
                    type="button"
                    className="sm danger"
                    disabled={busy !== undefined}
                    onClick={() => void revokeMany(devicesOf(sel.selected))}
                  >
                    <Trash2 aria-hidden /> {t('remote.devices.revokeN', { n: sel.count })}
                  </button>
                )
              }
            >
              <table className="access-table" data-table="devices" role="grid" aria-multiselectable>
                <thead>
                  <tr>
                    <SortHeader column="name" label={t('devices.col.name')} sort={view.sort} onSort={view.toggle} />
                    <SortHeader column="user" label={t('devices.col.user')} sort={view.sort} onSort={view.toggle} />
                    <SortHeader column="class" label={t('devices.col.class')} sort={view.sort} onSort={view.toggle} />
                    <th>{t('devices.col.pubkey')}</th>
                    <SortHeader column="lastSeen" label={t('devices.col.lastSeen')} sort={view.sort} onSort={view.toggle} />
                    <th>{t('access.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {view.shown.map((d) => {
                    const on = online.has(d.id);
                    return (
                      <tr key={d.id} data-device-id={d.id} {...selectableRow(sel, d.id)} onContextMenu={(e) => openMenu(e, deviceMenu(d))}>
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
                        <td>
                          <div className="access-who">
                            {/* Its user, on the Users tab. */}
                            <button type="button" className="link access-who-name" onClick={() => showUser(d.user)}>
                              {userName(d.user, users)}
                            </button>
                            {userName(d.user, users) !== d.user && <span className="muted small remote-mono">{d.user}</span>}
                          </div>
                        </td>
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
            </SelectableTable>
          )}
        </>
      )}
    </div>
  );
}

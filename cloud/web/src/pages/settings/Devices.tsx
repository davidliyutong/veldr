// The desktop apps and phones paired through this account. A device is
// revoked (it must pair again to reach a Hub), which cannot be undone, so it
// asks; its key can be copied to compare with what the device shows.
import { useCallback, useMemo, useState } from 'react';
import { Copy, ShieldOff } from 'lucide-react';
import { copyWithFeedback } from '../../../../../web/src/ui/toast.ts';
import { api, type CloudDevice } from '../../api/index.ts';
import { ConfirmDialog, type ConfirmRequest } from '../../components/dialogs.tsx';
import { RefreshAction } from '../../components/fields.tsx';
import { FilterField, matchesFilter } from '../../components/Filter.tsx';
import { Page } from '../../components/Page.tsx';
import { Rows, StatusText } from '../../components/Rows.tsx';
import { useI18n, type MessageKey } from '../../i18n/index.tsx';
import type { Command, CommandEntry } from '../../lib/commands.tsx';
import { formatRelative, shortenKey } from '../../lib/format.ts';
import { useResource } from '../../lib/resource.ts';
import { notify } from '../../lib/toast.tsx';

export function DevicesPage() {
  const { t, locale, errMsg } = useI18n();
  const devices = useResource(useCallback(() => api.devices.list().then((r) => r.devices), []));
  const [filter, setFilter] = useState('');
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);

  const classLabel = (d: CloudDevice) => {
    const key = `deviceClass.${d.deviceClass}` as MessageKey;
    return key === 'deviceClass.mobile' || key === 'deviceClass.desktop' ? t(key) : d.deviceClass;
  };
  const stateLabel = (d: CloudDevice) => t(d.revokedAt != null ? 'status.revoked' : 'status.active');
  const shown = useMemo(
    () => devices.data?.filter((d) => matchesFilter(`${d.name} ${classLabel(d)}`, filter)) ?? null,
    // classLabel follows the language.
    [devices.data, filter, locale],
  );

  const revokeCommand = (d: CloudDevice): Command => ({
    id: 'revoke',
    label: t('devices.revokeMenu'),
    icon: <ShieldOff aria-hidden />,
    danger: true,
    disabledReason: d.revokedAt != null ? { text: t('devices.revokedReason') } : undefined,
    run: () =>
      setConfirm({
        title: t('devices.revokeTitle', { name: d.name }),
        message: t('devices.revokeDesc'),
        confirm: t('devices.revoke'),
        run: async () => {
          await api.devices.revoke(d.id);
          notify.success(t('devices.revokedToast'));
          await devices.reload();
        },
      }),
  });
  const commands = (d: CloudDevice): CommandEntry[] => [
    { id: 'copy-key', label: t('devices.copyKey'), icon: <Copy aria-hidden />, run: () => copyWithFeedback(d.pubkey) },
    'sep',
    revokeCommand(d),
  ];

  const refresh = <RefreshAction busy={devices.loading} onPress={() => void devices.reload()} />;
  return (
    <Page title={t('nav.devices')} description={t('devices.desc')} actions={refresh}>
      <div className="portal-toolbar">
        <FilterField value={filter} onChange={setFilter} label={t('devices.filter')} />
      </div>
      <Rows<CloudDevice>
        label={t('nav.devices')}
        items={shown}
        loading={devices.loading}
        error={devices.error != null ? errMsg(devices.error) : null}
        onRetry={() => void devices.reload()}
        empty={filter ? t('common.noMatch') : t('devices.empty')}
        getKey={(d) => d.id}
        title={(d) => d.name}
        meta={(d) => [stateLabel(d), classLabel(d), formatRelative(d.lastSeenAt, locale)].join(' · ')}
        status={(d) => ({ status: d.revokedAt != null ? 'off' : 'ready', label: stateLabel(d) })}
        defaultSort={{ column: 'lastSeen', direction: 'descending' }}
        columns={[
          {
            key: 'name',
            header: t('devices.device'),
            width: 'minmax(0, 2fr)',
            compare: (a, b) => a.name.localeCompare(b.name),
            cell: (d) => (
              <span className="portal-cell-name">
                <span className="ellipsis">{d.name}</span>
                <span className="portal-muted">· {classLabel(d)}</span>
              </span>
            ),
          },
          {
            key: 'status',
            header: t('common.status'),
            compare: (a, b) => stateLabel(a).localeCompare(stateLabel(b)),
            cell: (d) => <StatusText status={d.revokedAt != null ? 'off' : 'ready'}>{stateLabel(d)}</StatusText>,
          },
          {
            key: 'key',
            header: t('devices.pubkey'),
            cell: (d) => <span className="mono portal-muted ellipsis">{shortenKey(d.pubkey)}</span>,
          },
          {
            key: 'lastSeen',
            header: t('devices.lastSeen'),
            compare: (a, b) => (a.lastSeenAt ?? 0) - (b.lastSeenAt ?? 0),
            cell: (d) => <span className="portal-muted">{formatRelative(d.lastSeenAt, locale)}</span>,
          },
        ]}
        commands={commands}
        primary={(d) => (d.revokedAt != null ? undefined : { ...revokeCommand(d), label: t('devices.revoke') })}
      />
      <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />
    </Page>
  );
}

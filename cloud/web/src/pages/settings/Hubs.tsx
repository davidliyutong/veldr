// The Hubs signed in to this Cloud with the account. Publishing makes a Hub
// one the account's paired clients find; it is taken back by unpublishing,
// so it runs at once. A Hub's id and key can be copied.
import { useCallback, useMemo, useState } from 'react';
import { Copy, Eye, EyeOff, ShieldOff } from 'lucide-react';
import { Badge } from '@workspace/ui/Badge';
import { copyWithFeedback } from '@workspace/ui/toast';
import { api, type CloudHub } from '../../api/index.ts';
import { ConfirmDialog, type ConfirmRequest } from '../../components/dialogs.tsx';
import { RefreshAction } from '../../components/fields.tsx';
import { FilterField, matchesFilter } from '../../components/Filter.tsx';
import { Page } from '../../components/Page.tsx';
import { Rows, StatusText } from '../../components/Rows.tsx';
import { useI18n } from '../../i18n/index.tsx';
import type { Command, CommandEntry } from '../../lib/commands.tsx';
import { formatRelative, shortenKey } from '../../lib/format.ts';
import { useResource } from '../../lib/resource.ts';
import { notify } from '../../lib/toast.tsx';

export function HubsPage() {
  const { t, locale, errMsg } = useI18n();
  const hubs = useResource(useCallback(() => api.hubs.list().then((r) => r.hubs), []));
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  const shown = useMemo(() => hubs.data?.filter((h) => matchesFilter(`${h.name} ${h.hubId}`, filter)) ?? null, [hubs.data, filter]);
  const onlineLabel = (h: CloudHub) => t(h.online ? 'ui.status.online' : 'ui.status.offline');
  const publishedLabel = (h: CloudHub) => t(h.published ? 'status.published' : 'status.private');

  const togglePublish = async (hub: CloudHub) => {
    setBusy(hub.hubId);
    try {
      const next = !hub.published;
      const res = await api.hubs.setPublished(hub.hubId, next);
      hubs.set((prev) => (prev ? prev.map((h) => (h.hubId === hub.hubId ? { ...h, ...res.hub } : h)) : prev));
      notify.success(t(next ? 'hubs.publishedToast' : 'hubs.unpublishedToast', { name: hub.name }));
    } catch (err) {
      notify.error(errMsg(err));
    } finally {
      setBusy(null);
    }
  };

  const publishCommand = (h: CloudHub): Command => ({
    id: h.published ? 'unpublish' : 'publish',
    label: t(h.published ? 'hubs.unpublish' : 'hubs.publish'),
    icon: h.published ? <EyeOff aria-hidden /> : <Eye aria-hidden />,
    detail: t(h.published ? 'hubs.unpublishDetail' : 'hubs.publishDetail'),
    disabledReason: busy === h.hubId ? 'running' : undefined,
    run: () => togglePublish(h),
  });
  const unregisterCommand = (hub: CloudHub, id: string): Command => ({
    id: 'unregister',
    label: t('hubs.unregister'),
    icon: <ShieldOff aria-hidden />,
    danger: true,
    disabledReason: busy === hub.hubId ? 'running' : undefined,
    run: () =>
      setConfirm({
        title: t('hubs.unregisterTitle', { name: hub.name }),
        message: t('hubs.unregisterDetail'),
        confirm: t('hubs.unregister'),
        run: async () => {
          await api.hubs.unregister(hub.hubId, id);
          notify.success(t('hubs.unregistered'));
          await hubs.reload();
        },
      }),
  });
  const commands = (h: CloudHub): CommandEntry[] => [
    publishCommand(h),
    ...(h.registrationId ? [unregisterCommand(h, h.registrationId)] : []),
    'sep',
    { id: 'copy-id', label: t('hubs.copyId'), icon: <Copy aria-hidden />, run: () => copyWithFeedback(h.hubId) },
    { id: 'copy-key', label: t('hubs.copyKey'), icon: <Copy aria-hidden />, run: () => copyWithFeedback(h.hubPubkey) },
  ];

  const refresh = <RefreshAction busy={hubs.loading} onPress={() => void hubs.reload()} />;
  return (
    <Page title={t('nav.hubs')} description={t('hubs.desc')} actions={refresh}>
      <div className="portal-toolbar">
        <FilterField value={filter} onChange={setFilter} label={t('hubs.filter')} />
      </div>
      <Rows<CloudHub>
        label={t('nav.hubs')}
        items={shown}
        loading={hubs.loading}
        error={hubs.error != null ? errMsg(hubs.error) : null}
        onRetry={() => void hubs.reload()}
        empty={filter ? t('common.noMatch') : t('hubs.empty')}
        getKey={(h) => h.hubId}
        title={(h) => h.name}
        meta={(h) => [onlineLabel(h), publishedLabel(h), h.version, formatRelative(h.lastSeenAt, locale)].filter(Boolean).join(' · ')}
        status={(h) => ({ status: h.online ? 'running' : 'offline', label: onlineLabel(h) })}
        defaultSort={{ column: 'name', direction: 'ascending' }}
        columns={[
          {
            key: 'name',
            header: t('hubs.hub'),
            width: 'minmax(0, 2fr)',
            compare: (a, b) => a.name.localeCompare(b.name),
            cell: (h) => (
              <span className="portal-cell-stack">
                <span className="ellipsis">{h.name}</span>
                <span className="mono portal-muted ellipsis">{h.hubId}</span>
              </span>
            ),
          },
          {
            key: 'status',
            header: t('common.status'),
            compare: (a, b) => Number(b.online) - Number(a.online),
            cell: (h) => (
              <span className="portal-badges">
                <StatusText status={h.online ? 'running' : 'offline'}>{onlineLabel(h)}</StatusText>
                <Badge tone={h.published ? 'accent' : 'neutral'}>{publishedLabel(h)}</Badge>
              </span>
            ),
          },
          {
            key: 'key',
            header: t('hubs.hubKey'),
            cell: (h) => <span className="mono portal-muted ellipsis">{shortenKey(h.hubPubkey)}</span>,
          },
          {
            key: 'version',
            header: t('hubs.version'),
            compare: (a, b) => (a.version ?? '').localeCompare(b.version ?? '', undefined, { numeric: true }),
            cell: (h) => <span className="mono portal-muted">{h.version || '—'}</span>,
          },
          {
            key: 'lastSeen',
            header: t('hubs.lastSeen'),
            compare: (a, b) => (a.lastSeenAt ?? 0) - (b.lastSeenAt ?? 0),
            cell: (h) => <span className="portal-muted">{formatRelative(h.lastSeenAt, locale)}</span>,
          },
        ]}
        commands={commands}
        primary={publishCommand}
      />
      <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />
    </Page>
  );
}

// Settings › Paired Hubs (desktop app only, docs/features/46-remote-mode.md):
// the hubs this app has paired with and this computer's own, each with its
// connection, whether it may notify in the background, and a way to switch
// this window to it, connect it again or remove it (after a confirmation:
// pairing again needs a new code an administrator approves), also from its
// menu, which copies its address too; a request the shell refuses says so.
// A hub is paired from the hub switcher, where this page points.
import { useCallback, useEffect, useState } from 'react';
import { Copy, RefreshCw, Trash2 } from 'lucide-react';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { confirmDialog } from '../../dialog';
import { host, hostCaps } from '../../host';
import type { HubListSnapshot, PairedHubSummary } from '../../host/contract';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import { Badge, copyWithFeedback, EmptyState, List, ListRow, LoadingState, StatusBadge, StatusDot, Switch } from '../../ui';
import type { CorePageProps } from '../settings/pages';
import { addressSummary, applyHubStatusEvent, hubStatus, stateLabel } from './HubSwitcher';

export const HUBS_PAGE = 'hubs';

export function HubsPage({ viewOnly }: CorePageProps) {
  const [snap, setSnap] = useState<HubListSnapshot | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    try {
      setSnap(await host().hubs.list());
    } catch {
      // The last list stays when the shell does not answer.
    }
  }, []);
  useEffect(() => {
    if (!hostCaps().hubs) return;
    void refresh();
    return host().hubs.onStatus((ev) => setSnap((prev) => (prev ? applyHubStatusEvent(prev, ev) : prev)));
  }, [refresh]);

  /** Runs a request of the shell's for hub `id`; a refusal (false) or an
   * error says what could not be done (`failed`), never silently. */
  const run = async (id: string, fn: () => Promise<unknown>, failed: string) => {
    if (busy) return;
    setBusy(id);
    try {
      const ok = await fn().catch(() => false);
      if (ok === false) useStore.getState().toast(failed, undefined, undefined, 'error');
      await refresh();
    } finally {
      setBusy(null);
    }
  };
  const hubName = (hub: PairedHubSummary) => hub.name || hub.id;
  const switchTo = (id: string, name: string) => run(id, () => host().hubs.switchWindowHub(id), t('hubs.failed.switch', { hub: name }));
  const reconnect = (hub: PairedHubSummary) =>
    run(hub.id, () => host().hubs.reconnect(hub.id), t('hubs.failed.reconnect', { hub: hubName(hub) }));
  const notify = (hub: PairedHubSummary, on: boolean) =>
    run(hub.id, () => host().hubs.setNotifications(hub.id, on), t('hubs.failed.notifications', { hub: hubName(hub) }));
  const remove = async (hub: PairedHubSummary) => {
    const name = hub.name || hub.id;
    if (
      !(await confirmDialog({
        title: t('hubs.removeTitle', { hub: name }),
        message: t('hubs.removeMessage'),
        confirm: t('hubs.remove'),
        danger: true,
      }))
    )
      return;
    await run(hub.id, () => host().hubs.remove(hub.id), t('hubs.failed.remove', { hub: name }));
  };

  const active = snap?.activeHubId ?? 'local';
  /** A paired hub's menu: what its row offers, and its address to copy. */
  const hubMenu = (hub: PairedHubSummary, unsupported: boolean): MenuEntry[] => [
    ...(!unsupported && active !== hub.id && hub.state === 'connected'
      ? [{ label: t('hubs.page.switch'), disabled: !!busy, run: () => void switchTo(hub.id, hubName(hub)) }]
      : []),
    ...(!unsupported && hub.state !== 'connected'
      ? [{ label: t('hubs.retry'), icon: <RefreshCw />, disabled: !!busy, run: () => void reconnect(hub) }]
      : []),
    ...(!unsupported
      ? [
          {
            label: t(hub.notifications ? 'hubs.page.notificationsOff' : 'hubs.page.notificationsOn'),
            disabled: viewOnly || !!busy,
            run: () => void notify(hub, !hub.notifications),
          },
        ]
      : []),
    { label: t('hubs.page.copyAddress'), icon: <Copy />, run: () => void copyWithFeedback(addressSummary(hub.address)) },
    'sep',
    { label: t('hubs.remove'), icon: <Trash2 />, danger: true, disabled: viewOnly || !!busy, run: () => void remove(hub) },
  ];
  return (
    <div className="settings-section" data-hubs-page="">
      <h2 className="settings-page-title">{t('settings.section.hubs')}</h2>
      <p className="settings-note">{t('hubs.page.intro')}</p>
      {!snap ? (
        <LoadingState />
      ) : (
        <List label={t('settings.section.hubs')}>
          <ListRow
            data-hub-id="local"
            icon={<StatusDot status="running" />}
            title={t('hubs.local')}
            meta={t('hubs.localDescription')}
            badge={active === 'local' ? <Badge tone="accent">{t('hubs.active')}</Badge> : undefined}
            selected={active === 'local'}
            actions={
              active !== 'local' && (
                <button type="button" className="sm" disabled={!!busy} onClick={() => void switchTo('local', t('hubs.local'))}>
                  {t('hubs.page.switch')}
                </button>
              )
            }
          />
          {snap.hubs.map((hub) => {
            const unsupported = !hub.supportedAddress;
            return (
              <ListRow
                key={hub.id}
                data-hub-id={hub.id}
                icon={<StatusDot status={hubStatus(hub.state)} />}
                title={hub.name || hub.id}
                meta={[addressSummary(hub.address), hub.build].filter(Boolean).join(' · ')}
                selected={active === hub.id}
                onContextMenu={(e) => openMenu(e, hubMenu(hub, unsupported))}
                badge={
                  <>
                    {active === hub.id && <Badge tone="accent">{t('hubs.active')}</Badge>}
                    {unsupported ? (
                      <Badge tone="warning">{t('hubs.updateDesktopApp')}</Badge>
                    ) : (
                      <StatusBadge status={hubStatus(hub.state)}>{stateLabel(hub.state)}</StatusBadge>
                    )}
                  </>
                }
                actions={
                  <>
                    {!unsupported && (
                      <Switch
                        checked={hub.notifications}
                        disabled={viewOnly || !!busy}
                        title={t('hubs.notificationsToggle')}
                        aria-label={t('hubs.page.notifications', { hub: hub.name || hub.id })}
                        onChange={(on) => void notify(hub, on)}
                      />
                    )}
                    {!unsupported && active !== hub.id && hub.state === 'connected' && (
                      <button type="button" className="sm" disabled={!!busy} onClick={() => void switchTo(hub.id, hubName(hub))}>
                        {t('hubs.page.switch')}
                      </button>
                    )}
                    {!unsupported && hub.state !== 'connected' && (
                      <button type="button" className="sm" disabled={!!busy} onClick={() => void reconnect(hub)}>
                        <RefreshCw aria-hidden /> {t('hubs.retry')}
                      </button>
                    )}
                    <button
                      type="button"
                      className="sm danger"
                      disabled={viewOnly || !!busy}
                      aria-label={t('hubs.page.remove', { hub: hub.name || hub.id })}
                      onClick={() => void remove(hub)}
                    >
                      <Trash2 aria-hidden /> {t('hubs.remove')}
                    </button>
                  </>
                }
              />
            );
          })}
        </List>
      )}
      {snap && snap.hubs.length === 0 && <EmptyState>{t('hubs.empty')}</EmptyState>}
    </div>
  );
}

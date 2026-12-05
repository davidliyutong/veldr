// Settings › Paired Hubs (desktop app only, docs/features/46-remote-mode.md):
// the hubs this app has paired with and this computer's own, each with its
// connection, whether it may notify in the background, and a way to switch
// this window to it, connect it again or remove it (after a confirmation:
// pairing again needs a new code an administrator approves). A hub is
// paired from the hub switcher, where this page points.
import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, Trash2 } from 'lucide-react';
import { confirmDialog } from '../../dialog';
import { host, hostCaps } from '../../host';
import type { HubListSnapshot, PairedHubSummary } from '../../host/contract';
import { t } from '../../i18n';
import { Badge, EmptyState, List, ListRow, LoadingState, StatusBadge, StatusDot, Switch } from '../../ui';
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

  const run = async (id: string, fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(id);
    try {
      await fn();
      await refresh();
    } finally {
      setBusy(null);
    }
  };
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
    await run(hub.id, () => host().hubs.remove(hub.id));
  };

  const active = snap?.activeHubId ?? 'local';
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
                <button
                  type="button"
                  className="sm"
                  disabled={!!busy}
                  onClick={() => void run('local', () => host().hubs.switchWindowHub('local'))}
                >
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
                        onChange={(on) => void run(hub.id, () => host().hubs.setNotifications(hub.id, on))}
                      />
                    )}
                    {!unsupported && active !== hub.id && hub.state === 'connected' && (
                      <button
                        type="button"
                        className="sm"
                        disabled={!!busy}
                        onClick={() => void run(hub.id, () => host().hubs.switchWindowHub(hub.id))}
                      >
                        {t('hubs.page.switch')}
                      </button>
                    )}
                    {!unsupported && hub.state !== 'connected' && (
                      <button
                        type="button"
                        className="sm"
                        disabled={!!busy}
                        onClick={() => void run(hub.id, () => host().hubs.reconnect(hub.id))}
                      >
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

// Settings › Paired Hubs (desktop app only, docs/features/46-remote-mode.md):
// the hubs this app has paired with and this computer's own, in the kit's
// List. Each row shows its connection and keeps on it its background
// notifications and its one next step (switch this window to it, or
// connect it again); its menu (a right click, its "⋯", a long press) has
// them too, copies its address and removes it (after a confirmation:
// pairing again needs a new code an administrator approves); a request the
// shell refuses says so. A hub is paired from the hub switcher, where this
// page points.
import { useCallback, useEffect, useState } from 'react';
import { ArrowRightLeft, Copy, RefreshCw, Trash2 } from 'lucide-react';
import type { MenuEntry } from '../../contextMenu';
import { confirmDialog } from '../../dialog';
import { host, hostCaps } from '../../host';
import type { HubListSnapshot, PairedHubSummary } from '../../host/contract';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import {
  Badge,
  copyWithFeedback,
  disabledTriggerProps,
  EmptyState,
  List,
  LoadingState,
  RowContent,
  StatusBadge,
  StatusDot,
  Switch,
  Tooltip,
  type DisabledReason,
} from '../../ui';
import type { CorePageProps } from '../settings/pages';
import { addressSummary, applyHubStatusEvent, hubStatus, stateLabel } from './HubSwitcher';

export const HUBS_PAGE = 'hubs';

/** The key of this computer's own hub among the rows. */
const LOCAL = 'local';

/** A row of the page: this computer's hub, or one paired. */
type HubRow = { id: typeof LOCAL; hub?: undefined } | { id: string; hub: PairedHubSummary };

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

  const active = snap?.activeHubId ?? LOCAL;
  // Why nothing can be asked of the shell now: another request runs; why
  // a change of the user's is refused: view only.
  const running: DisabledReason | undefined = busy ? 'running' : undefined;
  const changeWhy: DisabledReason | undefined = viewOnly ? 'viewOnly' : running;

  /** The row's next step: switch this window to a hub that is connected,
   * connect one that is not again; none for the hub shown. */
  const next = (row: HubRow): { label: string; icon: typeof RefreshCw; run(): void } | undefined => {
    if (!row.hub)
      return active === LOCAL
        ? undefined
        : { label: t('hubs.page.switch'), icon: ArrowRightLeft, run: () => void switchTo(LOCAL, t('hubs.local')) };
    const hub = row.hub;
    if (!hub.supportedAddress) return undefined;
    if (hub.state !== 'connected') return { label: t('hubs.retry'), icon: RefreshCw, run: () => void reconnect(hub) };
    if (active !== hub.id) return { label: t('hubs.page.switch'), icon: ArrowRightLeft, run: () => void switchTo(hub.id, hubName(hub)) };
    return undefined;
  };

  /** A hub's menu: its next step, its notifications, its address to copy,
   * and Remove. */
  const hubMenu = (row: HubRow): MenuEntry[] => {
    const step = next(row);
    const first: MenuEntry[] = step
      ? [{ label: step.label, icon: <step.icon />, disabled: !!running, disabledReason: running, run: step.run }]
      : [];
    const hub = row.hub;
    if (!hub) return first;
    return [
      ...first,
      ...(hub.supportedAddress
        ? [
            {
              label: t(hub.notifications ? 'hubs.page.notificationsOff' : 'hubs.page.notificationsOn'),
              disabled: !!changeWhy,
              disabledReason: changeWhy,
              run: () => void notify(hub, !hub.notifications),
            },
          ]
        : []),
      { label: t('hubs.page.copyAddress'), icon: <Copy />, run: () => void copyWithFeedback(addressSummary(hub.address)) },
      'sep',
      {
        label: t('hubs.remove'),
        icon: <Trash2 />,
        danger: true,
        disabled: !!changeWhy,
        disabledReason: changeWhy,
        run: () => void remove(hub),
      },
    ];
  };

  const rows: HubRow[] = snap ? [{ id: LOCAL }, ...snap.hubs.map((hub) => ({ id: hub.id, hub }))] : [];
  return (
    <div className="settings-section" data-hubs-page="">
      <h2 className="settings-page-title">{t('settings.section.hubs')}</h2>
      <p className="settings-note">{t('hubs.page.intro')}</p>
      {!snap ? (
        <LoadingState />
      ) : (
        <List<HubRow>
          label={t('settings.section.hubs')}
          items={rows}
          getKey={(r) => r.id}
          textValue={(r) => (r.hub ? hubName(r.hub) : t('hubs.local'))}
          currentKey={active}
          rowMenu={({ items }) => hubMenu(items[0]!)}
          blankMenu={() => [{ label: t('ui.refresh'), icon: <RefreshCw />, run: () => void refresh() }]}
          renderRow={(row) => {
            const hub = row.hub;
            if (!hub)
              return (
                <RowContent
                  icon={<StatusDot status="running" />}
                  title={t('hubs.local')}
                  meta={t('hubs.localDescription')}
                  badge={active === LOCAL ? <Badge tone="accent">{t('hubs.active')}</Badge> : undefined}
                />
              );
            return (
              <RowContent
                icon={<StatusDot status={hubStatus(hub.state)} />}
                title={hubName(hub)}
                meta={[addressSummary(hub.address), hub.build].filter(Boolean).join(' · ')}
                badge={
                  <>
                    {active === hub.id && <Badge tone="accent">{t('hubs.active')}</Badge>}
                    {hub.supportedAddress ? (
                      <StatusBadge status={hubStatus(hub.state)}>{stateLabel(hub.state)}</StatusBadge>
                    ) : (
                      <Badge tone="warning">{t('hubs.updateDesktopApp')}</Badge>
                    )}
                  </>
                }
              />
            );
          }}
          rowActions={(row) => {
            const step = next(row);
            const hub = row.hub;
            return (
              <>
                {hub?.supportedAddress && (
                  <Switch
                    checked={hub.notifications}
                    disabledReason={changeWhy}
                    title={t('hubs.notificationsToggle')}
                    aria-label={t('hubs.page.notifications', { hub: hubName(hub) })}
                    onChange={(on) => void notify(hub, on)}
                  />
                )}
                {step && (
                  <Tooltip disabledReason={running}>
                    <button type="button" className="sm" data-action="next" onClick={step.run} {...disabledTriggerProps(running)}>
                      {step.label}
                    </button>
                  </Tooltip>
                )}
              </>
            );
          }}
        />
      )}
      {snap && snap.hubs.length === 0 && <EmptyState>{t('hubs.empty')}</EmptyState>}
    </div>
  );
}

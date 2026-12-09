// Remote Hub disconnect / error banner with Retry, Switch to Local and SSH
// stderr display; a state retrying cannot fix (revoked, a key that changed,
// an update needed) points to Paired Hubs, where the hub is removed or
// paired again. A request the shell refuses says so.
import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { host, hostCaps } from '../../host';
import type { HubConnectionState, HubListSnapshot, PairedHubSummary } from '../../host/contract';
import { t } from '../../i18n';
import { knownCodeText } from '../../lib/api';
import { selectScope } from '../../selectionScope';
import { useStore } from '../../state/store';
import { HUBS_PAGE } from './HubsPage';
import { applyHubStatusEvent } from './HubSwitcher';
import './hubs.css';

/** Why the connection to a remote hub ended, by the desktop shell's code
 * (desktop/src/hubs.ts errorCode): never its English error. */
const codeDetail = (hub: PairedHubSummary): string | undefined => (hub.errorCode ? knownCodeText(hub.errorCode) : undefined);

function bannerCopy(hub: PairedHubSummary): { title: string; detail: string; warn: boolean; canRetry: boolean } {
  const name = hub.name || hub.id;
  switch (hub.state as HubConnectionState) {
    case 'connecting':
      return {
        title: t('hubs.banner.connectingTitle', { name }),
        detail: t('hubs.banner.connectingDetail'),
        warn: true,
        canRetry: false,
      };
    case 'pairing':
      return {
        title: t('hubs.banner.pairingTitle', { name }),
        detail: t('hubs.banner.pairingDetail'),
        warn: true,
        canRetry: true,
      };
    case 'revoked':
      return {
        title: t('hubs.banner.revokedTitle', { name }),
        detail: t('hubs.banner.revokedDetail'),
        warn: false,
        canRetry: false,
      };
    case 'upgrade_required':
      return {
        title: t('hubs.banner.upgradeTitle', { name }),
        detail: codeDetail(hub) ?? t('hubs.banner.upgradeDetail'),
        warn: false,
        canRetry: false,
      };
    case 'key_mismatch':
      return {
        title: t('hubs.banner.keyMismatchTitle', { name }),
        detail: t('hubs.banner.keyMismatchDetail'),
        warn: false,
        canRetry: false,
      };
    case 'unsupported_address':
      return {
        title: t('hubs.banner.unsupportedTitle', { name }),
        detail: t('hubs.banner.unsupportedDetail'),
        warn: false,
        canRetry: false,
      };
    case 'disconnected':
    case 'error':
    default:
      return {
        title: t('hubs.banner.disconnectedTitle', { name }),
        detail: codeDetail(hub) ?? t('hubs.banner.disconnectedDetail'),
        warn: false,
        canRetry: true,
      };
  }
}

export function RemoteDisconnectBanner() {
  const caps = hostCaps();
  const active = caps.mode === 'remote' && caps.hubs;
  const [snapshot, setSnapshot] = useState<HubListSnapshot | null>(null);
  const [retrying, setRetrying] = useState(false);

  const refresh = useCallback(async () => {
    if (!active) return;
    try {
      setSnapshot(await host().hubs.list());
    } catch {
      // Ignore transient IPC error while window initializes.
    }
  }, [active]);

  useEffect(() => {
    if (!active) return;
    void refresh();
    return host().hubs.onStatus((ev) => {
      setSnapshot((prev) => (prev ? applyHubStatusEvent(prev, ev) : prev));
    });
  }, [active, refresh]);

  if (!active || !snapshot || snapshot.activeHubId === 'local') return null;

  const hub = snapshot.hubs.find((h) => h.id === snapshot.activeHubId);
  if (!hub || hub.state === 'connected' || hub.state === 'local') return null;

  const copy = bannerCopy(hub);

  const failed = (msg: string) => useStore.getState().toast(msg, undefined, undefined, 'error');
  const onRetry = async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      if (
        (await host()
          .hubs.reconnect(hub.id)
          .catch(() => false)) === false
      )
        failed(t('hubs.failed.reconnect', { hub: hub.name || hub.id }));
      await refresh();
    } finally {
      setRetrying(false);
    }
  };

  const onSwitchLocal = async () => {
    if (
      (await host()
        .hubs.switchWindowHub('local')
        .catch(() => false)) === false
    )
      failed(t('hubs.failed.switch', { hub: t('hubs.local') }));
  };
  // Retrying cannot fix these: the hub is removed or paired again there.
  const fixedElsewhere = !copy.canRetry && hub.state !== 'connecting';

  return (
    <div
      className={`remote-banner ${copy.warn ? 'warn' : ''}`}
      data-float=""
      role="alert"
      data-testid="remote-disconnect-banner"
      data-hub-state={hub.state}
    >
      <div className="remote-banner-row">
        <div className="remote-banner-info">
          <AlertTriangle size={15} aria-hidden />
          <div>
            <div className="remote-banner-title">{copy.title}</div>
            <div className="remote-banner-detail">{copy.detail}</div>
          </div>
        </div>
        <div className="remote-banner-actions">
          {copy.canRetry && (
            <button
              type="button"
              className="sm primary"
              disabled={retrying}
              onClick={() => void onRetry()}
              data-testid="remote-banner-retry"
            >
              <RefreshCw size={12} aria-hidden /> {t('hubs.retry')}
            </button>
          )}
          {fixedElsewhere && (
            <button
              type="button"
              className="sm"
              onClick={() => useStore.getState().openSettings({ page: HUBS_PAGE })}
              data-testid="remote-banner-hubs"
            >
              {t('hubs.page.openHubs')}
            </button>
          )}
          <button type="button" className="sm" onClick={() => void onSwitchLocal()} data-testid="remote-banner-switch-local">
            {t('hubs.switchToLocal')}
          </button>
        </div>
      </div>
      {hub.stderr && (
        <pre className="remote-banner-stderr" data-testid="remote-banner-stderr" {...selectScope}>
          {hub.stderr}
        </pre>
      )}
    </div>
  );
}

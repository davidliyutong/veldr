// The notice of a remote hub this window cannot reach: one line under the
// tab bar (the kit's NoticeBar), the same for every state that keeps it
// from the hub (connecting, waiting for approval, revoked, a version or a
// key that does not match, a disconnection), with Retry where trying again
// can help, Paired Hubs where only removing or pairing again does (revoked,
// a key that changed, an update needed), Switch to Local, and the SSH
// output when the connection wrote some; buttons that do not fit fold into
// its "⋯". A request the shell refuses says so. It was a banner floating
// over the top of the window: a line in the window's flow covers nothing
// and is where a pane's notices are (docs/features/04-layout-and-keyboard.md).
import { useCallback, useEffect, useRef, useState } from 'react';
import { CircleAlert, Info, TriangleAlert } from 'lucide-react';
import { host, hostCaps } from '../../host';
import type { HubConnectionState, HubListSnapshot, PairedHubSummary } from '../../host/contract';
import { t } from '../../i18n';
import { knownCodeText } from '../../lib/api';
import { selectScope } from '../../selectionScope';
import { useStore } from '../../state/store';
import { NoticeBar, Popover, type NoticeAction, type Tone } from '../../ui';
import { HUBS_PAGE } from './HubsPage';
import { applyHubStatusEvent } from './HubSwitcher';
import './hubs.css';

/** Why the connection to a remote hub ended, by the desktop shell's code
 * (desktop/src/hubs.ts errorCode): never its English error. */
const codeDetail = (hub: PairedHubSummary): string | undefined => (hub.errorCode ? knownCodeText(hub.errorCode) : undefined);

/** What the notice says of a hub's state, its tone (52, what a state means:
 * waiting and disconnected are expected, what only the user can fix waits
 * for them, a failure is a failure) and whether retrying can help. */
export function noticeCopy(hub: PairedHubSummary): { title: string; detail: string; tone: Tone; canRetry: boolean } {
  const name = hub.name || hub.id;
  switch (hub.state as HubConnectionState) {
    case 'connecting':
      return {
        title: t('hubs.banner.connectingTitle', { name }),
        detail: t('hubs.banner.connectingDetail'),
        tone: 'neutral',
        canRetry: false,
      };
    case 'pairing':
      return { title: t('hubs.banner.pairingTitle', { name }), detail: t('hubs.banner.pairingDetail'), tone: 'warning', canRetry: true };
    case 'revoked':
      return { title: t('hubs.banner.revokedTitle', { name }), detail: t('hubs.banner.revokedDetail'), tone: 'warning', canRetry: false };
    case 'upgrade_required':
      return {
        title: t('hubs.banner.upgradeTitle', { name }),
        detail: codeDetail(hub) ?? t('hubs.banner.upgradeDetail'),
        tone: 'warning',
        canRetry: false,
      };
    case 'key_mismatch':
      return {
        title: t('hubs.banner.keyMismatchTitle', { name }),
        detail: t('hubs.banner.keyMismatchDetail'),
        tone: 'danger',
        canRetry: false,
      };
    case 'unsupported_address':
      return {
        title: t('hubs.banner.unsupportedTitle', { name }),
        detail: t('hubs.banner.unsupportedDetail'),
        tone: 'warning',
        canRetry: false,
      };
    case 'error':
      return {
        title: t('hubs.banner.disconnectedTitle', { name }),
        detail: codeDetail(hub) ?? t('hubs.banner.disconnectedDetail'),
        tone: 'danger',
        canRetry: true,
      };
    case 'disconnected':
    default:
      return {
        title: t('hubs.banner.disconnectedTitle', { name }),
        detail: codeDetail(hub) ?? t('hubs.banner.disconnectedDetail'),
        tone: 'neutral',
        canRetry: true,
      };
  }
}

const TONE_ICON = { neutral: Info, accent: Info, success: Info, warning: TriangleAlert, danger: CircleAlert } as const;

export function RemoteHubNotice() {
  const caps = hostCaps();
  const active = caps.mode === 'remote' && caps.hubs;
  const [snapshot, setSnapshot] = useState<HubListSnapshot | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [output, setOutput] = useState(false);
  const bar = useRef<HTMLDivElement>(null);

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

  const copy = noticeCopy(hub);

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

  const actions: NoticeAction[] = [];
  if (copy.canRetry) {
    actions.push({
      label: t('hubs.retry'),
      primary: true,
      onPress: () => void onRetry(),
      disabledReason: retrying ? 'running' : undefined,
      'data-testid': 'remote-banner-retry',
    });
  }
  if (fixedElsewhere) {
    actions.push({
      label: t('hubs.page.openHubs'),
      primary: true,
      onPress: () => useStore.getState().openSettings({ page: HUBS_PAGE }),
      'data-testid': 'remote-banner-hubs',
    });
  }
  if (hub.stderr) {
    actions.push({ label: t('hubs.notice.output'), onPress: () => setOutput((v) => !v), 'data-testid': 'remote-banner-output' });
  }
  actions.push({ label: t('hubs.switchToLocal'), onPress: () => void onSwitchLocal(), 'data-testid': 'remote-banner-switch-local' });

  return (
    <div ref={bar} className="remote-notice">
      <NoticeBar
        tone={copy.tone}
        icon={TONE_ICON[copy.tone]}
        text={t('hubs.notice.text', { title: copy.title, detail: copy.detail })}
        actions={actions}
        data-testid="remote-disconnect-banner"
        data-hub-state={hub.state}
      />
      {hub.stderr && (
        <Popover open={output} anchor={bar} onClose={() => setOutput(false)} placement="bottom end" label={t('hubs.notice.output')}>
          <pre className="remote-notice-output" data-testid="remote-banner-stderr" {...selectScope}>
            {hub.stderr}
          </pre>
        </Popover>
      )}
    </div>
  );
}

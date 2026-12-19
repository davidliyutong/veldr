// The app's shell: the page the navigation stack shows (the home list, a
// chat, a terminal) and the layer over it (the menu and its pages, the Hub
// switcher, a session's actions, the actions of unknown outcome), each
// entered as an entry of the browser's history (app/nav.ts); the shell is the
// visual viewport (app/viewport.ts), drawn with the web UI's design tokens,
// controls and kit (docs/features/53-mobile-pwa.md).
import '@workspace/ui/tokens.css';
import '@workspace/ui/styles/vars.css';
import '@workspace/ui/styles/controls.css';
import '@workspace/ui/styles/ui.css';
import '@workspace/ui/styles/overlays.css';
import '@workspace/ui/styles/dialogs.css';
import './styles/base.css';
import './styles/dialog.css';
import { useEffect, useLayoutEffect, useMemo } from 'react';
import type { ConnectWss, MobileCloudClient } from './auth/index.ts';
import type { MobileRuntimeConfig } from './config.ts';
import { startAppearance } from './app/appearance.ts';
import { AppContext, type AppServices } from './app/context.ts';
import { basePage, layerUnderSheet, overlay, type NavEntry } from './app/nav.ts';
import { navigateBack, useNavHistory } from './app/navigation.ts';
import { useViewport } from './app/viewport.ts';
import { t } from './i18n/index.ts';
import { UiProvider } from '@workspace/ui/UiProvider';
import { buildAttentionInbox, buildWorkspaces, terminalDisplayName, type MobileWorkspace } from './model/workspaces.ts';
import type { MobileOpsClient } from './ops/index.ts';
import { updateAppBadge } from './push/localNotify.ts';
import { activeScope, useMobileStore, type AttentionInboxItem } from './state/mobileStore.ts';
import type { MobileNamespaceStore } from './storage/index.ts';
import { HomePage } from './ui/HomePage.tsx';
import { HubSwitcher } from './ui/HubSwitcher.tsx';
import { MenuLayer } from './ui/menu/MenuLayer.tsx';
import { ChatSessionMenu, RowSessionMenu, TerminalSessionMenu } from './ui/SessionMenu.tsx';
import { ChatSession, TerminalSession } from './ui/SessionPages.tsx';
import { UncertainPage } from './ui/UncertainPage.tsx';
import { useMobileHub, type ConnectRtc } from './app/useMobileHub.ts';
import { usePairingAndAuth } from './app/usePairingAndAuth.ts';
import { useSessionActions } from './app/useSessionActions.ts';

export interface MobileAppProps {
  /**
   * Injected Cloud API client, or `null` to run in direct WSS-only mode (Cloud disabled).
   * When omitted (`undefined`), `App` resolves the Cloud URL via `loadMobileRuntimeConfig()`.
   */
  readonly cloud?: MobileCloudClient | null;
  readonly store?: MobileNamespaceStore;
  /** Optional VAPID public key override (defaults to `vapid_public_key` returned by `GET /api/info`). */
  readonly vapidPublicKey?: string;
  readonly pairingPollIntervalMs?: number;
  readonly onOpsClientReady?: (client: MobileOpsClient) => void;
  /** Opens the transport to a Hub's WSS endpoint. Default: the browser's WebSocket. */
  readonly connectWss?: ConnectWss;
  /** Opens the WebRTC transport to a cloud pairing's Hub. Default: the browser's RTCPeerConnection. */
  readonly connectRtc?: ConnectRtc;
  /** Top-level browser navigation hook used for OIDC SSO redirect (default: `window.location.assign`). */
  readonly navigate?: (url: string) => void;
  /** Runtime config loader override used when `cloud` prop is omitted (for tests). */
  readonly loadConfig?: () => Promise<MobileRuntimeConfig>;
  /** Automatically connect to the last connected Hub on boot (default: true). */
  readonly autoConnect?: boolean;
}

/** The layer over the page, as the stack's top names it. */
function Layer({
  entry,
  page,
  workspaces,
  attention,
}: {
  readonly entry: Exclude<NavEntry, { page: 'home' | 'chat' | 'terminal' }>;
  readonly page: NavEntry;
  readonly workspaces: readonly MobileWorkspace[];
  readonly attention: readonly AttentionInboxItem[];
}) {
  const chatTitle = useMobileStore((s) =>
    page.page === 'chat' ? s.chatStates[page.machineId]?.[page.chatId]?.title || t('chat.title') : '',
  );
  const termRec = useMobileStore((s) => (page.page === 'terminal' ? s.terminalRecords[page.machineId]?.[page.terminal] : undefined));
  switch (entry.page) {
    case 'menu':
      return <MenuLayer menu={entry.menu} hubId={entry.hubId} pairingKey={entry.pairingKey} />;
    case 'hubSwitcher':
      return <HubSwitcher />;
    case 'uncertain':
      return <UncertainPage />;
    case 'sessionMenu':
      if (entry.target) return <RowSessionMenu target={entry.target} workspaces={workspaces} attention={attention} />;
      if (page.page === 'chat') {
        const agent = workspaces.flatMap((w) => w.agents).find((a) => a.chatId === page.chatId && a.machineId === page.machineId);
        return <ChatSessionMenu machineId={page.machineId} chatId={page.chatId} title={chatTitle || agent?.title || t('chat.title')} />;
      }
      if (page.page === 'terminal') {
        return (
          <TerminalSessionMenu
            machineId={page.machineId}
            terminal={page.terminal}
            title={termRec ? terminalDisplayName(termRec) : page.terminal}
          />
        );
      }
      return null;
  }
}

export function App({
  cloud: injectedCloud,
  store: injectedStore,
  vapidPublicKey,
  pairingPollIntervalMs,
  onOpsClientReady,
  connectWss: injectedConnectWss,
  connectRtc: injectedConnectRtc,
  navigate,
  loadConfig,
  autoConnect = true,
}: MobileAppProps) {
  useNavHistory();
  useViewport();
  useLayoutEffect(() => startAppearance(), []);

  const locale = useMobileStore((s) => s.locale);
  const nav = useMobileStore((s) => s.nav);
  const scope = useMobileStore(activeScope);
  const activeHubId = useMobileStore((s) => s.activeHubId);
  const machines = useMobileStore((s) => s.machines);
  const layouts = useMobileStore((s) => s.layouts);
  const terminalRecords = useMobileStore((s) => s.terminalRecords);
  const chatStates = useMobileStore((s) => s.chatStates);
  const pendingApprovals = useMobileStore((s) => s.pendingApprovals);
  const locallySeenIds = useMobileStore((s) => s.locallySeenIds);
  const inbox = useMobileStore((s) => s.inbox);

  const hub = useMobileHub({
    injectedCloud,
    injectedStore,
    onOpsClientReady,
    injectedConnectWss,
    injectedConnectRtc,
    loadConfig,
    autoConnect,
  });

  const auth = usePairingAndAuth({
    cloud: hub.cloud,
    cloudInfo: hub.cloudInfo,
    storage: hub.storage,
    connectWss: hub.connectWss,
    vapidPublicKey,
    pairingPollIntervalMs,
    navigate,
    ops: hub.ops,
    setMfaPending: hub.setMfaPending,
    setCloudAuthState: hub.setCloudAuthState,
    refreshDirectoryHubs: hub.refreshDirectoryHubs,
    setNotifyPerm: hub.setNotifyPerm,
    loadPairings: hub.loadPairings,
    disconnectActiveHub: hub.disconnectActiveHub,
    connectToHub: hub.connectToHub,
    revokeCloudPairing: hub.controller.revokeCloudPairing,
  });

  const session = useSessionActions({
    ops: hub.ops,
    setQueueError: hub.setQueueError,
  });
  const services: AppServices = { hub, auth, session };

  // The workspaces of every machine, and what needs the user, from the Hub's data.
  const workspaces = useMemo(
    () =>
      buildWorkspaces({
        machines,
        layouts,
        terminals: terminalRecords,
        chats: chatStates,
        fallbackWorkspaceLabel: t('workspaces.otherName'),
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [machines, layouts, terminalRecords, chatStates, locale],
  );

  const derivedInbox = useMemo(() => {
    const live = buildAttentionInbox({
      hubId: activeHubId ?? '',
      workspaces,
      pendingApprovals,
      locallySeenKeys: new Set(locallySeenIds),
    });
    if (inbox.length === 0) return live;
    const liveIds = new Set(live.map((i) => i.id));
    return [...live, ...inbox.filter((i) => !liveIds.has(i.id))];
  }, [activeHubId, workspaces, pendingApprovals, locallySeenIds, inbox]);

  const attention = useMemo(() => derivedInbox.filter((i) => i.kind === 'approval' || i.kind === 'blocked'), [derivedInbox]);
  const unreadAttention = useMemo(
    () => derivedInbox.filter((i) => !i.seen && (i.kind === 'blocked' || i.kind === 'approval' || i.kind === 'done')).length,
    [derivedInbox],
  );

  useEffect(() => {
    updateAppBadge(unreadAttention);
  }, [unreadAttention]);

  const page = basePage(nav);
  const layer = overlay(nav);
  const under = layerUnderSheet(nav);
  useEffect(() => {
    if (layer?.page === 'sessionMenu' && !layer.target && page.page === 'home') navigateBack();
  }, [layer, page.page]);

  return (
    <UiProvider locale={locale}>
      <AppContext.Provider value={services}>
        <div className="m-shell" data-locale={locale} data-page={page.page}>
          {page.page === 'home' && <HomePage workspaces={workspaces} machines={machines} attention={attention} />}
          {page.page === 'chat' && (
            <ChatSession
              key={JSON.stringify([scope, page.machineId, page.chatId])}
              machineId={page.machineId}
              chatId={page.chatId}
              workspaces={workspaces}
            />
          )}
          {page.page === 'terminal' && (
            <TerminalSession
              key={JSON.stringify([scope, page.machineId, page.terminal])}
              machineId={page.machineId}
              terminal={page.terminal}
              workspaces={workspaces}
            />
          )}
          {/* Keyed by kind, so that the layer a row's sheet opens over stays mounted. */}
          {[under, layer].map(
            (entry) => entry && <Layer key={entry.page} entry={entry} page={page} workspaces={workspaces} attention={attention} />,
          )}
        </div>
      </AppContext.Provider>
    </UiProvider>
  );
}

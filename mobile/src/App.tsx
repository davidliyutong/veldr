import { useEffect, useMemo } from 'react';
import type { ConnectWss, MobileCloudClient } from './auth/index.ts';
import type { MobileRuntimeConfig } from './config.ts';
import { t, type Locale } from './i18n/index.ts';
import {
  buildAttentionInbox,
  buildWorkspaces,
  normalizeAgentStatus,
  terminalDisplayName,
  type WorkspaceAgentItem,
} from './model/workspaces.ts';
import type { MobileOpsClient } from './ops/index.ts';
import { updateAppBadge } from './push/localNotify.ts';
import { sessionKey, useMobileStore } from './state/mobileStore.ts';
import type { MobileNamespaceStore } from './storage/index.ts';
import { ChatView } from './ui/ChatView.tsx';
import { HubsView } from './ui/HubsView.tsx';
import { InboxView } from './ui/InboxView.tsx';
import { TerminalView } from './ui/TerminalView.tsx';
import { UncertainBanner } from './ui/UncertainBanner.tsx';
import { WorkspacesView } from './ui/WorkspacesView.tsx';
import { BottomNav } from './app/BottomNav.tsx';
import { HeaderBar } from './app/HeaderBar.tsx';
import { useMobileHub } from './app/useMobileHub.ts';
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
  /** Top-level browser navigation hook used for OIDC SSO redirect (default: `window.location.assign`). */
  readonly navigate?: (url: string) => void;
  /** Runtime config loader override used when `cloud` prop is omitted (for tests). */
  readonly loadConfig?: () => Promise<MobileRuntimeConfig>;
  /** Automatically connect to the last connected Hub on boot (default: true). */
  readonly autoConnect?: boolean;
}

export function App({
  cloud: injectedCloud,
  store: injectedStore,
  vapidPublicKey,
  pairingPollIntervalMs,
  onOpsClientReady,
  connectWss: injectedConnectWss,
  navigate,
  loadConfig,
  autoConnect = true,
}: MobileAppProps) {
  const {
    locale,
    theme,
    tab,
    lastActiveSession,
    account,
    pairings,
    activeHubId,
    connectionStatus,
    transportKind,
    noiseVerified,
    leaseExpiresAt,
    syncing,
    machines,
    layouts,
    terminalRecords,
    chatStates,
    pendingApprovals,
    locallySeenIds,
    selectedWorkspaceKey,
    inbox,
    liveBanner,
    selectedChatId,
    selectedChatMachineId,
    chatTimelines,
    chatMessages,
    chatDrafts,
    selectedTerminalId,
    selectedTerminalMachineId,
    terminalViews,
    terminals,
    uncertainActions,
    statusMessage,
    setLocaleChoice,
    toggleTheme,
    setTab,
    setActiveHub,
    selectWorkspace,
    markInboxSeenLocal,
    setLiveBanner,
    setChatDraft,
  } = useMobileStore();

  const hub = useMobileHub({
    injectedCloud,
    injectedStore,
    onOpsClientReady,
    injectedConnectWss,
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
    opsRef: hub.opsRef,
    pairingAbortRef: hub.pairingAbortRef,
    userDisconnectedRef: hub.userDisconnectedRef,
    autoConnectKeyRef: hub.autoConnectKeyRef,
    setMfaPending: hub.setMfaPending,
    setDirectoryHubs: hub.setDirectoryHubs,
    setNotifyPerm: hub.setNotifyPerm,
    loadPairings: hub.loadPairings,
    disconnectActiveHub: hub.disconnectActiveHub,
    connectToHub: hub.connectToHub,
  });

  const actions = useSessionActions({
    opsRef: hub.opsRef,
    vtScreensRef: hub.vtScreensRef,
    setQueueError: hub.setQueueError,
  });

  // Derived workspaces & unified attention inbox from live Hub data.
  const workspaces = useMemo(
    () =>
      buildWorkspaces({
        machines,
        layouts,
        terminals: terminalRecords,
        chats: chatStates,
        fallbackWorkspaceLabel: t('workspaces.otherName'),
      }),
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

  const unreadAttention = useMemo(
    () => derivedInbox.filter((i) => !i.seen && (i.kind === 'blocked' || i.kind === 'approval' || i.kind === 'done')).length,
    [derivedInbox],
  );

  useEffect(() => {
    updateAppBadge(unreadAttention);
  }, [unreadAttention]);

  const activePairing = pairings.find((p) => p.hubId === activeHubId) ?? null;
  const isConnected = connectionStatus === 'connected';
  const nextLocale: Locale = locale === 'en' ? 'zh-CN' : 'en';

  const activeChatKey = selectedChatId && selectedChatMachineId ? sessionKey(selectedChatMachineId, selectedChatId) : null;
  const activeChatTimeline = activeChatKey ? (chatTimelines[activeChatKey] ?? null) : null;
  const activeChatState = selectedChatId && selectedChatMachineId ? chatStates[selectedChatMachineId]?.[selectedChatId] : undefined;
  const activeChatWorkspace = useMemo(() => {
    if (!selectedChatId || !selectedChatMachineId) return null;
    return workspaces.find((w) => w.agents.some((a) => a.machineId === selectedChatMachineId && a.chatId === selectedChatId)) ?? null;
  }, [workspaces, selectedChatId, selectedChatMachineId]);

  const activeTermKey = selectedTerminalId && selectedTerminalMachineId ? sessionKey(selectedTerminalMachineId, selectedTerminalId) : null;
  const activeTermMeta = activeTermKey ? terminalViews[activeTermKey] : undefined;
  const activeTermRec =
    selectedTerminalId && selectedTerminalMachineId ? terminalRecords[selectedTerminalMachineId]?.[selectedTerminalId] : undefined;
  const activeTermWorkspace = useMemo(() => {
    if (!selectedTerminalId || !selectedTerminalMachineId) return null;
    return (
      workspaces.find(
        (w) =>
          w.agents.some((a) => a.machineId === selectedTerminalMachineId && a.terminal === selectedTerminalId) ||
          w.terminals.some((term) => term.machineId === selectedTerminalMachineId && term.terminal === selectedTerminalId),
      ) ?? null
    );
  }, [workspaces, selectedTerminalId, selectedTerminalMachineId]);

  const renderedTerminalLines = useMemo(() => {
    if (!activeTermKey) return null;
    const screen = hub.vtScreensRef.current.get(activeTermKey);
    return screen ? screen.renderLines() : null;
    // Re-evaluate whenever output/resize increments activeTermMeta.version.
  }, [activeTermKey, activeTermMeta?.version, hub.vtScreensRef]);

  const sessionTabTarget = lastActiveSession ?? (selectedChatId ? 'chat' : selectedTerminalId ? 'terminal' : 'chat');

  return (
    <div className="mobile-shell" data-locale={locale}>
      <HeaderBar
        locale={locale}
        theme={theme}
        activePairing={activePairing}
        connectionStatus={connectionStatus}
        transportKind={transportKind}
        noiseVerified={noiseVerified}
        statusMessage={statusMessage}
        liveBanner={liveBanner}
        onOpenHubs={() => setTab('hubs')}
        onToggleLocale={() => setLocaleChoice(nextLocale)}
        onToggleTheme={toggleTheme}
        onOpenBannerTarget={(b) => {
          setLiveBanner(null);
          if (b.source === 'chat' && b.chatId) {
            hub.openChatSession(b.machineId, b.chatId);
          } else if (b.source === 'terminal' && b.terminal) {
            hub.openTerminalSession(b.machineId, b.terminal);
          }
        }}
        onDismissBanner={() => setLiveBanner(null)}
      />

      <UncertainBanner
        items={uncertainActions}
        connected={isConnected}
        onExplicitRetry={(id) => {
          try {
            const { promise } = hub.opsRef.current!.explicitlyResendUncertainAction(id);
            void promise.catch(() => {});
          } catch (err) {
            hub.setQueueError(err instanceof Error ? err.message : String(err));
          }
        }}
        onDismiss={(id) => {
          hub.opsRef.current!.dismissUncertainAction(id);
        }}
      />

      {tab === 'workspaces' && (
        <WorkspacesView
          connected={isConnected}
          connectionStatus={connectionStatus}
          activeHubName={activePairing?.hubName ?? null}
          hasPairings={pairings.length > 0}
          syncing={syncing}
          machines={machines}
          workspaces={workspaces}
          selectedWorkspaceKey={selectedWorkspaceKey}
          onSelectWorkspace={selectWorkspace}
          onOpenChat={(agent: WorkspaceAgentItem) => {
            if (agent.chatId) {
              hub.openChatSession(agent.machineId, agent.chatId, {
                workspaceKey: agent.workspaceKey,
                title: agent.title,
                agentKind: agent.agent,
              });
            }
          }}
          onOpenTerminal={(target) => {
            hub.openTerminalSession(target.machineId, target.terminal, { workspaceKey: target.workspaceKey });
          }}
          onRefresh={() => {
            void hub.syncAllHubData(true);
          }}
          onGoHubs={() => setTab('hubs')}
        />
      )}

      {tab === 'inbox' && (
        <InboxView
          items={derivedInbox}
          connected={isConnected}
          notificationPermission={hub.notifyPerm}
          onEnableNotifications={() => {
            void auth.handleEnableLocalNotifications();
          }}
          onOpenChat={(chatId, machineId) => {
            const mId = machineId ?? derivedInbox.find((i) => i.chatId === chatId)?.machineId ?? 'local';
            hub.openChatSession(mId, chatId);
          }}
          onOpenTerminal={(termId, machineId) => {
            const mId = machineId ?? derivedInbox.find((i) => i.terminal === termId)?.machineId ?? 'local';
            hub.openTerminalSession(mId, termId);
          }}
          onMarkSeen={(id) => {
            markInboxSeenLocal(id);
            const item = derivedInbox.find((i) => i.id === id);
            if (isConnected && item?.chatId && item.seq) {
              try {
                void hub.opsRef.current!.markInboxSeen(item.machineId, item.chatId, item.seq).promise.catch(() => {});
              } catch {
                // ignore if queue full
              }
            }
          }}
          onQuickApproval={actions.handleQuickApproval}
        />
      )}

      {tab === 'chat' && (
        <ChatView
          chatId={selectedChatId}
          title={activeChatState?.title || activeChatTimeline?.title}
          agentKind={activeChatState?.kind || activeChatTimeline?.agentKind}
          status={activeChatState ? normalizeAgentStatus(activeChatState.status, activeChatState.state, activeChatState.unread) : undefined}
          workspaceTitle={activeChatWorkspace?.title}
          timeline={activeChatTimeline}
          messages={chatMessages}
          draft={chatDrafts[selectedChatId ?? 'default'] ?? ''}
          connected={isConnected}
          queueError={hub.queueError}
          onBack={() => {
            if (activeChatWorkspace) selectWorkspace(activeChatWorkspace.key);
            setTab('workspaces');
          }}
          onDraftChange={(val) => setChatDraft(selectedChatId ?? 'default', val)}
          onSend={actions.handleSendChat}
          onCancelTurn={actions.handleCancelTurn}
          onApprovalDecision={(approvalId, decision, optionId) =>
            actions.handleApproval(approvalId, decision, selectedChatId ?? 'default', selectedChatMachineId ?? 'local', optionId)
          }
          onAnswerQuestion={actions.handleAnswerQuestion}
        />
      )}

      {tab === 'terminal' && (
        <TerminalView
          terminals={terminals}
          selectedTerminalId={selectedTerminalId}
          activeTitle={activeTermRec ? terminalDisplayName(activeTermRec) : undefined}
          workspaceTitle={activeTermWorkspace?.title}
          agentKind={typeof activeTermRec?.agent === 'string' && activeTermRec.agent ? activeTermRec.agent : undefined}
          agentStatus={
            typeof activeTermRec?.agent === 'string' && activeTermRec.agent ? normalizeAgentStatus(activeTermRec.agent_status) : undefined
          }
          subscribed={activeTermMeta?.subscribed}
          renderedLines={renderedTerminalLines}
          cols={activeTermMeta?.cols}
          rows={activeTermMeta?.rows}
          connected={isConnected}
          queueError={hub.queueError}
          onBack={() => {
            if (activeTermWorkspace) selectWorkspace(activeTermWorkspace.key);
            setTab('workspaces');
          }}
          onSelectTerminal={(id) => {
            const pane = terminals.find((term) => term.id === id);
            hub.openTerminalSession(pane?.machineId ?? selectedTerminalMachineId ?? 'local', id);
          }}
          onSendInput={actions.handleTerminalInput}
          onFitPhone={actions.handleFitTerminalToPhone}
        />
      )}

      {tab === 'hubs' && (
        <HubsView
          cloudEnabled={hub.cloud !== null}
          cloudInfo={hub.cloudInfo}
          cloudPublicUrl={auth.cloudPublicUrl}
          account={account}
          mfaPending={hub.mfaPending}
          directoryHubs={hub.directoryHubs}
          pairings={pairings}
          activeHubId={activeHubId}
          namespaceAccountId={hub.namespaceAccountId}
          leaseExpiresAt={leaseExpiresAt}
          connected={isConnected}
          pushConfigured={Boolean(auth.effectiveVapidPublicKey)}
          onLogin={auth.handleLogin}
          onVerifyMfa={auth.handleVerifyMfa}
          onOidcLogin={auth.handleOidcLogin}
          onLogout={auth.handleLogout}
          onRefreshDirectoryHubs={auth.handleRefreshDirectoryHubs}
          onPair={auth.handlePair}
          onCancelPair={auth.handleCancelPair}
          onSelectHub={(hubId) => {
            if (hubId !== activeHubId) {
              hub.disconnectActiveHub(false);
              hub.opsRef.current?.replaceUncertainActions([]);
              setActiveHub(hubId);
            }
          }}
          onConnectHub={(p) => hub.connectToHub(p)}
          onDisconnectHub={() => hub.disconnectActiveHub(true)}
          onRemovePairing={auth.handleRemovePairing}
          onEnablePush={auth.handleEnablePush}
          onDisablePush={auth.handleDisablePush}
        />
      )}

      <BottomNav tab={tab} sessionTabTarget={sessionTabTarget} unreadAttention={unreadAttention} onSelectTab={setTab} />
    </div>
  );
}

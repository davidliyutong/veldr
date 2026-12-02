import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Inbox, MessageSquare, Moon, Server, ShieldCheck, Sun, Terminal as TerminalIcon } from 'lucide-react';
import {
  CloudPairingStage,
  DirectPairingError,
  DirectPairingErrorCode,
  MobileCloudClient,
  PairingInputKind,
  claimQrPairing,
  ensureAccountDeviceKeys,
  finalizeConfirmedPairing,
  pairWithOffer,
  readPairingInput,
  waitForPairingConfirmation,
  type CloudAccount,
  type ConnectWss,
} from './auth/index.ts';
import { APP_NAME } from './brand.ts';
import { t, type Locale } from './i18n/index.ts';
import { BoundedQueueFullError, HubOpsLink, MobileActionUncertainError, MobileOpsClient } from './ops/index.ts';
import { subscribeWebPush, unsubscribeWebPush } from './push/index.ts';
import { useMobileStore, type AttentionInboxItem, type MobileTab } from './state/mobileStore.ts';
import { LOCAL_ACCOUNT_ID, MobileNamespaceStore, type HubPairingRecord } from './storage/index.ts';
import {
  connectBrowserWebRtcTransport,
  connectBrowserWssTransport,
  openMobileHublinkSession,
  type MobileHublinkSession,
  type Transport,
} from './transport/index.ts';
import { ChatView } from './ui/ChatView.tsx';
import { HubsView, type PairingProgress } from './ui/HubsView.tsx';
import { InboxView } from './ui/InboxView.tsx';
import { TerminalView } from './ui/TerminalView.tsx';
import { UncertainBanner } from './ui/UncertainBanner.tsx';

export interface MobileAppProps {
  readonly cloud?: MobileCloudClient;
  readonly store?: MobileNamespaceStore;
  readonly vapidPublicKey?: string;
  readonly pairingPollIntervalMs?: number;
  readonly onOpsClientReady?: (client: MobileOpsClient) => void;
  /** Opens the transport to a Hub's WSS endpoint. Default: the browser's WebSocket. */
  readonly connectWss?: ConnectWss;
}

/** The isolated `(accountId, hubId)` namespace of the active Hub: the account
 * of its pairing (a cloud account, or LOCAL_ACCOUNT_ID for a Hub paired
 * directly), else the signed-in account. */
function activeNamespace(s: {
  readonly pairings: readonly HubPairingRecord[];
  readonly activeHubId: string | null;
  readonly account: CloudAccount | null;
}): { readonly accountId: string; readonly hubId: string } | null {
  if (!s.activeHubId) return null;
  const accountId = s.pairings.find((p) => p.hubId === s.activeHubId)?.accountId ?? s.account?.id;
  return accountId ? { accountId, hubId: s.activeHubId } : null;
}

export function App({
  cloud: injectedCloud,
  store: injectedStore,
  vapidPublicKey,
  pairingPollIntervalMs,
  onOpsClientReady,
  connectWss: injectedConnectWss,
}: MobileAppProps) {
  const cloud = useMemo(() => injectedCloud ?? new MobileCloudClient(), [injectedCloud]);
  const storage = useMemo(() => injectedStore ?? new MobileNamespaceStore(), [injectedStore]);
  const connectWss = useMemo<ConnectWss>(() => injectedConnectWss ?? ((url) => connectBrowserWssTransport({ url })), [injectedConnectWss]);

  /** The pairings this phone shows, newest first: the Hubs paired directly
   * and those of the signed-in cloud account. */
  const loadPairings = useCallback(
    async (accountId: string | null): Promise<HubPairingRecord[]> => {
      const [direct, viaCloud] = await Promise.all([
        storage.listPairingsForAccount(LOCAL_ACCOUNT_ID),
        accountId ? storage.listPairingsForAccount(accountId) : Promise.resolve([]),
      ]);
      return [...direct, ...viaCloud].sort((a, b) => b.pairedAt - a.pairedAt);
    },
    [storage],
  );

  const {
    locale,
    theme,
    tab,
    account,
    pairings,
    activeHubId,
    connectionStatus,
    transportKind,
    noiseVerified,
    leaseExpiresAt,
    inbox,
    selectedChatId,
    chatMessages,
    chatDrafts,
    selectedTerminalId,
    terminals,
    uncertainActions,
    statusMessage,
    setLocaleChoice,
    toggleTheme,
    setTab,
    setAccount,
    setPairings,
    setActiveHub,
    setConnection,
    markInboxSeenLocal,
    selectChat,
    appendChatMessage,
    updateApprovalStatus,
    setChatDraft,
    selectTerminal,
    appendTerminalOutput,
    setUncertainActions,
    setStatusMessage,
  } = useMobileStore();

  const [queueError, setQueueError] = useState<string | null>(null);
  const sessionRef = useRef<MobileHublinkSession | null>(null);
  const pairingAbortRef = useRef<AbortController | null>(null);

  const opsRef = useRef<MobileOpsClient | null>(null);
  if (!opsRef.current) {
    opsRef.current = new MobileOpsClient({
      onUncertainChange(items) {
        setUncertainActions(items);
        const ns = activeNamespace(useMobileStore.getState());
        if (ns) {
          const { accountId: targetAccountId, hubId: targetHubId } = ns;
          void storage
            .getSession(targetAccountId, targetHubId)
            .then((existing) =>
              storage.saveSession({
                accountId: targetAccountId,
                hubId: targetHubId,
                leaseId: existing?.leaseId ?? null,
                leaseToken: existing?.leaseToken ?? null,
                leaseExpiresAt: existing?.leaseExpiresAt ?? null,
                lastTransportKind: existing?.lastTransportKind ?? null,
                lastConnectedAt: existing?.lastConnectedAt ?? null,
                uncertainActions: items,
              }),
            )
            .catch(() => {});
        }
      },
      onEvent(ev) {
        if (ev.event === 'terminal.output' && typeof ev.data.terminal === 'string' && typeof ev.data.chunk === 'string') {
          appendTerminalOutput(ev.data.terminal, ev.data.chunk);
        }
        if (ev.event === 'chat.message' && typeof ev.data.chatId === 'string' && typeof ev.data.text === 'string') {
          appendChatMessage({
            id: `msg_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
            chatId: ev.data.chatId,
            role: 'agent',
            text: ev.data.text,
            timestamp: Date.now(),
          });
        }
      },
    });
  }

  useEffect(() => {
    if (opsRef.current) onOpsClientReady?.(opsRef.current);
  }, [onOpsClientReady]);

  useEffect(() => {
    return () => {
      pairingAbortRef.current?.abort();
      pairingAbortRef.current = null;
    };
  }, []);

  // On mount: the Hubs paired directly need no account; then the cookie
  // session of the cloud account, if any.
  useEffect(() => {
    let active = true;
    void (async () => {
      const shown = await loadPairings(useMobileStore.getState().account?.id ?? null);
      if (!active) return;
      setPairings(shown);
      if (!useMobileStore.getState().activeHubId && shown.length > 0) setActiveHub(shown[0]!.hubId);

      const auth = await cloud.getSession().catch(() => null);
      if (!active || !auth) return;
      opsRef.current?.replaceUncertainActions([]);
      setAccount(auth.account);
      const saved = await loadPairings(auth.account.id);
      if (!active) return;
      setPairings(saved);
      if (saved.length > 0) {
        setActiveHub(saved[0]!.hubId);
      }
    })().catch(() => {});
    return () => {
      active = false;
    };
  }, [cloud, loadPairings, setAccount, setPairings, setActiveHub]);

  const namespaceAccountId = activeNamespace({ pairings, activeHubId, account })?.accountId ?? null;

  // Hydrate isolated `(accountId, hubId)` session & UI state whenever active account/Hub changes.
  useEffect(() => {
    // Synchronously clear previous namespace's uncertain actions so switching
    // (accountId, hubId) can NEVER leak actions across namespace boundaries.
    opsRef.current?.replaceUncertainActions([]);
    if (!namespaceAccountId || !activeHubId) {
      setUncertainActions([]);
      return;
    }
    const accountId = namespaceAccountId;
    const hubId = activeHubId;
    let active = true;
    void Promise.all([storage.getSession(accountId, hubId), storage.getUiState(accountId, hubId)]).then(([sess, ui]) => {
      if (!active) return;
      const hydrated = sess?.uncertainActions ?? [];
      opsRef.current?.replaceUncertainActions(hydrated);
      setUncertainActions(hydrated);
      if (ui) {
        if (ui.selectedChatId) selectChat(ui.selectedChatId);
        if (ui.selectedTerminalId) selectTerminal(ui.selectedTerminalId);
      }
    });
    return () => {
      active = false;
    };
  }, [namespaceAccountId, activeHubId, storage, setUncertainActions, selectChat, selectTerminal]);

  const disconnectActiveHub = useCallback(() => {
    opsRef.current?.detachLink('user_disconnect');
    sessionRef.current?.close('user_disconnect');
    sessionRef.current = null;
    setConnection({ status: 'disconnected', transportKind: null, noiseVerified: false, leaseExpiresAt: null });
  }, [setConnection]);

  const connectToHub = useCallback(
    async (pairing: HubPairingRecord) => {
      // A Hub paired directly is reached over its WSS endpoint alone; one
      // paired through the cloud needs the signed-in account.
      const direct = pairing.accountId === LOCAL_ACCOUNT_ID;
      if (!direct && !account) return;
      disconnectActiveHub();
      if (pairing.hubId !== useMobileStore.getState().activeHubId) {
        opsRef.current?.replaceUncertainActions([]);
        setActiveHub(pairing.hubId);
      }
      setConnection({ status: 'connecting', noiseVerified: false });
      setStatusMessage(null);

      try {
        const deviceKeys = await ensureAccountDeviceKeys(storage, pairing.accountId);
        const wssUrls = pairing.directEndpoints
          .filter((ep) => ep.kind === 'wss' && ep.url?.startsWith('wss://'))
          .sort((a, b) => a.priority - b.priority)
          .map((ep) => ep.url!);

        let l0: Transport | undefined;
        let leaseExpires: number | null = null;
        for (const url of wssUrls) {
          try {
            l0 = await connectWss(url);
            break;
          } catch {
            // The next endpoint; then, for a cloud pairing, Cloud-signaled WebRTC.
          }
        }
        if (!l0 && direct) throw new Error(t('status.hubUnreachable'));
        if (!l0) {
          const rtc = await connectBrowserWebRtcTransport({
            cloud,
            hubId: pairing.hubId,
            deviceId: pairing.deviceId,
            onLeaseRenewed(lease) {
              setConnection({ status: 'connected', leaseExpiresAt: lease.expiresAt });
            },
            onRevoked() {
              setConnection({ status: 'revoked', noiseVerified: false, leaseExpiresAt: null });
            },
          });
          leaseExpires = rtc.leaseExpiresAt;
          l0 = rtc;
        }

        // The same hublink session layer as the desktop's: Noise IK, then
        // hublink's multiplexer, the operations being the Hub's own routes.
        const session = await openMobileHublinkSession(l0, {
          staticKeyPair: {
            privateKey: deviceKeys.noisePrivateKey,
            publicKey: deviceKeys.noisePublicKeyRaw,
          },
          pinnedHubPubkey: pairing.hubPubkey,
        });
        if (session.noise.mode !== 'normal') {
          // The Hub takes only a pair request from a device it does not know.
          session.close('not_paired');
          setConnection({ status: 'disconnected', noiseVerified: false });
          setStatusMessage(t('status.notPaired'));
          return;
        }

        sessionRef.current = session;
        opsRef.current!.attachLink(new HubOpsLink(session, { hubId: pairing.hubId }));
        session.onClose(() => {
          if (sessionRef.current === session) {
            sessionRef.current = null;
            setConnection({ status: 'disconnected', noiseVerified: false });
          }
        });

        setConnection({
          status: 'connected',
          transportKind: session.transportKind === 'wss' ? 'wss' : 'rtc',
          noiseVerified: true,
          leaseExpiresAt: leaseExpires,
        });
      } catch (err) {
        setConnection({ status: 'disconnected', noiseVerified: false });
        setStatusMessage(err instanceof Error ? err.message : String(err));
      }
    },
    [account, cloud, storage, connectWss, disconnectActiveHub, setActiveHub, setConnection, setStatusMessage],
  );

  const handleSendOtp = async (email: string) => {
    await cloud.sendEmailOtp(email);
  };

  const handleVerifyOtp = async (email: string, code: string) => {
    const auth = await cloud.verifyEmailOtp(email, code);
    disconnectActiveHub();
    opsRef.current?.replaceUncertainActions([]);
    setAccount(auth.account);
    const saved = await loadPairings(auth.account.id);
    setPairings(saved);
    if (saved.length > 0) setActiveHub(saved[0]!.hubId);
  };

  const handleLogout = async () => {
    pairingAbortRef.current?.abort();
    pairingAbortRef.current = null;
    disconnectActiveHub();
    opsRef.current?.replaceUncertainActions([]);
    try {
      await cloud.logout();
    } catch {
      // ignore network error on logout
    }
    setAccount(null);
    // The Hubs paired directly stay.
    const direct = await loadPairings(null);
    setPairings(direct);
    if (direct.length > 0) setActiveHub(direct[0]!.hubId);
  };

  /** Shows a Hub just paired as the active one. */
  const showPairedHub = async (hubId: string) => {
    setPairings(await loadPairings(useMobileStore.getState().account?.id ?? null));
    if (hubId !== useMobileStore.getState().activeHubId) {
      disconnectActiveHub();
      opsRef.current?.replaceUncertainActions([]);
      setActiveHub(hubId);
    }
  };

  /** Pairs with what a QR code or a pasted text holds: a pairing offer is
   * paired directly with the Hub by its code over WSS, with no account; a
   * version 1 QR payload goes through the signed-in cloud account. */
  const handlePair = async (raw: string, deviceName: string, onProgress: (progress: PairingProgress) => void) => {
    pairingAbortRef.current?.abort();
    const ac = new AbortController();
    pairingAbortRef.current = ac;

    try {
      const input = readPairingInput(raw, Date.now());
      if (input.kind === PairingInputKind.Offer) {
        const pairing = await pairWithOffer({
          offer: input.offer,
          store: storage,
          deviceName,
          signal: ac.signal,
          onProgress,
          connect: connectWss,
        });
        await showPairedHub(pairing.hubId);
        void connectToHub(pairing);
        return;
      }

      if (!account) throw new DirectPairingError(DirectPairingErrorCode.SignInRequired, 'a cloud QR payload needs a signed-in account');
      const qr = input.qr;
      onProgress({ stage: CloudPairingStage.Claiming });
      const claimed = await claimQrPairing({
        cloud,
        store: storage,
        accountId: account.id,
        qr,
        deviceName,
      });

      let confirmedSession = claimed.session;
      if (confirmedSession.status !== 'confirmed') {
        onProgress({ stage: CloudPairingStage.WaitingConfirm });
        confirmedSession = await waitForPairingConfirmation({
          cloud,
          sessionId: qr.sessionId,
          expiresAt: qr.expiresAt,
          ...(pairingPollIntervalMs !== undefined ? { pollIntervalMs: pairingPollIntervalMs } : {}),
          signal: ac.signal,
        });
      }

      await finalizeConfirmedPairing({
        store: storage,
        accountId: account.id,
        qr,
        confirmedSession,
        deviceName,
        pushPubkey: claimed.pushKey.publicKeyB64Url,
      });
      await showPairedHub(qr.hubId);
      onProgress({ stage: CloudPairingStage.Confirmed });
    } finally {
      if (pairingAbortRef.current === ac) {
        pairingAbortRef.current = null;
      }
    }
  };

  const handleCancelPair = () => {
    pairingAbortRef.current?.abort();
  };

  /** Forgets a pairing on this phone; the Hub's administrator revokes the device on the Hub. */
  const handleRemovePairing = async (pairing: HubPairingRecord) => {
    const { hubId } = pairing;
    if (activeHubId === hubId) {
      disconnectActiveHub();
      opsRef.current?.replaceUncertainActions([]);
    }
    await storage.purgeHubNamespace(pairing.accountId, hubId);
    const updated = await loadPairings(account?.id ?? null);
    setPairings(updated);
    if (activeHubId === hubId) setActiveHub(updated[0]?.hubId ?? null);
  };

  // Web Push is relayed by the cloud: only for pairings of the signed-in account.
  const handleEnablePush = async (pairing: HubPairingRecord) => {
    if (!account || !vapidPublicKey || pairing.accountId !== account.id) return;
    await subscribeWebPush({
      cloud,
      store: storage,
      accountId: account.id,
      hubId: pairing.hubId,
      deviceId: pairing.deviceId,
      vapidPublicKey,
    });
    setPairings(await loadPairings(account.id));
  };

  const handleDisablePush = async (pairing: HubPairingRecord) => {
    if (!account || !pairing.pushRoutingId || pairing.accountId !== account.id) return;
    await unsubscribeWebPush({
      cloud,
      store: storage,
      accountId: account.id,
      hubId: pairing.hubId,
      routingId: pairing.pushRoutingId,
    });
    setPairings(await loadPairings(account.id));
  };

  const handleSendChat = (text: string) => {
    const chatId = selectedChatId ?? 'default';
    setQueueError(null);
    try {
      const { promise } = opsRef.current!.sendChatMessage(chatId, text, 'local');
      appendChatMessage({
        id: `local_${Date.now()}`,
        chatId,
        role: 'user',
        text,
        timestamp: Date.now(),
      });
      setChatDraft(chatId, '');
      void promise.catch((err) => {
        if (!(err instanceof MobileActionUncertainError)) {
          setQueueError(err instanceof Error ? err.message : String(err));
        }
      });
    } catch (err) {
      setQueueError(err instanceof BoundedQueueFullError ? t('chat.queueFull') : String(err));
    }
  };

  const handleApproval = (approvalId: string, decision: 'approve' | 'deny', chatId = selectedChatId ?? 'default', machineId = 'local') => {
    setQueueError(null);
    try {
      const { promise } = opsRef.current!.submitApproval({ machineId, chatId, approvalId, decision });
      void promise
        .then((reply) => {
          if (reply.ok) updateApprovalStatus(approvalId, decision === 'approve' ? 'approved' : 'denied');
        })
        .catch((err) => {
          if (err instanceof MobileActionUncertainError) {
            updateApprovalStatus(approvalId, 'uncertain');
          }
        });
    } catch (err) {
      setQueueError(err instanceof BoundedQueueFullError ? t('chat.queueFull') : String(err));
    }
  };

  const handleQuickApproval = (item: AttentionInboxItem, decision: 'approve' | 'deny') => {
    if (!item.approvalId) return;
    handleApproval(item.approvalId, decision, item.chatId ?? 'default', item.machineId);
  };

  const handleTerminalInput = (terminalId: string, data: string) => {
    setQueueError(null);
    const pane = terminals.find((term) => term.id === terminalId);
    try {
      const { promise } = opsRef.current!.sendTerminalInput(pane?.machineId ?? 'local', terminalId, data);
      void promise.catch(() => {});
    } catch (err) {
      setQueueError(err instanceof BoundedQueueFullError ? t('terminal.queueFull') : String(err));
    }
  };

  const activePairing = pairings.find((p) => p.hubId === activeHubId) ?? null;
  const unreadAttention = inbox.filter((i) => !i.seen && (i.kind === 'blocked' || i.kind === 'approval')).length;
  const isConnected = connectionStatus === 'connected';
  const nextLocale: Locale = locale === 'en' ? 'zh-CN' : 'en';

  return (
    <div className="mobile-shell" data-locale={locale}>
      <header className="top-bar">
        <div className="brand-pill">
          <img className="brand-logo" src="/icon.svg" alt={APP_NAME} />
          <button type="button" className="hub-chip" onClick={() => setTab('hubs')}>
            <span className={`status-dot ${connectionStatus}`} />
            <span>{activePairing ? activePairing.hubName : APP_NAME}</span>
          </button>
        </div>

        <div className="top-actions">
          <button type="button" className="icon-btn" aria-label={t('settings.language')} onClick={() => setLocaleChoice(nextLocale)}>
            {locale === 'en' ? '中文' : 'EN'}
          </button>
          <button type="button" className="icon-btn" aria-label={t('settings.theme')} onClick={toggleTheme}>
            {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
          </button>
        </div>
      </header>

      <div className="connection-strip">
        <div className="badge-row">
          <span className={`pill ${isConnected ? 'ok' : connectionStatus === 'revoked' ? 'danger' : ''}`}>
            {t(`status.${connectionStatus}`)}
          </span>
          {transportKind && <span className="pill">{t(`status.transport.${transportKind}`)}</span>}
          {noiseVerified && (
            <span className="pill ok">
              <ShieldCheck size={11} />
              {t('status.noiseVerified')}
            </span>
          )}
        </div>
        {statusMessage && <span className="error-text">{statusMessage}</span>}
      </div>

      <UncertainBanner
        items={uncertainActions}
        connected={isConnected}
        onExplicitRetry={(id) => {
          try {
            const { promise } = opsRef.current!.explicitlyResendUncertainAction(id);
            void promise.catch(() => {});
          } catch (err) {
            setQueueError(err instanceof Error ? err.message : String(err));
          }
        }}
        onDismiss={(id) => {
          opsRef.current!.dismissUncertainAction(id);
        }}
      />

      {tab === 'inbox' && (
        <InboxView
          items={inbox}
          connected={isConnected}
          onOpenChat={(chatId) => {
            selectChat(chatId);
            setTab('chat');
          }}
          onOpenTerminal={(termId) => {
            selectTerminal(termId);
            setTab('terminal');
          }}
          onMarkSeen={(id) => {
            markInboxSeenLocal(id);
            const item = inbox.find((i) => i.id === id);
            if (isConnected && item?.chatId && item.seq) {
              try {
                void opsRef.current!.markInboxSeen(item.machineId, item.chatId, item.seq).promise.catch(() => {});
              } catch {
                // ignore if queue full
              }
            }
          }}
          onQuickApproval={handleQuickApproval}
        />
      )}

      {tab === 'chat' && (
        <ChatView
          chatId={selectedChatId}
          messages={chatMessages}
          draft={chatDrafts[selectedChatId ?? 'default'] ?? ''}
          connected={isConnected}
          queueError={queueError}
          onDraftChange={(val) => setChatDraft(selectedChatId ?? 'default', val)}
          onSend={handleSendChat}
          onApprovalDecision={(approvalId, decision) => handleApproval(approvalId, decision)}
        />
      )}

      {tab === 'terminal' && (
        <TerminalView
          terminals={terminals}
          selectedTerminalId={selectedTerminalId}
          connected={isConnected}
          queueError={queueError}
          onSelectTerminal={selectTerminal}
          onSendInput={handleTerminalInput}
        />
      )}

      {tab === 'hubs' && (
        <HubsView
          account={account}
          pairings={pairings}
          activeHubId={activeHubId}
          namespaceAccountId={namespaceAccountId}
          leaseExpiresAt={leaseExpiresAt}
          connected={isConnected}
          onSendOtp={handleSendOtp}
          onVerifyOtp={handleVerifyOtp}
          onLogout={handleLogout}
          onPair={handlePair}
          onCancelPair={handleCancelPair}
          onSelectHub={(hubId) => {
            if (hubId !== activeHubId) {
              disconnectActiveHub();
              opsRef.current?.replaceUncertainActions([]);
            }
            setActiveHub(hubId);
          }}
          onConnectHub={connectToHub}
          onDisconnectHub={disconnectActiveHub}
          onRemovePairing={handleRemovePairing}
          onEnablePush={handleEnablePush}
          onDisablePush={handleDisablePush}
        />
      )}

      <nav className="bottom-nav" aria-label={APP_NAME}>
        {(
          [
            { id: 'inbox', label: t('nav.inbox'), icon: Inbox, badge: unreadAttention },
            { id: 'chat', label: t('nav.chat'), icon: MessageSquare, badge: 0 },
            { id: 'terminal', label: t('nav.terminal'), icon: TerminalIcon, badge: 0 },
            { id: 'hubs', label: t('nav.hubs'), icon: Server, badge: 0 },
          ] as Array<{ id: MobileTab; label: string; icon: typeof Inbox; badge: number }>
        ).map((item) => {
          const Icon = item.icon;
          return (
            <button key={item.id} type="button" className={`nav-item ${tab === item.id ? 'active' : ''}`} onClick={() => setTab(item.id)}>
              <Icon size={19} />
              <span>{item.label}</span>
              {item.badge > 0 && <span className="nav-badge">{item.badge}</span>}
            </button>
          );
        })}
      </nav>
    </div>
  );
}

// Thin React adapter around MobileHubController using useSyncExternalStore.
import { activeNamespace } from '../state/pairing.ts';
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { ConnectWss, MobileCloudClient } from '../auth/index.ts';
import type { MobileRuntimeConfig } from '../config.ts';
import type { MobileOpsClient } from '../ops/index.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import type { MobileNamespaceStore } from '../storage/index.ts';
import {
  FOREGROUND_REFRESH_MS,
  MobileHubController,
  STALE_LAYOUT_MS,
  type CloudAuthState,
  type ConnectRtc,
  type HubSyncMode,
  type MobileHubSnapshot,
} from './hubController.ts';

export { FOREGROUND_REFRESH_MS, MobileHubController, STALE_LAYOUT_MS };
export type { CloudAuthState, ConnectRtc, HubSyncMode, MobileHubSnapshot };

export interface UseMobileHubOptions {
  readonly injectedCloud?: MobileCloudClient | null;
  readonly injectedStore?: MobileNamespaceStore;
  readonly onOpsClientReady?: (client: MobileOpsClient) => void;
  readonly injectedConnectWss?: ConnectWss;
  readonly injectedConnectRtc?: ConnectRtc;
  readonly loadConfig?: () => Promise<MobileRuntimeConfig>;
  readonly autoConnect: boolean;
}

export function useMobileHub({
  injectedCloud,
  injectedStore,
  onOpsClientReady,
  injectedConnectWss,
  injectedConnectRtc,
  loadConfig,
  autoConnect,
}: UseMobileHubOptions) {
  const controller = useMemo(
    () =>
      new MobileHubController({
        injectedCloud,
        injectedStore,
        injectedConnectWss,
        injectedConnectRtc,
        loadConfig,
        autoConnect,
      }),
    [injectedCloud, injectedStore, injectedConnectWss, injectedConnectRtc, loadConfig, autoConnect],
  );

  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);

  useEffect(() => {
    controller.start();
    return () => controller.dispose();
  }, [controller]);

  useEffect(() => {
    onOpsClientReady?.(controller.ops);
  }, [controller, onOpsClientReady]);

  const namespaceAccountId = useMobileStore(activeNamespace)?.accountId ?? null;

  return {
    ...snapshot,
    controller,
    storage: controller.storage,
    connectWss: controller.connectWss,
    ops: controller.ops,
    namespaceAccountId,
    setCloudAuthState: controller.setCloudAuthState,
    retryCloudBoot: controller.retryCloudBoot,
    setMfaPending: controller.setMfaPending,
    refreshDirectoryHubs: controller.refreshDirectoryHubs,
    setNotifyPerm: controller.setNotifyPerm,
    setQueueError: controller.setQueueError,
    loadPairings: controller.loadPairings,
    syncAllHubData: controller.syncAllHubData,
    loadMachineChats: controller.loadMachineChats,
    openChatSession: controller.openChatSession,
    openTerminalSession: controller.openTerminalSession,
    disconnectActiveHub: controller.disconnectActiveHub,
    connectToHub: controller.connectToHub,
  };
}

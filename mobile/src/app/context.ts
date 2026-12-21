// What the app's screens act with: the Hub connection, pairing and sign-in,
// and the actions on the sessions (App.tsx provides them).
import { createContext, useCallback, useContext, useSyncExternalStore } from 'react';
import type { MobileOpsClient } from '../ops/index.ts';
import type { usePairingAndAuth } from './usePairingAndAuth.ts';
import type { useMobileHub } from './useMobileHub.ts';
import type { useSessionActions } from './useSessionActions.ts';

export interface AppServices {
  readonly hub: ReturnType<typeof useMobileHub>;
  readonly auth: ReturnType<typeof usePairingAndAuth>;
  readonly session: ReturnType<typeof useSessionActions>;
}

export const AppContext = createContext<AppServices | null>(null);

export function useApp(): AppServices {
  const app = useContext(AppContext);
  if (!app) throw new Error('useApp outside App');
  return app;
}

/** A replacement may connect in the same turn the old link disconnected. */
export function useConnectionId(ops: MobileOpsClient) {
  const subscribe = useCallback((changed: () => void) => ops.onConnection(changed), [ops]);
  return useSyncExternalStore(subscribe, () => ops.connectionId);
}

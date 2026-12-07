// What the app's screens act with: the Hub connection, pairing and sign-in,
// and the actions on the sessions (App.tsx provides them).
import { createContext, useContext } from 'react';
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

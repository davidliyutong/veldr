import type { RemoteSessionProvider } from './remoteRouter';

// Inspection belongs to this encrypted session, even when a later session
// connects to the same hub with the same account.
export function pairedInspection(hub: string, sessions: RemoteSessionProvider) {
  const { state, session: peer } = sessions.snapshot(hub);
  if (state !== 'connected' || !peer.encrypted || peer.mode !== 'normal' || !peer.handshakeHash) return;
  return () => {
    const snap = sessions.snapshot(hub);
    return snap.state === 'connected' && snap.session === peer;
  };
}

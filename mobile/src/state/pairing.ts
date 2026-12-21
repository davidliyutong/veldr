import type { CloudUser } from '../auth/cloudClient.ts';
import { LOCAL_ACCOUNT_ID, samePairing, type HubPairingRecord } from '../storage/idb.ts';

/** The isolated `(accountId, hubId)` namespace of the active Hub: the account
 * of its pairing (a cloud account, or LOCAL_ACCOUNT_ID for a Hub paired
 * directly). A hub id alone cannot identify a pairing. */
interface Selection {
  readonly pairings: readonly HubPairingRecord[];
  readonly activeHubId: string | null;
  readonly account: CloudUser | null;
  readonly activePairingKey?: string | null;
}

export function activeNamespace(s: Selection): HubPairingRecord | null {
  if (!s.activeHubId) return null;
  return (
    s.pairings.find(
      (p) =>
        (!s.activePairingKey || p.nsKey === s.activePairingKey) &&
        p.hubId === s.activeHubId &&
        !p.revoked &&
        (p.accountId === LOCAL_ACCOUNT_ID || p.accountId === s.account?.id),
    ) ?? null
  );
}

// Never infer the generation of a draft written by a previous release.
// Keep its key until a new pairing explicitly takes over the namespace.
export function hubScope(pairing: HubPairingRecord): string {
  const { accountId, hubId, pairingGeneration, viewScopeVersion } = pairing;
  if (viewScopeVersion === undefined) return accountId + '/' + hubId;
  return JSON.stringify([accountId, hubId, pairingGeneration]);
}

export function isSelected(s: Selection, pairing: HubPairingRecord) {
  const active = activeNamespace(s);
  return !!active && samePairing(active, pairing);
}

export function pairingIdentity(pairing: HubPairingRecord) {
  return JSON.stringify([pairing.nsKey, pairing.pairingGeneration, pairing.pairedAt]);
}

/** A renewal can replace the registration without replacing the pairing. */
export function samePushTarget(a: HubPairingRecord, b: HubPairingRecord) {
  return samePairing(a, b) && a.pushRoutingId === b.pushRoutingId && a.routingGeneration === b.routingGeneration;
}

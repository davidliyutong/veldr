// Keeping a paired Hub's own name current (`model/hubName.ts` shows it):
// the Hub tells it on every connection (`hub.info`: `hub_name` of
// `GET /api/backend/config`), so a pairing that kept none, or the Hub's id
// in its place (a cloud pairing of an earlier release), is named once the
// Hub is reached, with no migration of what is stored; a Hub of an earlier
// release tells none, and a Hub published in the Cloud directory is named
// by the directory meanwhile, else by its host's name, which its machines
// tell. The name the user gave a Hub on this phone is never touched here.
import type { CloudDirectoryHub } from '../auth/index.ts';
import { hostNameOfMachines, hubNameOfConfig, ownHubName } from '../model/hubName.ts';
import type { MobileOpsClient } from '../ops/index.ts';
import { levelsOfConfig, useMobileStore } from '../state/mobileStore.ts';
import type { HubPairingRecord, MobileNamespaceStore } from '../storage/index.ts';
import { cleanHubName } from '../../../backend/shared/proto/pairing/offer.ts';

/** Shows a pairing changed in storage in the store's list of pairings. */
export function showPairing(updated: HubPairingRecord): void {
  const { pairings, setPairings } = useMobileStore.getState();
  if (!pairings.some((p) => p.nsKey === updated.nsKey)) return;
  setPairings(pairings.map((p) => (p.nsKey === updated.nsKey ? updated : p)));
}

/** Reads what the connected Hub of pairing tells of itself: keeps its name
 * when it changed (nothing when the Hub tells none or the read fails), and
 * the user's levels there (useMobileStore's levels). */
export async function learnHubName(storage: MobileNamespaceStore, ops: MobileOpsClient, pairing: HubPairingRecord): Promise<void> {
  const reply = await ops.call('hub.info').promise.catch(() => null);
  if (reply?.ok && useMobileStore.getState().activeHubId === pairing.hubId)
    useMobileStore.getState().setLevels(levelsOfConfig(reply.result));
  const name = reply?.ok ? hubNameOfConfig(reply.result) : undefined;
  if (!name) {
    // A Hub of an earlier release, still nameless: its host's name, kept
    // apart from its own, which replaces it once the Hub tells one.
    if (!reply?.ok || ownHubName(pairing)) return;
    const machines = await ops.call('machines.list').promise.catch(() => null);
    const hostName = machines?.ok ? hostNameOfMachines(machines.result) : undefined;
    if (!hostName || hostName === pairing.hostName) return;
    const named = await storage.renamePairing(pairing.accountId, pairing.hubId, { hostName }).catch(() => undefined);
    if (named) showPairing(named);
    return;
  }
  const updated = await storage.renamePairing(pairing.accountId, pairing.hubId, { hubName: name }).catch(() => undefined);
  if (updated) showPairing(updated);
}

/** Names the cloud pairings of accountId that have no name of their Hub's
 * own by the Cloud directory's entry of the same Hub and key. */
export async function adoptDirectoryNames(
  storage: MobileNamespaceStore,
  accountId: string,
  pairings: readonly HubPairingRecord[],
  hubs: readonly CloudDirectoryHub[],
): Promise<void> {
  for (const p of pairings) {
    if (p.accountId !== accountId || ownHubName(p)) continue;
    const listed = hubs.find((h) => h.hubId === p.hubId && h.hubPubkey === p.hubPubkey);
    const name = listed && cleanHubName(listed.name);
    if (!name) continue;
    const updated = await storage.renamePairing(p.accountId, p.hubId, { hubName: name }).catch(() => undefined);
    if (updated) showPairing(updated);
  }
}

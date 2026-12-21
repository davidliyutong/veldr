// Ending a pairing's lock-screen notifications when the phone forgets the
// pairing (Remove) or the Cloud account (Sign out)
// (docs/features/53-mobile-pwa.md#notifications). Three parties hold a part
// of them: the Hub its target (the routing id), the Cloud the registration
// of that routing id, the browser the subscription behind it. Every
// pairing of one account on this phone is one Cloud device, so its Hubs
// share one routing id per browser subscription.
//
// - The Hub, when connected, is told first (`push.clearTarget`).
// - The Cloud's registration is ended when no other pairing of the account
//   uses the routing id; the Cloud then answers the Hub's relays 410 and
//   the Hub disables the target. One the Cloud could not be asked to end
//   (offline, signed out) is kept to be ended later, at most
//   PENDING_MAX of them for at most PENDING_DAYS.
// - A routing id other Hubs share, whose Hub could not be told, is taken
//   from it by a new browser subscription (`rotate`): the other pairings
//   register it and tell their Hubs when they next connect.
// - The browser's subscription ends once no pairing has a routing id: the
//   push service then refuses the Cloud's deliveries, which disables the
//   registration (cloud/src/core/push.ts), whatever else failed.
import { CloudApiError } from '../auth/cloudClient.ts';
import { LOCAL_ACCOUNT_ID, type HubPairingRecord, type MobileNamespaceStore, type PendingPushUnregistration } from '../storage/idb.ts';
import { renewPushSubscription, type PushSubscriptionApi, type PushSubscriptionKeys, type PushTargetOps } from './hubTarget.ts';

/** Registrations kept to be ended later, at most. */
export const PENDING_MAX = 16;
/** Days a registration is kept to be ended later; the browser's
 * subscription, ended with the last routing id, covers what is dropped. */
export const PENDING_DAYS = 30;
/** How long the Hub is given to clear its target before the phone goes on. */
export const CLEAR_TARGET_MS = 2500;

const DAY_MS = 86_400_000;

/** What became of a forgotten pairing's notifications. */
export type ForgetOutcome = 'none' | 'kept' | 'unregistered' | 'pending' | 'rotated';

/** Tells the connected Hub to forget this phone's target; false when it did
 * not answer yes in time. */
export async function clearHubTarget(ops: PushTargetOps | null | undefined, ms = CLEAR_TARGET_MS): Promise<boolean> {
  if (!ops) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const reply = await Promise.race([
      ops.invoke('push.clearTarget', {}).promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
    return reply?.ok === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Ends a routing id's registration with the Cloud; one it no longer has
 * counts as ended. Returns false when the Cloud could not be asked. */
async function endRegistration(cloud: PushSubscriptionApi | null, routingId: string): Promise<boolean> {
  if (!cloud) return false;
  try {
    await cloud.unregisterPushSubscription(routingId);
    return true;
  } catch (err) {
    return err instanceof CloudApiError && err.status === 404;
  }
}

/** Keeps a registration to be ended later, within the bounds. */
async function defer(store: MobileNamespaceStore, entry: PendingPushUnregistration): Promise<void> {
  await store.updatePendingPushUnregistrations((current) => {
    const list = current.filter(
      (e) => !(e.accountId === entry.accountId && e.routingId === entry.routingId) && entry.since - e.since < PENDING_DAYS * DAY_MS,
    );
    list.push({ ...entry, generation: crypto.randomUUID() });
    return list.slice(-PENDING_MAX);
  });
}

export interface ForgetPushInput {
  readonly store: MobileNamespaceStore;
  /** The Cloud signed in to the pairing's account; null when it is not. */
  readonly cloud: PushSubscriptionApi | null;
  /** The pairing as stored before it was forgotten (its record already
   * deleted, or its routing id cleared). */
  readonly pairing: HubPairingRecord;
  /** The Hub cleared its target itself. */
  readonly hubTold: boolean;
  /** A new browser subscription in place of the one the routing id is of
   * (the old one ended first); null when it cannot be made. */
  readonly rotate?: () => Promise<PushSubscriptionKeys | null>;
  /** Ends the browser's subscription. */
  readonly release?: () => Promise<void>;
  readonly now?: () => number;
}

/**
 * Ends what is left of a forgotten pairing's notifications, once its own
 * record is gone: the Cloud's registration (or kept to be ended later), or
 * the routing id taken from the Hubs that share it, and the browser's
 * subscription once no pairing needs it.
 */
export async function forgetPairingPush(input: ForgetPushInput): Promise<ForgetOutcome> {
  const { store, pairing } = input;
  const routingId = pairing.pushRoutingId;
  if (pairing.accountId === LOCAL_ACCOUNT_ID || !routingId) return 'none';
  const routed = (await store.listAllPairings()).filter((p) => p.accountId !== LOCAL_ACCOUNT_ID && p.pushRoutingId && !p.revoked);
  const shared = routed.some((p) => p.accountId === pairing.accountId && p.pushRoutingId === routingId);
  let outcome: ForgetOutcome;
  if (shared) {
    if (input.hubTold || !input.cloud || !input.rotate) return 'kept';
    await renewPushSubscription({ store, cloud: input.cloud, subscription: input.rotate });
    // The routing id no pairing has now is ended with the others' renewal;
    // one whose renewal failed lost its routing id, its notifications off.
    outcome = 'rotated';
  } else if (await endRegistration(input.cloud, routingId)) {
    outcome = 'unregistered';
  } else {
    await defer(store, { accountId: pairing.accountId, routingId, since: (input.now ?? Date.now)() });
    outcome = 'pending';
  }
  const left = (await store.listAllPairings()).some((p) => p.accountId !== LOCAL_ACCOUNT_ID && p.pushRoutingId && !p.revoked);
  if (!left) await input.release?.().catch(() => {});
  return outcome;
}

/**
 * Signing out: every pairing of accountId loses its routing id (their
 * notifications show as off when the user signs in again), and each routing
 * id's Cloud registration is ended, or kept to be ended later; the
 * browser's subscription ends once no pairing needs it. The connected
 * Hub is told by the caller first. Returns how many routing ids were kept
 * to be ended later.
 */
export async function forgetAccountPush(input: {
  readonly store: MobileNamespaceStore;
  readonly cloud: PushSubscriptionApi | null;
  readonly accountId: string;
  readonly release?: () => Promise<void>;
  readonly now?: () => number;
}): Promise<number> {
  const { store, accountId } = input;
  if (accountId === LOCAL_ACCOUNT_ID) return 0;
  const ids = new Set<string>();
  for (const pairing of await store.listPairingsForAccount(accountId)) {
    const removed = await store.clearPushForSignOut(pairing);
    if (removed) ids.add(removed);
  }
  for (const current of await store.listPairingsForAccount(accountId)) {
    if (current.pushRoutingId) ids.delete(current.pushRoutingId);
  }
  let deferred = 0;
  for (const routingId of ids) {
    if (await endRegistration(input.cloud, routingId)) continue;
    await defer(store, { accountId, routingId, since: (input.now ?? Date.now)() });
    deferred++;
  }
  const left = (await store.listAllPairings()).some((p) => p.accountId !== LOCAL_ACCOUNT_ID && p.pushRoutingId && !p.revoked);
  if (!left) await input.release?.().catch(() => {});
  return deferred;
}

/**
 * Ends the registrations of accountId kept to be ended later, now that its
 * Cloud is signed in again; drops those too old. Returns how many are left.
 */
export async function retryPendingUnregistrations(input: {
  readonly store: MobileNamespaceStore;
  readonly cloud: PushSubscriptionApi | null;
  readonly accountId: string;
  readonly now?: () => number;
}): Promise<number> {
  const now = (input.now ?? Date.now)();
  const pending = await input.store.getPendingPushUnregistrations();
  if (pending.length === 0) return 0;
  // A routing id a pairing uses again (the user switched notifications back
  // on meanwhile) is no longer to be ended.
  const inUse = new Set(
    (await input.store.listAllPairings()).filter((p) => p.accountId === input.accountId && p.pushRoutingId).map((p) => p.pushRoutingId!),
  );
  const done: PendingPushUnregistration[] = [];
  for (const e of pending) {
    if (
      now - e.since >= PENDING_DAYS * DAY_MS ||
      (e.accountId === input.accountId && (inUse.has(e.routingId) || (await endRegistration(input.cloud, e.routingId))))
    )
      done.push(e);
  }
  // An offline removal may enqueue the same route again during the network call.
  return input.store.updatePendingPushUnregistrations((current) =>
    current.filter(
      (entry) =>
        !done.some(
          (e) =>
            e.accountId === entry.accountId &&
            e.routingId === entry.routingId &&
            e.since === entry.since &&
            e.generation === entry.generation,
        ),
    ),
  );
}

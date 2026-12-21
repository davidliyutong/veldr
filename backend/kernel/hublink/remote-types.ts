export {
  RemoteErrorCode,
  type CloudLoginPending,
  type RemoteCloudUser,
  type RemoteCloudStatus,
  type RemoteStatus,
} from '../../../packages/hub-contract/src/remote.ts';

/** What the hublink server accepts beyond paired devices on client.sock. */
export interface HublinkPolicy {
  /** Connections relayed by `<slug> dial` (DIAL_RELAY_MAGIC, SSH); refused with `ssh_disabled` when off. */
  relay: boolean;
  /** Unknown devices may submit a pair request without a code (over a relay or client.sock). */
  pairingRequests: boolean;
  /** Unknown devices may pair with a one-time code (over any transport). */
  pairingCode: boolean;
}

/** Where a pairing offer says the hub can be reached (PairingOffer's wss and ssh). */
export interface OfferEndpoints {
  wss?: { url: string; pin?: string }[];
  ssh?: { user?: string; host?: string; instance?: string; bin?: string };
}

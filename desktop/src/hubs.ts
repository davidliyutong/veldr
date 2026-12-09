// Desktop remote mode Hub store, device X25519 identity, SSH pairing, pairing
// by code (hubPairing.ts), dialing over SSH and WSS, orphan `hub-*` partition
// cleanup, hublink session lifecycle, and multi-hub background notification
// aggregation (PLAN.md §6.1, §6.3, §6.6, §7, §8.1; docs/features/46-remote-mode.md).
export { RemoteHubManager } from './hubs/connections';
export { DeviceKeyStore, type DeviceIdentity, type DeviceKeyStoreOptions } from './hubs/deviceKey';
export {
  dialWss,
  formatRemoteAgentNotification,
  HubDialError,
  HubDialErrorCode,
  hubDialErrorCode,
  lookupHubIdOver,
  parseRevokedCloseReason,
  remotePairCommand,
  runSystemSshPair,
  sshPairArgs,
  TLS_DIAL_FAILURES,
  type WssDialOptions,
} from './hubs/dial';
export { cleanupOrphanedHubDirs, HubsStore, removeHubPartitionDir } from './hubs/persistence';
export {
  CLIENT_HUBLINK_CAPS,
  DEVICE_KEY_FILE,
  HUBS_FILE,
  HubKeyMismatchError,
  isKnownAddressKind,
  MAX_PAIRED_HUBS,
  normalizePubkeyHex,
  pubkeyHexToBytes,
  type FormattedRemoteAgentNotification,
  type HubTransportDialer,
  type OfferPairingTiming,
  type RemoteHubAgentEvent,
  type RemoteHubManagerOptions,
  type SshPairCommandResult,
  type SshPairRunner,
  type StoredHubRecord,
} from './hubs/types';

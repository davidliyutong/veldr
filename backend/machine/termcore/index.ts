// Barrel exports for the in-node terminal core (`InternalTerminalCore`),
// native per-PTY holder client, SQLite store, VT/OSC state tracker, event bus,
// and direct detached helper runner.
export { InternalTerminalCore, type InternalTerminalCoreOptions } from './server.ts';
export { TermcoreStore, termcoreDbPath, type PersistedTerminal, type SetDocResult, type StoredDoc } from './store.ts';
export {
  VtTracker,
  parseOsc7Cwd,
  parseOsc7501,
  resolveForeground,
  type ParsedOsc7501,
  type StatusSnapshot,
  type VtFeedDelta,
} from './vt.ts';
export {
  EventBus,
  EventSubscription,
  filterTerminals,
  terminalMatchesFilter,
  type BusEvent,
  type EventBusOptions,
  type EventType,
  type SubscriberSink,
} from './events.ts';
export {
  helperMetaPath,
  killDetachedHelper,
  runDetachedHelper,
  type DetachedHelperOptions,
  type DetachedHelperRecord,
} from './detached.ts';
export {
  PTY_ALLOWED_SIGNALS,
  PTY_HOLDER_DEFAULT_EXIT_GRACE_MS,
  PTY_HOLDER_DEFAULT_RING_BYTES,
  PTY_HOLDER_HEADER_SIZE,
  PTY_HOLDER_MAX_PAYLOAD,
  PTY_HOLDER_PROTO_VERSION,
  PtyHolderClient,
  PtyMsgKind,
  attachPtyHolder,
  discoverHolders,
  encodeFrame,
  spawnPtyHolder,
  type AttachPtyHolderOptions,
  type DiscoverHoldersOptions,
  type DiscoveredHolder,
  type PtyExit,
  type PtyHolderInfo,
  type PtySignalName,
  type SpawnPtyHolderOptions,
} from './holder.ts';

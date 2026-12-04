// Shared IPC contract between the Electron desktop shell (main process and
// preload) and the web UI. Kept strictly free of imports so desktop preload,
// desktop main process, and the web UI can all import it directly without
// pulling runtime or bundler dependencies across process boundaries.
//
// Every IPC channel of window.desktopShell is declared in HOST_ENDPOINTS with:
//   - name: logical endpoint identifier
//   - channel: Electron IPC channel string
//   - kind: 'call' (renderer->main invoke), 'send' (renderer->main one-way),
//           or 'event' (main->renderer push)
//   - windows: allowed app window kinds ('main', 'detached')
//   - modes: allowed hub modes ('local' integrated vs 'remote')
//   - platforms (optional): allowed OS platforms ('darwin', 'win32', 'linux')
//   - params / result: runtime schemas with explicit parameter limits
//
// Both the window.desktopShell TypeScript interface and the main-process /
// preload argument decoders are derived from HOST_ENDPOINTS.

export type HostWindow = 'main' | 'detached';
export type HostMode = 'local' | 'remote';
export type EndpointKind = 'call' | 'send' | 'event';
export type HostPlatform = 'darwin' | 'win32' | 'linux';

// ---- Wire data types ----

/** Folders opened with the app (dropped on its Dock icon) in one request,
 * and how many other items came with them. */
export interface OpenedFolders {
  folders: string[];
  skipped: number;
}

/** Where a notification click routes focus when activated. */
export type NotificationTarget =
  | { kind: 'pane'; machine: string; pane: string }
  | { kind: 'chat'; machine: string; chat: string; agent?: string }
  | { kind: 'panel'; panel: string };

/** Options for opening a tab in a standalone secondary window. */
export interface OpenTabWindowOptions {
  /** Machine id. */
  m: string;
  /** Pane key identifying the tab in the machine's layout. */
  pane: string;
  /** Optional screen position where the user released the dragged tab. */
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  /** Initial native window title. */
  title?: string;
}

/** Screen coordinate point in CSS/DIP screen pixels. */
export interface ScreenPoint {
  x: number;
  y: number;
}

/** Options accepted by the native desktop notification bridge. */
export interface DesktopNotificationOptions {
  title: string;
  body?: string;
  /** Deduplication tag: a new notification with the same tag replaces the old one. */
  tag?: string;
  silent?: boolean;
  urgency?: 'normal' | 'critical' | 'low';
  target?: NotificationTarget;
}

/** One process of the desktop app. */
export interface ProcessUsage {
  /** Electron's kind of process: "Browser" (the shell), "Tab" (a page),
   * "GPU", "Utility"… */
  type: string;
  /** A helper's name, when it has one. */
  name: string;
  /** Share of one processor since the last asking, in percent. */
  cpu: number;
  /** Memory in use, in bytes. */
  memory: number;
}

/** What the shell answers for a locked vault's unlock: the hub's unlock
 * entry it used and the relay, sealed for the hub with the key of this
 * launch, which the page only passes on. */
export interface DesktopUnlock {
  id: string;
  relay: string;
}

/** What the shell answers when an authenticator is added: the proof's MAC
 * (hex) and the relay that carries this install's unlock key to the hub. */
export interface DesktopEnroll {
  mac: string;
  relay: string;
}

export type CloseAnswer = 'asking' | 'close' | 'stay';
/** Why the shell asks a page about its unsaved changes: its window closes,
 * the app quits, or a hub switch replaces the window (the desktop shell). */
export type CloseReason = 'close' | 'quit' | 'switch';
export type SwipeKey = 'Meta' | 'Alt';
export type VerifyKind = 'touchid' | 'hello' | null;

/** Static integrated window title bar metadata (macOS). */
export interface DesktopTitlebarMeta {
  /** Which platform's integrated chrome the window uses. */
  kind: 'mac';
  /** Unzoomed window points to reserve on the left for the traffic lights. */
  inset: number;
  /** Minimum header row height in unzoomed window points. */
  minHeight: number;
  /** Extra top breathing space in unzoomed window points. */
  topSpace: number;
}

/** The desktop app's channels to its hub (desktop/src/frames.ts), present
 * as desktopChannels in every frame of the app's origin in the desktop
 * app, whose hub does not listen: what a WebSocket to the hub is in a
 * browser (lib/transport.ts). */
export interface DesktopChannels {
  /** Asks for a channel to the hub at path (with its query) offering the
   * WebSocket subprotocols; returns its id. Its MessagePort arrives as a
   * message to this window from its own origin, {[CHANNEL_PORT]: id} with
   * the port; the bridge's frames on it are
   * backend/hosts/desktop/bridge.ts's. */
  open(path: string, protocols: string[]): string;
}

/** The member of the window message that carries a channel's port. */
export const CHANNEL_PORT = 'desktopChannelPort';

/** Rectangle in CSS pixels relative to the host window's viewport. */
export interface ViewRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Error codes returned by native browser view operations. */
export type BrowserViewError =
  'unknown_profile' | 'deleted_profile' | 'invalid_url' | 'not_found' | 'limit_reached' | 'window_closed' | 'unavailable';

export type BrowserViewResult = { ok: true } | { ok: false; error: BrowserViewError };

/** Options for creating or registering a native browser WebContentsView. */
export interface BrowserCreateOptions {
  viewId: string;
  url: string;
  profile?: string;
  isApp?: boolean;
  /** The Web App the view shows (its id), whose icon a running page's favicon may give. */
  app?: string;
}

/** Placement update for a native browser WebContentsView (`null` hides it). */
export interface BrowserPlaceArgs {
  viewId: string;
  rect: ViewRect | null;
}

/** Navigation command for an existing native browser view. */
export interface BrowserNavigateArgs {
  viewId: string;
  url: string;
}

/** Destination window for reparenting an existing WebContentsView without reload. */
export type ReparentTarget = { window: 'main' } | { window: 'self' } | { window: 'detached'; m: string; pane: string };

/** Request to move an existing WebContentsView into another app window. */
export interface BrowserReparentArgs {
  viewId: string;
  target: ReparentTarget;
}

/** Load failure reported for a native browser view's main frame. */
export interface BrowserNavError {
  code?: number;
  text: string;
  url?: string;
}

/** Navigation state snapshot pushed from main process to host window. */
export interface BrowserNavState {
  viewId: string;
  url: string;
  title: string;
  favicon: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error?: BrowserNavError;
}

/** Popup tab opened by a browser view via window.open (inheriting opener's profile). */
export interface BrowserPopupOpen {
  viewId: string;
  openerViewId: string;
  url: string;
  profile?: string;
}

/** Notification that a popup browser view closed itself via window.close(). */
export interface BrowserPopupClosed {
  viewId: string;
  openerViewId?: string;
}

/** Focus event reported when a native browser WebContentsView receives keyboard focus. */
export interface BrowserViewFocus {
  viewId: string;
}

/** App shortcut intercepted in a native browser WebContentsView and forwarded to its host window. */
export interface BrowserShortcutEvent {
  viewId: string;
  stroke: string;
  key: string;
  code: string;
  meta: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

/** Request to find text in a native browser WebContentsView (`webContents.findInPage`). */
export interface BrowserFindInPageArgs {
  viewId: string;
  text: string;
  forward?: boolean;
  findNext?: boolean;
  matchCase?: boolean;
}

/** Action passed to Electron's `webContents.stopFindInPage`. */
export type BrowserStopFindAction = 'clearSelection' | 'keepSelection' | 'activateSelection';

/** Request to stop an active find-in-page session in a native browser view. */
export interface BrowserStopFindInPageArgs {
  viewId: string;
  action?: BrowserStopFindAction;
}

/** Match count and active ordinal pushed from Electron's `found-in-page` event. */
export interface BrowserFoundInPageEvent {
  viewId: string;
  activeMatchOrdinal: number;
  matches: number;
  finalUpdate: boolean;
}

/** Result of refreshing the main process's profile partition whitelist from /api/web-apps. */
export interface ProfileSyncResult {
  ok: boolean;
  profiles: string[];
}

/** A Web App's detected icon (`icon: {kind: 'auto'}`): a raster image's
 * `data:` URL, or '' when there is none (docs/features/45-web-apps.md). */
export interface WebAppIconUpdate {
  app: string;
  icon: string;
}

/** Every Web App's detected icon the main process holds. */
export interface WebAppIconList {
  icons: WebAppIconUpdate[];
}

/** The `data:` URL form of a Web App's icon: PNG, JPEG, ICO or WebP as plain
 * base64 (never SVG, which may carry script); backend/kernel/webapps/icons.ts. */
export const WEB_APP_ICON_DATA_URL_RE = /^data:image\/(?:png|jpeg|x-icon|vnd\.microsoft\.icon|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

/** Options for opening or registering an isolated-origin VS Code WebContentsView. */
export interface VscodeOpenArgs {
  viewId: string;
  machineId: string;
  folder?: string;
  hubId?: string;
}

/** Placement update for an isolated-origin VS Code WebContentsView (`null` hides it). */
export interface VscodePlaceArgs {
  viewId: string;
  rect: ViewRect | null;
}

/** Request to reparent an isolated-origin VS Code WebContentsView across windows. */
export interface VscodeReparentArgs {
  viewId: string;
  target: ReparentTarget;
}

/** Focus event reported when an isolated-origin VS Code WebContentsView receives keyboard focus. */
export interface VscodeViewFocus {
  viewId: string;
  machineId: string;
}

/** Known paired Hub transport address variants (PLAN.md §6.6, §8.1): an SSH
 * target running `<slug> dial` (with the remote hub's executable as an
 * absolute path when it is not on the non-interactive PATH), a `wss://`
 * endpoint (its certificate's SPKI pin `sha256/<base64>` when the system's
 * trust does not cover it), or a WebRTC peer. */
export type KnownHubAddress =
  | { kind: 'ssh'; target: string; instance?: string; binary?: string }
  | { kind: 'wss'; url: string; spkiPin?: string }
  | { kind: 'rtc'; hubId: string; cloudUrl?: string };

/** Preserved future address kind from a newer desktop build. */
export type UnknownHubAddress = { kind: string; [key: string]: unknown };

/** Discriminated Hub address union preserving unknown future kinds untouched. */
export type HubAddress = KnownHubAddress | UnknownHubAddress;

/** Connection lifecycle state for a paired remote Hub. */
export type HubConnectionState =
  | 'local'
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'pairing'
  | 'revoked'
  | 'upgrade_required'
  | 'unsupported_address'
  | 'key_mismatch'
  | 'error';

/** Summary of one paired remote Hub presented to the UI. */
export interface PairedHubSummary {
  id: string;
  name: string;
  address: HubAddress;
  pubkey: string;
  notifications: boolean;
  build?: string;
  apiVersion?: number;
  caps?: string[];
  supportedAddress: boolean;
  state: HubConnectionState;
  error?: string;
  errorCode?: string;
  stderr?: string;
}

/** Snapshot of paired Hubs and the window's active Hub. */
export interface HubListSnapshot {
  activeHubId: string;
  devicePubkey: string;
  hubs: PairedHubSummary[];
}

/** Parameters for pairing a remote Hub over SSH (or submitting a P6 dial-only pair request). */
export interface PairSshArgs {
  target: string;
  instance?: string;
  name?: string;
  deviceName?: string;
  /** Optional pinned backend static X25519 pubkey (64-char hex) for P6 restricted-SSH dial-only pairing requests. */
  serverPubkey?: string;
  /** Absolute path of the remote hub's executable (KnownHubAddress `binary`). */
  binary?: string;
}

/** Result of an SSH pairing attempt. */
export type PairSshResult =
  | { ok: true; status: 'paired'; hub: PairedHubSummary }
  | { ok: true; status: 'pending_approval'; hubId: string; requestId: string; expiresAt: number }
  | { ok: false; error: string; message?: string; stderr?: string };

/** Parameters for pairing with a hub by a one-time pairing code
 * (docs/features/46-remote-mode.md): the pairing offer an administrator
 * shows as a link or QR code, or a bare code with an SSH target and the
 * hub's public key (Noise IK needs the hub's key before the first byte). */
export interface PairOfferArgs {
  /** The offer's text (`<slug>-pair:<payload>`, its JSON, the bare payload or
   * a URL carrying it), or a bare pairing code. */
  offer: string;
  /** This device's name the administrator sees (default: the computer's name). */
  deviceName?: string;
  /** The hub's display name here (default: the offer's name or the SSH target). */
  name?: string;
  /** The SSH destination when the offer names none, or for a bare code. */
  sshTarget?: string;
  /** The hub's instance on the SSH host (default: the offer's). */
  instance?: string;
  /** Absolute path of the remote hub's executable (default: the offer's). */
  binary?: string;
  /** The hub's static X25519 public key, 64 hex or base64url; a bare code needs it. */
  hubKey?: string;
}

/** Result of pairing by code: the hub paired and stored, or why not (a
 * PairingErrorCode of the hub's, or the desktop's own code). */
export type PairOfferResult =
  { ok: true; status: 'paired'; hub: PairedHubSummary } | { ok: false; error: string; message?: string; stderr?: string };

/** Where a pairing by code is. */
export const HubPairStage = {
  /** Reaching the hub and running the handshake. */
  Connecting: 'connecting',
  /** The hub took the code; an administrator compares fingerprints and decides. */
  Waiting: 'waiting',
  Approved: 'approved',
  Rejected: 'rejected',
  Expired: 'expired',
  Cancelled: 'cancelled',
  Error: 'error',
} as const;
export type HubPairStage = (typeof HubPairStage)[keyof typeof HubPairStage];

/** Progress of a pairing by code, pushed by the desktop shell. */
export interface HubPairProgress {
  stage: HubPairStage;
  hubId?: string;
  /** Epoch ms (the hub's clock) by which the administrator decides. */
  decideBy?: number;
  /** This device's key fingerprint, which the administrator compares with theirs. */
  fingerprint?: string;
  /** The hub's id of the pending request. */
  requestId?: string;
  /** The failure's code at `error`, `expired` and `rejected`. */
  error?: string;
}

/** Parameters for toggling background notifications for a paired Hub. */
export interface HubNotificationsArgs {
  hubId: string;
  enabled: boolean;
}

/** Live status update pushed by the desktop shell when a paired Hub changes state. */
export interface HubStatusEvent {
  hubId: string;
  state: HubConnectionState;
  build?: string;
  apiVersion?: number;
  caps?: string[];
  error?: string;
  errorCode?: string;
  stderr?: string;
  activeHubId?: string;
}

/** Forward persistence mode matching P3a ('auto' idle-expires, 'manual' stays until stopped). */
export type RemoteForwardMode = 'auto' | 'manual';

/** Desktop-managed local loopback forward to a remote Hub's machine (PLAN.md §6.7). */
export interface RemoteForward {
  hubId: string;
  m: string;
  port: number;
  local: number;
  mode: RemoteForwardMode;
  label?: string;
  created: string;
  connections: number;
  suspended?: boolean;
}

export interface RemoteForwardOpenArgs {
  m: string;
  port: number;
  local?: number;
  label?: string;
  mode?: RemoteForwardMode;
}

export interface RemoteForwardSetArgs {
  m: string;
  port: number;
  local?: number;
  label?: string | null;
  mode?: RemoteForwardMode;
}

export interface RemoteForwardStopArgs {
  m: string;
  port: number;
}

export type RemoteForwardError =
  'upgrade_required' | 'port_in_use' | 'too_many' | 'bad_request' | 'not_found' | 'disconnected' | 'revoked' | 'listen' | 'unavailable';

export type RemoteForwardResult = { ok: true; forward: RemoteForward } | { ok: false; error: RemoteForwardError; message?: string };

export interface RemoteForwardListResult {
  ok: boolean;
  available: boolean;
  rev: number;
  forwards: RemoteForward[];
  upgradeRequired?: boolean;
  error?: RemoteForwardError;
}

export interface RemoteForwardsChangedEvent {
  hubId: string;
  rev: number;
  forwards: RemoteForward[];
  stopped?: Array<{ m: string; port: number }>;
}

// ---- Contract parameter limits ----

export const CONTRACT_LIMITS = {
  maxCommandLen: 128,
  maxDisabledCommands: 200,
  maxUnsavedCount: 10_000,
  maxBadgeCount: 9999,
  maxNotifyTitle: 256,
  maxNotifyBody: 1024,
  maxNotifyTag: 256,
  maxNotifyId: 256,
  maxNotifyAgent: 64,
  maxOpenFolders: 256,
  maxFolderPathLen: 4096,
  maxSkippedFolders: 1_000_000,
  minNonceLen: 20,
  maxNonceLen: 128,
  maxRelayLen: 8192,
  entryIdLen: 22,
  hexMacLen: 64,
  maxMetricsEntries: 64,
  maxMetricsTextLen: 64,
  maxWebUrlLen: 8192,
  maxTabIdLen: 128,
  maxTabTitleLen: 200,
  minTabWidth: 420,
  maxTabWidth: 3840,
  minTabHeight: 300,
  maxTabHeight: 2160,
  maxScreenCoord: 1_000_000,
  maxViewIdLen: 160,
  maxProfileIdLen: 64,
  maxProfiles: 64,
  maxBrowserShortcuts: 64,
  maxShortcutLen: 64,
  maxShortcutKeyLen: 32,
  maxFindTextLen: 1024,
  maxFindMatches: 1_000_000,
  maxNavTitleLen: 512,
  maxFaviconLen: 49_152,
  /** A Web App icon's `data:` URL: base64 of at most 32 KiB and its prefix. */
  maxWebAppIconLen: 43_740,
  maxWebApps: 64,
  maxNavErrorTextLen: 512,
  maxViewDim: 16_384,
  maxMachineIdLen: 128,
  maxHubIdLen: 64,
  maxHubs: 64,
  maxHubNameLen: 128,
  maxSshTargetLen: 256,
  maxInstanceLen: 32,
  maxHubBuildLen: 128,
  maxHubErrorLen: 512,
  maxHubStderrLen: 4096,
  maxHubCaps: 128,
  maxHubUrlLen: 512,
  maxHubBinaryBytes: 512,
  maxPairOfferLen: 8192,
  maxPairRequestIdLen: 128,
  maxForwardLabelLen: 64,
  maxForwards: 32,
} as const;

// ---- Schema & decoder primitives ----

export type DecodeResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };

export interface Schema<T> {
  readonly description: string;
  readonly limits?: Readonly<Record<string, number | string>>;
  decode(raw: unknown): DecodeResult<T>;
}

export type SchemaType<S> = S extends Schema<infer T> ? T : never;

function ok<T>(value: T): DecodeResult<T> {
  return { ok: true, value };
}

function fail<T = never>(reason: string): DecodeResult<T> {
  return { ok: false, reason };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hasExactKeys(v: unknown, keys: readonly string[]): v is Record<string, unknown> {
  if (!isPlainObject(v)) return false;
  const got = Object.keys(v);
  return got.length === keys.length && keys.every((k) => Object.hasOwn(v, k));
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const COMMAND_ID_RE = /^[a-z]+(?:\.[A-Za-z0-9]+)+$/;
const NONCE_RE = /^[A-Za-z0-9_-]{20,128}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const RELAY_RE = /^[A-Za-z0-9_-]+$/;
const ENTRY_ID_RE = /^[A-Za-z0-9_-]{22}$/;
const SAFE_TAB_ID_RE = /^[A-Za-z0-9._:@/-]{1,128}$/;
const VIEW_ID_RE = /^[A-Za-z0-9._:|/-]{1,160}$/;
const PROFILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SHORTCUT_STROKE_RE = /^[a-z0-9+]{1,64}$/;
const BROWSER_VIEW_ERRORS: ReadonlySet<string> = new Set([
  'unknown_profile',
  'deleted_profile',
  'invalid_url',
  'not_found',
  'limit_reached',
  'window_closed',
  'unavailable',
]);
const BROWSER_CREATE_KEYS: ReadonlySet<string> = new Set(['viewId', 'url', 'profile', 'isApp', 'app']);
const BROWSER_NAV_STATE_KEYS: ReadonlySet<string> = new Set([
  'viewId',
  'url',
  'title',
  'favicon',
  'loading',
  'canGoBack',
  'canGoForward',
  'error',
]);
const BROWSER_NAV_ERROR_KEYS: ReadonlySet<string> = new Set(['code', 'text', 'url']);
const BROWSER_POPUP_OPEN_KEYS: ReadonlySet<string> = new Set(['viewId', 'openerViewId', 'url', 'profile']);
const BROWSER_POPUP_CLOSED_KEYS: ReadonlySet<string> = new Set(['viewId', 'openerViewId']);
const BROWSER_FIND_IN_PAGE_KEYS: ReadonlySet<string> = new Set(['viewId', 'text', 'forward', 'findNext', 'matchCase']);
const BROWSER_STOP_FIND_KEYS: ReadonlySet<string> = new Set(['viewId', 'action']);
const BROWSER_STOP_FIND_ACTIONS: ReadonlySet<string> = new Set(['clearSelection', 'keepSelection', 'activateSelection']);
const BROWSER_FOUND_IN_PAGE_KEYS: ReadonlySet<string> = new Set(['viewId', 'activeMatchOrdinal', 'matches', 'finalUpdate']);
const VSCODE_OPEN_KEYS: ReadonlySet<string> = new Set(['viewId', 'machineId', 'folder', 'hubId']);
const NOTIFY_OPTION_KEYS: ReadonlySet<string> = new Set(['title', 'body', 'tag', 'silent', 'urgency', 'target']);
const NOTIFY_URGENCIES: ReadonlySet<string> = new Set(['normal', 'critical', 'low']);
const OPEN_TAB_KEYS: ReadonlySet<string> = new Set(['m', 'pane', 'x', 'y', 'width', 'height', 'title']);

function sanitizeNotifyTag(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string' || !v || v.length > max) return undefined;
  if (CONTROL_CHARS.test(v)) return undefined;
  return v;
}

function cleanNotifyLine(v: unknown, max: number, strictRawLength: boolean): string | undefined {
  if (typeof v !== 'string') return undefined;
  if (strictRawLength && v.length > max) return undefined;
  const s = v
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .trim()
    .slice(0, max);
  return s || undefined;
}

function cleanNotifyBody(v: unknown, max: number, strictRawLength: boolean): string | undefined {
  if (typeof v !== 'string') return undefined;
  if (strictRawLength && v.length > max) return undefined;
  const s = v
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '')
    .trim()
    .slice(0, max);
  return s || undefined;
}

/** Validates and copies a notification click target; returns undefined when malformed. */
export function decodeNotificationTarget(v: unknown): NotificationTarget | undefined {
  if (!isPlainObject(v) || typeof v.kind !== 'string') return undefined;
  const keys = Object.keys(v);
  switch (v.kind) {
    case 'pane': {
      if (keys.length !== 3) return undefined;
      const machine = sanitizeNotifyTag(v.machine, CONTRACT_LIMITS.maxNotifyId);
      const pane = sanitizeNotifyTag(v.pane, CONTRACT_LIMITS.maxNotifyId);
      return machine && pane ? { kind: 'pane', machine, pane } : undefined;
    }
    case 'chat': {
      if (keys.length !== 3 && keys.length !== 4) return undefined;
      if (keys.some((k) => k !== 'kind' && k !== 'machine' && k !== 'chat' && k !== 'agent')) return undefined;
      const machine = sanitizeNotifyTag(v.machine, CONTRACT_LIMITS.maxNotifyId);
      const chat = sanitizeNotifyTag(v.chat, CONTRACT_LIMITS.maxNotifyId);
      if (!machine || !chat) return undefined;
      if (v.agent === undefined) return { kind: 'chat', machine, chat };
      const agent = cleanNotifyLine(v.agent, CONTRACT_LIMITS.maxNotifyAgent, true);
      return agent ? { kind: 'chat', machine, chat, agent } : undefined;
    }
    case 'panel': {
      if (keys.length !== 2) return undefined;
      const panel = sanitizeNotifyTag(v.panel, CONTRACT_LIMITS.maxNotifyAgent);
      return panel ? { kind: 'panel', panel } : undefined;
    }
    default:
      return undefined;
  }
}

/** Validates and normalizes notification options. With `strictLimits`, rejects
 * raw title/body strings exceeding contract caps rather than truncating them. */
export function decodeNotificationOptions(v: unknown, strictLimits = true): DesktopNotificationOptions | undefined {
  if (!isPlainObject(v)) return undefined;
  for (const k of Object.keys(v)) {
    if (!NOTIFY_OPTION_KEYS.has(k)) return undefined;
  }
  const title = cleanNotifyLine(v.title, CONTRACT_LIMITS.maxNotifyTitle, strictLimits);
  if (!title) return undefined;
  const out: DesktopNotificationOptions = { title };
  if (v.body !== undefined) {
    if (typeof v.body !== 'string') return undefined;
    if (strictLimits && v.body.length > CONTRACT_LIMITS.maxNotifyBody) return undefined;
    const body = cleanNotifyBody(v.body, CONTRACT_LIMITS.maxNotifyBody, strictLimits);
    if (body) out.body = body;
  }
  if (v.tag !== undefined) {
    const tag = sanitizeNotifyTag(v.tag, CONTRACT_LIMITS.maxNotifyTag);
    if (!tag) return undefined;
    out.tag = tag;
  }
  if (v.silent !== undefined) {
    if (typeof v.silent !== 'boolean') return undefined;
    out.silent = v.silent;
  }
  if (v.urgency !== undefined) {
    if (typeof v.urgency !== 'string' || !NOTIFY_URGENCIES.has(v.urgency)) return undefined;
    out.urgency = v.urgency as DesktopNotificationOptions['urgency'];
  }
  if (v.target !== undefined) {
    const target = decodeNotificationTarget(v.target);
    if (!target) return undefined;
    out.target = target;
  }
  return out;
}

/** Validates an open-tab-window request. With `strictLimits`, rejects out-of-range
 * dimensions, oversized titles, absurd coordinates, and unknown keys; with
 * `strictLimits = false`, clamps dimensions and slices titles (used by preload). */
export function decodeOpenTabOptions(v: unknown, strictLimits = true): OpenTabWindowOptions | undefined {
  if (!isPlainObject(v)) return undefined;
  if (strictLimits) {
    for (const k of Object.keys(v)) {
      if (!OPEN_TAB_KEYS.has(k)) return undefined;
    }
  }
  if (typeof v.m !== 'string' || !SAFE_TAB_ID_RE.test(v.m)) return undefined;
  if (typeof v.pane !== 'string' || !SAFE_TAB_ID_RE.test(v.pane)) return undefined;
  const out: OpenTabWindowOptions = { m: v.m, pane: v.pane };
  if (v.x !== undefined) {
    if (typeof v.x !== 'number' || !Number.isFinite(v.x)) {
      if (strictLimits) return undefined;
    } else if (strictLimits && Math.abs(v.x) > CONTRACT_LIMITS.maxScreenCoord) {
      return undefined;
    } else {
      out.x = Math.round(v.x);
    }
  }
  if (v.y !== undefined) {
    if (typeof v.y !== 'number' || !Number.isFinite(v.y)) {
      if (strictLimits) return undefined;
    } else if (strictLimits && Math.abs(v.y) > CONTRACT_LIMITS.maxScreenCoord) {
      return undefined;
    } else {
      out.y = Math.round(v.y);
    }
  }
  if (v.width !== undefined) {
    if (typeof v.width !== 'number' || !Number.isFinite(v.width)) {
      if (strictLimits) return undefined;
    } else if (strictLimits && (v.width < CONTRACT_LIMITS.minTabWidth || v.width > CONTRACT_LIMITS.maxTabWidth)) {
      return undefined;
    } else {
      out.width = Math.round(Math.min(CONTRACT_LIMITS.maxTabWidth, Math.max(CONTRACT_LIMITS.minTabWidth, v.width)));
    }
  }
  if (v.height !== undefined) {
    if (typeof v.height !== 'number' || !Number.isFinite(v.height)) {
      if (strictLimits) return undefined;
    } else if (strictLimits && (v.height < CONTRACT_LIMITS.minTabHeight || v.height > CONTRACT_LIMITS.maxTabHeight)) {
      return undefined;
    } else {
      out.height = Math.round(Math.min(CONTRACT_LIMITS.maxTabHeight, Math.max(CONTRACT_LIMITS.minTabHeight, v.height)));
    }
  }
  if (v.title !== undefined) {
    if (typeof v.title !== 'string') {
      if (strictLimits) return undefined;
    } else if (strictLimits && (v.title.length > CONTRACT_LIMITS.maxTabTitleLen || CONTROL_CHARS.test(v.title))) {
      return undefined;
    } else {
      const trimmed = v.title.trim().slice(0, CONTRACT_LIMITS.maxTabTitleLen);
      if (trimmed) out.title = trimmed;
    }
  }
  return out;
}

const voidSchema: Schema<void> = {
  description: 'void (no arguments)',
  limits: { maxArgs: 0 },
  decode(raw) {
    return raw === undefined ? ok(undefined) : fail('expected no arguments');
  },
};

const booleanSchema: Schema<boolean> = {
  description: 'boolean',
  decode(raw) {
    return typeof raw === 'boolean' ? ok(raw) : fail('expected boolean');
  },
};

function intRangeSchema(min: number, max: number, label: string): Schema<number> {
  return {
    description: `${label} (${min}..${max})`,
    limits: { min, max },
    decode(raw) {
      if (typeof raw !== 'number' || !Number.isInteger(raw)) return fail('expected integer');
      if (raw < min || raw > max) return fail(`integer out of range ${min}..${max}`);
      return ok(raw);
    },
  };
}

const commandSchema: Schema<string> = {
  description: 'command id string',
  limits: { maxLen: CONTRACT_LIMITS.maxCommandLen },
  decode(raw) {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > CONTRACT_LIMITS.maxCommandLen) return fail('invalid command string');
    if (CONTROL_CHARS.test(raw)) return fail('command contains control characters');
    return ok(raw);
  },
};

const disabledCommandsSchema: Schema<string[]> = {
  description: 'disabled command id list',
  limits: { maxItems: CONTRACT_LIMITS.maxDisabledCommands, maxItemLen: CONTRACT_LIMITS.maxCommandLen },
  decode(raw) {
    if (!Array.isArray(raw)) return fail('expected array');
    if (raw.length > CONTRACT_LIMITS.maxDisabledCommands) return fail(`exceeds max ${CONTRACT_LIMITS.maxDisabledCommands} commands`);
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== 'string' || item.length > CONTRACT_LIMITS.maxCommandLen || !COMMAND_ID_RE.test(item)) {
        return fail('invalid command id');
      }
      out.push(item);
    }
    return ok(out);
  },
};

const openedFoldersSchema: Schema<OpenedFolders> = {
  description: 'opened folders batch',
  limits: {
    maxFolders: CONTRACT_LIMITS.maxOpenFolders,
    maxPathLen: CONTRACT_LIMITS.maxFolderPathLen,
    maxSkipped: CONTRACT_LIMITS.maxSkippedFolders,
  },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    const keys = Object.keys(raw);
    if (keys.length !== 2 || !Object.hasOwn(raw, 'folders') || !Object.hasOwn(raw, 'skipped')) {
      return fail('unexpected keys');
    }
    if (!Array.isArray(raw.folders) || raw.folders.length > CONTRACT_LIMITS.maxOpenFolders) {
      return fail('invalid folders array');
    }
    const folders: string[] = [];
    for (const item of raw.folders) {
      if (typeof item !== 'string' || item.length === 0 || item.length > CONTRACT_LIMITS.maxFolderPathLen) {
        return fail('invalid folder path');
      }
      folders.push(item);
    }
    if (
      typeof raw.skipped !== 'number' ||
      !Number.isInteger(raw.skipped) ||
      raw.skipped < 0 ||
      raw.skipped > CONTRACT_LIMITS.maxSkippedFolders
    ) {
      return fail('invalid skipped count');
    }
    return ok({ folders, skipped: raw.skipped });
  },
};

const closeReasonSchema: Schema<CloseReason | undefined> = {
  description: 'close reason',
  decode(raw) {
    return raw === undefined || raw === 'close' || raw === 'quit' || raw === 'switch' ? ok(raw) : fail('invalid close reason');
  },
};

const closeAnswerSchema: Schema<CloseAnswer> = {
  description: 'close answer',
  decode(raw) {
    return raw === 'asking' || raw === 'close' || raw === 'stay' ? ok(raw) : fail('invalid close answer');
  },
};

const nonceSchema: Schema<string> = {
  description: 'vault proof nonce',
  limits: { minLen: CONTRACT_LIMITS.minNonceLen, maxLen: CONTRACT_LIMITS.maxNonceLen },
  decode(raw) {
    return typeof raw === 'string' && NONCE_RE.test(raw) ? ok(raw) : fail('invalid nonce');
  },
};

const verifyKindSchema: Schema<VerifyKind> = {
  description: 'system verification prompt kind',
  decode(raw) {
    return raw === 'touchid' || raw === 'hello' || raw === null ? ok(raw) : fail('invalid verify kind');
  },
};

const hexMacOrNullSchema: Schema<string | null> = {
  description: 'hex SHA-256 MAC or null',
  limits: { len: CONTRACT_LIMITS.hexMacLen },
  decode(raw) {
    if (raw === null) return ok(null);
    return typeof raw === 'string' && HEX64_RE.test(raw) ? ok(raw) : fail('invalid MAC');
  },
};

const unlockResultSchema: Schema<DesktopUnlock | 'none' | null> = {
  description: 'vault unlock answer',
  limits: { entryIdLen: CONTRACT_LIMITS.entryIdLen, maxRelayLen: CONTRACT_LIMITS.maxRelayLen },
  decode(raw) {
    if (raw === null || raw === 'none') return ok(raw);
    if (
      hasExactKeys(raw, ['id', 'relay']) &&
      typeof raw.id === 'string' &&
      ENTRY_ID_RE.test(raw.id) &&
      typeof raw.relay === 'string' &&
      raw.relay.length > 0 &&
      raw.relay.length <= CONTRACT_LIMITS.maxRelayLen &&
      RELAY_RE.test(raw.relay)
    ) {
      return ok({ id: raw.id, relay: raw.relay });
    }
    return fail('invalid unlock result');
  },
};

const enrollResultSchema: Schema<DesktopEnroll | null> = {
  description: 'vault enroll answer',
  limits: { macLen: CONTRACT_LIMITS.hexMacLen, maxRelayLen: CONTRACT_LIMITS.maxRelayLen },
  decode(raw) {
    if (raw === null) return ok(null);
    if (
      hasExactKeys(raw, ['mac', 'relay']) &&
      typeof raw.mac === 'string' &&
      HEX64_RE.test(raw.mac) &&
      typeof raw.relay === 'string' &&
      raw.relay.length > 0 &&
      raw.relay.length <= CONTRACT_LIMITS.maxRelayLen &&
      RELAY_RE.test(raw.relay)
    ) {
      return ok({ mac: raw.mac, relay: raw.relay });
    }
    return fail('invalid enroll result');
  },
};

const metricsListSchema: Schema<ProcessUsage[]> = {
  description: 'process usage list',
  limits: { maxItems: CONTRACT_LIMITS.maxMetricsEntries, maxTextLen: CONTRACT_LIMITS.maxMetricsTextLen },
  decode(raw) {
    if (!Array.isArray(raw)) return fail('expected array');
    const out: ProcessUsage[] = [];
    const amount = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0);
    const text = (s: unknown) => (typeof s === 'string' ? s.slice(0, CONTRACT_LIMITS.maxMetricsTextLen) : '');
    for (const item of raw.slice(0, CONTRACT_LIMITS.maxMetricsEntries)) {
      if (typeof item !== 'object' || item === null) continue;
      const o = item as Partial<ProcessUsage>;
      const type = text(o.type);
      if (!type) continue;
      out.push({ type, name: text(o.name), cpu: amount(o.cpu), memory: amount(o.memory) });
    }
    return ok(out);
  },
};

const webUrlSchema: Schema<string> = {
  description: 'http(s) URL string',
  limits: { maxLen: CONTRACT_LIMITS.maxWebUrlLen },
  decode(raw) {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > CONTRACT_LIMITS.maxWebUrlLen) return fail('invalid URL length');
    try {
      const protocol = new URL(raw).protocol;
      return protocol === 'http:' || protocol === 'https:' ? ok(raw) : fail('unsupported URL protocol');
    } catch {
      return fail('malformed URL');
    }
  },
};

const swipeKeySchema: Schema<SwipeKey> = {
  description: 'swipe modifier key',
  decode(raw) {
    return raw === 'Meta' || raw === 'Alt' ? ok(raw) : fail('invalid swipe key');
  },
};

const notificationOptionsSchema: Schema<DesktopNotificationOptions> = {
  description: 'notification options',
  limits: {
    maxTitle: CONTRACT_LIMITS.maxNotifyTitle,
    maxBody: CONTRACT_LIMITS.maxNotifyBody,
    maxTag: CONTRACT_LIMITS.maxNotifyTag,
    maxId: CONTRACT_LIMITS.maxNotifyId,
    maxAgent: CONTRACT_LIMITS.maxNotifyAgent,
  },
  decode(raw) {
    const parsed = decodeNotificationOptions(raw, true);
    return parsed ? ok(parsed) : fail('invalid notification options');
  },
};

const notifyTagSchema: Schema<string> = {
  description: 'notification tag',
  limits: { minLen: 1, maxLen: CONTRACT_LIMITS.maxNotifyTag },
  decode(raw) {
    const tag = sanitizeNotifyTag(raw, CONTRACT_LIMITS.maxNotifyTag);
    return tag ? ok(tag) : fail('invalid notification tag');
  },
};

const notificationTargetSchema: Schema<NotificationTarget> = {
  description: 'notification click target',
  limits: { maxId: CONTRACT_LIMITS.maxNotifyId, maxAgent: CONTRACT_LIMITS.maxNotifyAgent },
  decode(raw) {
    const target = decodeNotificationTarget(raw);
    return target ? ok(target) : fail('invalid notification target');
  },
};

const openTabOptionsSchema: Schema<OpenTabWindowOptions> = {
  description: 'open detached tab window options',
  limits: {
    maxIdLen: CONTRACT_LIMITS.maxTabIdLen,
    maxTitleLen: CONTRACT_LIMITS.maxTabTitleLen,
    minWidth: CONTRACT_LIMITS.minTabWidth,
    maxWidth: CONTRACT_LIMITS.maxTabWidth,
    minHeight: CONTRACT_LIMITS.minTabHeight,
    maxHeight: CONTRACT_LIMITS.maxTabHeight,
    maxCoord: CONTRACT_LIMITS.maxScreenCoord,
  },
  decode(raw) {
    const parsed = decodeOpenTabOptions(raw, true);
    return parsed ? ok(parsed) : fail('invalid open-tab options');
  },
};

const screenPointSchema: Schema<ScreenPoint> = {
  description: 'screen point coordinates',
  limits: { maxCoord: CONTRACT_LIMITS.maxScreenCoord },
  decode(raw) {
    if (!hasExactKeys(raw, ['x', 'y'])) return fail('expected {x, y}');
    const { x, y } = raw;
    if (
      typeof x !== 'number' ||
      typeof y !== 'number' ||
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      Math.abs(x) > CONTRACT_LIMITS.maxScreenCoord ||
      Math.abs(y) > CONTRACT_LIMITS.maxScreenCoord
    ) {
      return fail('invalid screen coordinates');
    }
    return ok({ x, y });
  },
};

const viewIdSchema: Schema<string> = {
  description: 'native view id',
  limits: { maxLen: CONTRACT_LIMITS.maxViewIdLen },
  decode(raw) {
    return typeof raw === 'string' && VIEW_ID_RE.test(raw) ? ok(raw) : fail('invalid viewId');
  },
};

const profileIdSchema: Schema<string> = {
  description: 'browser profile id',
  limits: { maxLen: CONTRACT_LIMITS.maxProfileIdLen },
  decode(raw) {
    return typeof raw === 'string' && PROFILE_ID_RE.test(raw) ? ok(raw) : fail('invalid profileId');
  },
};

function decodeViewRect(raw: unknown): ViewRect | undefined {
  if (!hasExactKeys(raw, ['x', 'y', 'width', 'height'])) return undefined;
  const { x, y, width, height } = raw;
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    Math.abs(x) > CONTRACT_LIMITS.maxScreenCoord ||
    Math.abs(y) > CONTRACT_LIMITS.maxScreenCoord ||
    width < 0 ||
    width > CONTRACT_LIMITS.maxViewDim ||
    height < 0 ||
    height > CONTRACT_LIMITS.maxViewDim
  ) {
    return undefined;
  }
  return { x, y, width, height };
}

function decodeReparentTarget(raw: unknown): ReparentTarget | undefined {
  if (!isPlainObject(raw) || typeof raw.window !== 'string') return undefined;
  if (raw.window === 'main' || raw.window === 'self') {
    return Object.keys(raw).length === 1 ? { window: raw.window } : undefined;
  }
  if (raw.window === 'detached') {
    if (!hasExactKeys(raw, ['window', 'm', 'pane'])) return undefined;
    if (typeof raw.m !== 'string' || !SAFE_TAB_ID_RE.test(raw.m)) return undefined;
    if (typeof raw.pane !== 'string' || !SAFE_TAB_ID_RE.test(raw.pane)) return undefined;
    return { window: 'detached', m: raw.m, pane: raw.pane };
  }
  return undefined;
}

const browserViewResultSchema: Schema<BrowserViewResult> = {
  description: 'native browser view operation result',
  decode(raw) {
    if (!isPlainObject(raw) || typeof raw.ok !== 'boolean') return fail('invalid browser view result');
    if (raw.ok) {
      return Object.keys(raw).length === 1 ? ok({ ok: true }) : fail('unexpected keys on ok result');
    }
    if (hasExactKeys(raw, ['ok', 'error']) && typeof raw.error === 'string' && BROWSER_VIEW_ERRORS.has(raw.error)) {
      return ok({ ok: false, error: raw.error as BrowserViewError });
    }
    return fail('invalid browser view error');
  },
};

const browserCreateSchema: Schema<BrowserCreateOptions> = {
  description: 'create native browser view options',
  limits: {
    maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen,
    maxUrlLen: CONTRACT_LIMITS.maxWebUrlLen,
    maxProfileIdLen: CONTRACT_LIMITS.maxProfileIdLen,
  },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    for (const k of Object.keys(raw)) {
      if (!BROWSER_CREATE_KEYS.has(k)) return fail('unexpected key');
    }
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    if (
      typeof raw.url !== 'string' ||
      raw.url.length === 0 ||
      raw.url.length > CONTRACT_LIMITS.maxWebUrlLen ||
      CONTROL_CHARS.test(raw.url)
    ) {
      return fail('invalid url');
    }
    const out: BrowserCreateOptions = { viewId: raw.viewId, url: raw.url };
    if (raw.profile !== undefined && raw.profile !== '') {
      if (typeof raw.profile !== 'string' || !PROFILE_ID_RE.test(raw.profile)) return fail('invalid profile');
      out.profile = raw.profile;
    }
    if (raw.isApp !== undefined) {
      if (typeof raw.isApp !== 'boolean') return fail('invalid isApp');
      out.isApp = raw.isApp;
    }
    if (raw.app !== undefined) {
      if (typeof raw.app !== 'string' || !PROFILE_ID_RE.test(raw.app)) return fail('invalid app');
      out.app = raw.app;
    }
    return ok(out);
  },
};

const browserPlaceSchema: Schema<BrowserPlaceArgs> = {
  description: 'native browser view placement',
  limits: { maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen, maxViewDim: CONTRACT_LIMITS.maxViewDim, maxCoord: CONTRACT_LIMITS.maxScreenCoord },
  decode(raw) {
    if (!hasExactKeys(raw, ['viewId', 'rect'])) return fail('expected {viewId, rect}');
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    if (raw.rect === null) return ok({ viewId: raw.viewId, rect: null });
    const rect = decodeViewRect(raw.rect);
    return rect ? ok({ viewId: raw.viewId, rect }) : fail('invalid rect');
  },
};

const browserNavigateSchema: Schema<BrowserNavigateArgs> = {
  description: 'native browser view navigate command',
  limits: { maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen, maxUrlLen: CONTRACT_LIMITS.maxWebUrlLen },
  decode(raw) {
    if (!hasExactKeys(raw, ['viewId', 'url'])) return fail('expected {viewId, url}');
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    if (
      typeof raw.url !== 'string' ||
      raw.url.length === 0 ||
      raw.url.length > CONTRACT_LIMITS.maxWebUrlLen ||
      CONTROL_CHARS.test(raw.url)
    ) {
      return fail('invalid url');
    }
    return ok({ viewId: raw.viewId, url: raw.url });
  },
};

const browserShortcutsSchema: Schema<string[]> = {
  description: 'app shortcut list forwarded from browser views',
  limits: { maxItems: CONTRACT_LIMITS.maxBrowserShortcuts, maxItemLen: CONTRACT_LIMITS.maxShortcutLen },
  decode(raw) {
    if (!Array.isArray(raw)) return fail('expected array');
    if (raw.length > CONTRACT_LIMITS.maxBrowserShortcuts) return fail(`exceeds max ${CONTRACT_LIMITS.maxBrowserShortcuts} shortcuts`);
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== 'string' || !SHORTCUT_STROKE_RE.test(item)) return fail('invalid shortcut stroke');
      out.push(item);
    }
    return ok(out);
  },
};

const browserReparentSchema: Schema<BrowserReparentArgs> = {
  description: 'reparent native view to another window',
  limits: { maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen, maxTabIdLen: CONTRACT_LIMITS.maxTabIdLen },
  decode(raw) {
    if (!hasExactKeys(raw, ['viewId', 'target'])) return fail('expected {viewId, target}');
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    const target = decodeReparentTarget(raw.target);
    return target ? ok({ viewId: raw.viewId, target }) : fail('invalid reparent target');
  },
};

const browserNavStateSchema: Schema<BrowserNavState> = {
  description: 'native browser view navigation state event',
  limits: {
    maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen,
    maxUrlLen: CONTRACT_LIMITS.maxWebUrlLen,
    maxTitleLen: CONTRACT_LIMITS.maxNavTitleLen,
    maxFaviconLen: CONTRACT_LIMITS.maxFaviconLen,
  },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    for (const k of Object.keys(raw)) {
      if (!BROWSER_NAV_STATE_KEYS.has(k)) return fail('unexpected key');
    }
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    if (typeof raw.url !== 'string' || raw.url.length > CONTRACT_LIMITS.maxWebUrlLen || CONTROL_CHARS.test(raw.url)) {
      return fail('invalid url');
    }
    if (typeof raw.title !== 'string' || raw.title.length > CONTRACT_LIMITS.maxNavTitleLen) return fail('invalid title');
    if (typeof raw.favicon !== 'string' || raw.favicon.length > CONTRACT_LIMITS.maxFaviconLen) return fail('invalid favicon');
    if (raw.favicon && !/^(?:data:image\/|https?:\/\/)/i.test(raw.favicon)) return fail('invalid favicon scheme');
    if (typeof raw.loading !== 'boolean' || typeof raw.canGoBack !== 'boolean' || typeof raw.canGoForward !== 'boolean') {
      return fail('invalid navigation flags');
    }
    const out: BrowserNavState = {
      viewId: raw.viewId,
      url: raw.url,
      title: raw.title,
      favicon: raw.favicon,
      loading: raw.loading,
      canGoBack: raw.canGoBack,
      canGoForward: raw.canGoForward,
    };
    if (raw.error !== undefined) {
      if (!isPlainObject(raw.error)) return fail('invalid nav error');
      for (const k of Object.keys(raw.error)) {
        if (!BROWSER_NAV_ERROR_KEYS.has(k)) return fail('unexpected nav error key');
      }
      if (typeof raw.error.text !== 'string' || raw.error.text.length > CONTRACT_LIMITS.maxNavErrorTextLen) {
        return fail('invalid nav error text');
      }
      const err: BrowserNavError = { text: raw.error.text };
      if (raw.error.code !== undefined) {
        if (typeof raw.error.code !== 'number' || !Number.isInteger(raw.error.code)) return fail('invalid nav error code');
        err.code = raw.error.code;
      }
      if (raw.error.url !== undefined) {
        if (typeof raw.error.url !== 'string' || raw.error.url.length > CONTRACT_LIMITS.maxWebUrlLen) return fail('invalid nav error url');
        err.url = raw.error.url;
      }
      out.error = err;
    }
    return ok(out);
  },
};

const browserPopupOpenSchema: Schema<BrowserPopupOpen> = {
  description: 'native browser popup open event',
  limits: {
    maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen,
    maxUrlLen: CONTRACT_LIMITS.maxWebUrlLen,
    maxProfileIdLen: CONTRACT_LIMITS.maxProfileIdLen,
  },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    for (const k of Object.keys(raw)) {
      if (!BROWSER_POPUP_OPEN_KEYS.has(k)) return fail('unexpected key');
    }
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    if (typeof raw.openerViewId !== 'string' || !VIEW_ID_RE.test(raw.openerViewId)) return fail('invalid openerViewId');
    const urlRes = webUrlSchema.decode(raw.url);
    if (!urlRes.ok) return fail(urlRes.reason);
    const out: BrowserPopupOpen = { viewId: raw.viewId, openerViewId: raw.openerViewId, url: urlRes.value };
    if (raw.profile !== undefined) {
      if (typeof raw.profile !== 'string' || !PROFILE_ID_RE.test(raw.profile)) return fail('invalid profile');
      out.profile = raw.profile;
    }
    return ok(out);
  },
};

const browserPopupClosedSchema: Schema<BrowserPopupClosed> = {
  description: 'native browser popup closed event',
  limits: { maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    for (const k of Object.keys(raw)) {
      if (!BROWSER_POPUP_CLOSED_KEYS.has(k)) return fail('unexpected key');
    }
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    const out: BrowserPopupClosed = { viewId: raw.viewId };
    if (raw.openerViewId !== undefined) {
      if (typeof raw.openerViewId !== 'string' || !VIEW_ID_RE.test(raw.openerViewId)) return fail('invalid openerViewId');
      out.openerViewId = raw.openerViewId;
    }
    return ok(out);
  },
};

const browserViewFocusSchema: Schema<BrowserViewFocus> = {
  description: 'native browser view focus event',
  limits: { maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen },
  decode(raw) {
    if (!hasExactKeys(raw, ['viewId'])) return fail('expected {viewId}');
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    return ok({ viewId: raw.viewId });
  },
};

const browserShortcutEventSchema: Schema<BrowserShortcutEvent> = {
  description: 'forwarded shortcut event from native browser view',
  limits: {
    maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen,
    maxShortcutLen: CONTRACT_LIMITS.maxShortcutLen,
    maxKeyLen: CONTRACT_LIMITS.maxShortcutKeyLen,
  },
  decode(raw) {
    if (!hasExactKeys(raw, ['viewId', 'stroke', 'key', 'code', 'meta', 'ctrl', 'alt', 'shift'])) return fail('invalid shortcut event');
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    if (typeof raw.stroke !== 'string' || !SHORTCUT_STROKE_RE.test(raw.stroke)) return fail('invalid stroke');
    if (
      typeof raw.key !== 'string' ||
      raw.key.length > CONTRACT_LIMITS.maxShortcutKeyLen ||
      CONTROL_CHARS.test(raw.key) ||
      typeof raw.code !== 'string' ||
      raw.code.length > CONTRACT_LIMITS.maxShortcutKeyLen ||
      CONTROL_CHARS.test(raw.code)
    ) {
      return fail('invalid key/code');
    }
    if (typeof raw.meta !== 'boolean' || typeof raw.ctrl !== 'boolean' || typeof raw.alt !== 'boolean' || typeof raw.shift !== 'boolean') {
      return fail('invalid modifier flags');
    }
    return ok({
      viewId: raw.viewId,
      stroke: raw.stroke,
      key: raw.key,
      code: raw.code,
      meta: raw.meta,
      ctrl: raw.ctrl,
      alt: raw.alt,
      shift: raw.shift,
    });
  },
};

const browserFindInPageSchema: Schema<BrowserFindInPageArgs> = {
  description: 'native browser find-in-page request',
  limits: { maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen, maxFindTextLen: CONTRACT_LIMITS.maxFindTextLen },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    for (const k of Object.keys(raw)) {
      if (!BROWSER_FIND_IN_PAGE_KEYS.has(k)) return fail('unexpected key');
    }
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    if (
      typeof raw.text !== 'string' ||
      raw.text.length === 0 ||
      raw.text.length > CONTRACT_LIMITS.maxFindTextLen ||
      CONTROL_CHARS.test(raw.text)
    ) {
      return fail('invalid find text');
    }
    const out: BrowserFindInPageArgs = { viewId: raw.viewId, text: raw.text };
    if (raw.forward !== undefined) {
      if (typeof raw.forward !== 'boolean') return fail('invalid forward');
      out.forward = raw.forward;
    }
    if (raw.findNext !== undefined) {
      if (typeof raw.findNext !== 'boolean') return fail('invalid findNext');
      out.findNext = raw.findNext;
    }
    if (raw.matchCase !== undefined) {
      if (typeof raw.matchCase !== 'boolean') return fail('invalid matchCase');
      out.matchCase = raw.matchCase;
    }
    return ok(out);
  },
};

const browserStopFindInPageSchema: Schema<BrowserStopFindInPageArgs> = {
  description: 'native browser stop find-in-page request',
  limits: { maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    for (const k of Object.keys(raw)) {
      if (!BROWSER_STOP_FIND_KEYS.has(k)) return fail('unexpected key');
    }
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    const out: BrowserStopFindInPageArgs = { viewId: raw.viewId };
    if (raw.action !== undefined) {
      if (typeof raw.action !== 'string' || !BROWSER_STOP_FIND_ACTIONS.has(raw.action)) return fail('invalid stop action');
      out.action = raw.action as BrowserStopFindAction;
    }
    return ok(out);
  },
};

const browserFoundInPageSchema: Schema<BrowserFoundInPageEvent> = {
  description: 'native browser found-in-page event',
  limits: { maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen, maxFindMatches: CONTRACT_LIMITS.maxFindMatches },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    for (const k of Object.keys(raw)) {
      if (!BROWSER_FOUND_IN_PAGE_KEYS.has(k)) return fail('unexpected key');
    }
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    if (
      typeof raw.activeMatchOrdinal !== 'number' ||
      !Number.isInteger(raw.activeMatchOrdinal) ||
      raw.activeMatchOrdinal < 0 ||
      raw.activeMatchOrdinal > CONTRACT_LIMITS.maxFindMatches
    ) {
      return fail('invalid activeMatchOrdinal');
    }
    if (
      typeof raw.matches !== 'number' ||
      !Number.isInteger(raw.matches) ||
      raw.matches < 0 ||
      raw.matches > CONTRACT_LIMITS.maxFindMatches
    ) {
      return fail('invalid matches');
    }
    if (typeof raw.finalUpdate !== 'boolean') return fail('invalid finalUpdate');
    return ok({
      viewId: raw.viewId,
      activeMatchOrdinal: raw.activeMatchOrdinal,
      matches: raw.matches,
      finalUpdate: raw.finalUpdate,
    });
  },
};

const profileSyncResultSchema: Schema<ProfileSyncResult> = {
  description: 'profile partition whitelist sync result',
  limits: { maxProfiles: CONTRACT_LIMITS.maxProfiles, maxProfileIdLen: CONTRACT_LIMITS.maxProfileIdLen },
  decode(raw) {
    if (!hasExactKeys(raw, ['ok', 'profiles'])) return fail('expected {ok, profiles}');
    if (typeof raw.ok !== 'boolean') return fail('invalid ok');
    if (!Array.isArray(raw.profiles) || raw.profiles.length > CONTRACT_LIMITS.maxProfiles) return fail('invalid profiles array');
    const profiles: string[] = [];
    for (const item of raw.profiles) {
      if (typeof item !== 'string' || !PROFILE_ID_RE.test(item)) return fail('invalid profile id');
      profiles.push(item);
    }
    return ok({ ok: raw.ok, profiles });
  },
};

/** Whether `icon` is a Web App icon the page may draw: '' (none) or a bounded raster `data:` URL. */
export function isWebAppIcon(icon: unknown): icon is string {
  return (
    typeof icon === 'string' && (icon === '' || (icon.length <= CONTRACT_LIMITS.maxWebAppIconLen && WEB_APP_ICON_DATA_URL_RE.test(icon)))
  );
}

function decodeWebAppIconUpdate(raw: unknown): DecodeResult<WebAppIconUpdate> {
  if (!hasExactKeys(raw, ['app', 'icon'])) return fail('expected {app, icon}');
  if (typeof raw.app !== 'string' || !PROFILE_ID_RE.test(raw.app)) return fail('invalid app');
  if (!isWebAppIcon(raw.icon)) return fail('invalid icon');
  return ok({ app: raw.app, icon: raw.icon });
}

const webAppIconUpdateSchema: Schema<WebAppIconUpdate> = {
  description: "a Web App's detected icon",
  limits: { maxProfileIdLen: CONTRACT_LIMITS.maxProfileIdLen, maxWebAppIconLen: CONTRACT_LIMITS.maxWebAppIconLen },
  decode: decodeWebAppIconUpdate,
};

const webAppIconListSchema: Schema<WebAppIconList> = {
  description: "every Web App's detected icon",
  limits: { maxWebApps: CONTRACT_LIMITS.maxWebApps, maxWebAppIconLen: CONTRACT_LIMITS.maxWebAppIconLen },
  decode(raw) {
    if (!hasExactKeys(raw, ['icons'])) return fail('expected {icons}');
    if (!Array.isArray(raw.icons) || raw.icons.length > CONTRACT_LIMITS.maxWebApps) return fail('invalid icons array');
    const icons: WebAppIconUpdate[] = [];
    for (const item of raw.icons) {
      const one = decodeWebAppIconUpdate(item);
      if (!one.ok) return fail(one.reason);
      icons.push(one.value);
    }
    return ok({ icons });
  },
};

const vscodeOpenSchema: Schema<VscodeOpenArgs> = {
  description: 'open isolated-origin VS Code view options',
  limits: {
    maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen,
    maxMachineIdLen: CONTRACT_LIMITS.maxMachineIdLen,
    maxFolderPathLen: CONTRACT_LIMITS.maxFolderPathLen,
    maxHubIdLen: CONTRACT_LIMITS.maxHubIdLen,
  },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    for (const k of Object.keys(raw)) {
      if (!VSCODE_OPEN_KEYS.has(k)) return fail('unexpected key');
    }
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    if (typeof raw.machineId !== 'string' || !SAFE_TAB_ID_RE.test(raw.machineId)) return fail('invalid machineId');
    const out: VscodeOpenArgs = { viewId: raw.viewId, machineId: raw.machineId };
    if (raw.folder !== undefined && raw.folder !== '') {
      if (typeof raw.folder !== 'string' || raw.folder.length > CONTRACT_LIMITS.maxFolderPathLen || CONTROL_CHARS.test(raw.folder)) {
        return fail('invalid folder');
      }
      out.folder = raw.folder;
    }
    if (raw.hubId !== undefined && raw.hubId !== '') {
      if (typeof raw.hubId !== 'string' || !PROFILE_ID_RE.test(raw.hubId)) return fail('invalid hubId');
      out.hubId = raw.hubId;
    }
    return ok(out);
  },
};

const vscodeViewFocusSchema: Schema<VscodeViewFocus> = {
  description: 'isolated-origin VS Code view focus event',
  limits: { maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen, maxMachineIdLen: CONTRACT_LIMITS.maxMachineIdLen },
  decode(raw) {
    if (!hasExactKeys(raw, ['viewId', 'machineId'])) return fail('expected {viewId, machineId}');
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    if (typeof raw.machineId !== 'string' || !SAFE_TAB_ID_RE.test(raw.machineId)) return fail('invalid machineId');
    return ok({ viewId: raw.viewId, machineId: raw.machineId });
  },
};

const HUB_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const INSTANCE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const HUB_CONN_STATES: ReadonlySet<string> = new Set([
  'local',
  'disconnected',
  'connecting',
  'connected',
  'pairing',
  'revoked',
  'upgrade_required',
  'unsupported_address',
  'key_mismatch',
  'error',
]);
const REMOTE_FORWARD_ERRORS: ReadonlySet<string> = new Set([
  'upgrade_required',
  'port_in_use',
  'too_many',
  'bad_request',
  'not_found',
  'disconnected',
  'revoked',
  'listen',
  'unavailable',
]);
const PAIR_SSH_KEYS: ReadonlySet<string> = new Set(['target', 'instance', 'name', 'deviceName', 'serverPubkey', 'binary']);
const PAIR_OFFER_KEYS: ReadonlySet<string> = new Set(['offer', 'deviceName', 'name', 'sshTarget', 'instance', 'binary', 'hubKey']);
const HUB_PAIR_STAGES: ReadonlySet<string> = new Set(Object.values(HubPairStage));
const FORWARD_OPEN_KEYS: ReadonlySet<string> = new Set(['m', 'port', 'local', 'label', 'mode']);
const FORWARD_SET_KEYS: ReadonlySet<string> = new Set(['m', 'port', 'local', 'label', 'mode']);
// Standard base64 of a 32-byte SHA-256: 43 characters, the last with two zero bits, and one '='.
const SPKI_PIN_RE = /^sha256\/[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;
// An X25519 public key: 64 hex, or unpadded base64url of 32 bytes (a pairing offer's form).
const HUB_KEY_RE = /^(?:[0-9a-fA-F]{64}|[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048])$/;
// Four groups of four Crockford base32 characters (backend/shared/proto/hublink/pairing.ts keyFingerprint).
const KEY_FINGERPRINT_RE = /^[0-9A-HJKMNP-TV-Z]{4}(?: [0-9A-HJKMNP-TV-Z]{4}){3}$/;
// Control characters other than tab and line breaks, which a pasted offer may hold.
const OFFER_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

/** Whether v is a hub's WSS endpoint as an address may hold it: `wss://`
 * with a host, without credentials, bounded, without control characters. */
export function isValidWssHubUrl(v: unknown): v is string {
  if (typeof v !== 'string' || !v || v.length > CONTRACT_LIMITS.maxHubUrlLen || CONTROL_CHARS.test(v) || /\s/.test(v)) return false;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return false;
  }
  return u.protocol === 'wss:' && u.hostname !== '' && u.username === '' && u.password === '';
}

/** Whether v is a certificate's SPKI pin: `sha256/<base64 of 32 bytes>`. */
export function isValidSpkiPin(v: unknown): v is string {
  return typeof v === 'string' && SPKI_PIN_RE.test(v);
}

/** Whether v is the path of a remote hub's executable: absolute, at most
 * maxHubBinaryBytes of UTF-8, without control characters. */
export function isValidHubBinary(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    v.startsWith('/') &&
    !CONTROL_CHARS.test(v) &&
    new TextEncoder().encode(v).byteLength <= CONTRACT_LIMITS.maxHubBinaryBytes
  );
}

/** Whether v is a hub's static public key as PairOfferArgs `hubKey` takes it. */
export function isValidHubKey(v: unknown): v is string {
  return typeof v === 'string' && HUB_KEY_RE.test(v);
}

function decodeHubAddress(raw: unknown): HubAddress | undefined {
  if (!isPlainObject(raw) || typeof raw.kind !== 'string' || !raw.kind || raw.kind.length > 32 || CONTROL_CHARS.test(raw.kind)) {
    return undefined;
  }
  if (raw.kind === 'ssh') {
    if (
      typeof raw.target !== 'string' ||
      !raw.target ||
      raw.target.length > CONTRACT_LIMITS.maxSshTargetLen ||
      CONTROL_CHARS.test(raw.target)
    ) {
      return undefined;
    }
    const out: { kind: 'ssh'; target: string; instance?: string; binary?: string } = { kind: 'ssh', target: raw.target };
    if (raw.instance !== undefined && raw.instance !== '') {
      if (typeof raw.instance !== 'string' || !INSTANCE_RE.test(raw.instance)) return undefined;
      out.instance = raw.instance;
    }
    if (raw.binary !== undefined && raw.binary !== '') {
      if (!isValidHubBinary(raw.binary)) return undefined;
      out.binary = raw.binary;
    }
    return out;
  }
  if (raw.kind === 'wss') {
    if (!isValidWssHubUrl(raw.url)) return undefined;
    const out: { kind: 'wss'; url: string; spkiPin?: string } = { kind: 'wss', url: raw.url };
    if (raw.spkiPin !== undefined && raw.spkiPin !== '') {
      if (!isValidSpkiPin(raw.spkiPin)) return undefined;
      out.spkiPin = raw.spkiPin;
    }
    return out;
  }
  if (raw.kind === 'rtc') {
    if (typeof raw.hubId !== 'string' || !HUB_ID_RE.test(raw.hubId)) return undefined;
    const out: { kind: 'rtc'; hubId: string; cloudUrl?: string } = { kind: 'rtc', hubId: raw.hubId };
    if (raw.cloudUrl !== undefined && raw.cloudUrl !== '') {
      if (typeof raw.cloudUrl !== 'string' || raw.cloudUrl.length > CONTRACT_LIMITS.maxWebUrlLen || CONTROL_CHARS.test(raw.cloudUrl)) {
        return undefined;
      }
      out.cloudUrl = raw.cloudUrl;
    }
    return out;
  }
  // Preserve unknown future address kinds untouched (bounded copy).
  const keys = Object.keys(raw);
  if (keys.length > 32) return undefined;
  return { ...raw, kind: raw.kind } as UnknownHubAddress;
}

function decodePairedHubSummary(raw: unknown): PairedHubSummary | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (typeof raw.id !== 'string' || !HUB_ID_RE.test(raw.id)) return undefined;
  if (typeof raw.name !== 'string' || !raw.name || raw.name.length > CONTRACT_LIMITS.maxHubNameLen) return undefined;
  const address = decodeHubAddress(raw.address);
  if (!address) return undefined;
  if (typeof raw.pubkey !== 'string' || !HEX64_RE.test(raw.pubkey)) return undefined;
  if (typeof raw.notifications !== 'boolean') return undefined;
  if (typeof raw.supportedAddress !== 'boolean') return undefined;
  if (typeof raw.state !== 'string' || !HUB_CONN_STATES.has(raw.state)) return undefined;
  const out: PairedHubSummary = {
    id: raw.id,
    name: raw.name,
    address,
    pubkey: raw.pubkey,
    notifications: raw.notifications,
    supportedAddress: raw.supportedAddress,
    state: raw.state as HubConnectionState,
  };
  if (raw.build !== undefined) {
    if (typeof raw.build !== 'string' || raw.build.length > CONTRACT_LIMITS.maxHubBuildLen) return undefined;
    out.build = raw.build;
  }
  if (raw.apiVersion !== undefined) {
    if (typeof raw.apiVersion !== 'number' || !Number.isInteger(raw.apiVersion) || raw.apiVersion < 1) return undefined;
    out.apiVersion = raw.apiVersion;
  }
  if (raw.caps !== undefined) {
    if (!Array.isArray(raw.caps) || raw.caps.length > CONTRACT_LIMITS.maxHubCaps) return undefined;
    const caps: string[] = [];
    for (const c of raw.caps) {
      if (typeof c !== 'string' || c.length === 0 || c.length > 64) return undefined;
      caps.push(c);
    }
    out.caps = caps;
  }
  if (raw.error !== undefined) {
    if (typeof raw.error !== 'string' || raw.error.length > CONTRACT_LIMITS.maxHubErrorLen) return undefined;
    out.error = raw.error;
  }
  if (raw.errorCode !== undefined) {
    if (typeof raw.errorCode !== 'string' || raw.errorCode.length > 64) return undefined;
    out.errorCode = raw.errorCode;
  }
  if (raw.stderr !== undefined) {
    if (typeof raw.stderr !== 'string' || raw.stderr.length > CONTRACT_LIMITS.maxHubStderrLen) return undefined;
    out.stderr = raw.stderr;
  }
  return out;
}

const hubIdSchema: Schema<string> = {
  description: 'paired hub id',
  limits: { maxLen: CONTRACT_LIMITS.maxHubIdLen },
  decode(raw) {
    return typeof raw === 'string' && HUB_ID_RE.test(raw) ? ok(raw) : fail('invalid hubId');
  },
};

const hubListSnapshotSchema: Schema<HubListSnapshot> = {
  description: 'paired hubs snapshot',
  limits: { maxHubs: CONTRACT_LIMITS.maxHubs },
  decode(raw) {
    if (!hasExactKeys(raw, ['activeHubId', 'devicePubkey', 'hubs'])) return fail('expected {activeHubId, devicePubkey, hubs}');
    if (typeof raw.activeHubId !== 'string' || !HUB_ID_RE.test(raw.activeHubId)) return fail('invalid activeHubId');
    if (typeof raw.devicePubkey !== 'string' || (raw.devicePubkey !== '' && !HEX64_RE.test(raw.devicePubkey))) {
      return fail('invalid devicePubkey');
    }
    if (!Array.isArray(raw.hubs) || raw.hubs.length > CONTRACT_LIMITS.maxHubs) return fail('invalid hubs array');
    const hubs: PairedHubSummary[] = [];
    for (const item of raw.hubs) {
      const parsed = decodePairedHubSummary(item);
      if (!parsed) return fail('invalid hub summary');
      hubs.push(parsed);
    }
    return ok({ activeHubId: raw.activeHubId, devicePubkey: raw.devicePubkey, hubs });
  },
};

const pairSshArgsSchema: Schema<PairSshArgs> = {
  description: 'SSH pairing arguments',
  limits: {
    maxTargetLen: CONTRACT_LIMITS.maxSshTargetLen,
    maxInstanceLen: CONTRACT_LIMITS.maxInstanceLen,
    maxNameLen: CONTRACT_LIMITS.maxHubNameLen,
  },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    for (const k of Object.keys(raw)) {
      if (!PAIR_SSH_KEYS.has(k)) return fail('unexpected key');
    }
    if (
      typeof raw.target !== 'string' ||
      !raw.target.trim() ||
      raw.target.length > CONTRACT_LIMITS.maxSshTargetLen ||
      CONTROL_CHARS.test(raw.target)
    ) {
      return fail('invalid target');
    }
    const out: PairSshArgs = { target: raw.target.trim() };
    if (raw.instance !== undefined && raw.instance !== '') {
      if (typeof raw.instance !== 'string' || !INSTANCE_RE.test(raw.instance)) return fail('invalid instance');
      out.instance = raw.instance;
    }
    if (raw.name !== undefined && raw.name !== '') {
      if (typeof raw.name !== 'string' || raw.name.length > CONTRACT_LIMITS.maxHubNameLen || CONTROL_CHARS.test(raw.name)) {
        return fail('invalid name');
      }
      out.name = raw.name.trim();
    }
    if (raw.deviceName !== undefined && raw.deviceName !== '') {
      if (
        typeof raw.deviceName !== 'string' ||
        raw.deviceName.length > CONTRACT_LIMITS.maxHubNameLen ||
        CONTROL_CHARS.test(raw.deviceName)
      ) {
        return fail('invalid deviceName');
      }
      out.deviceName = raw.deviceName.trim();
    }
    if (raw.serverPubkey !== undefined && raw.serverPubkey !== '') {
      if (typeof raw.serverPubkey !== 'string' || !/^[0-9a-fA-F]{64}$/.test(raw.serverPubkey.trim())) {
        return fail('invalid serverPubkey');
      }
      out.serverPubkey = raw.serverPubkey.trim().toLowerCase();
    }
    if (raw.binary !== undefined && raw.binary !== '') {
      if (!isValidHubBinary(raw.binary)) return fail('invalid binary');
      out.binary = raw.binary;
    }
    return ok(out);
  },
};

/** A failed pairing's `{ok: false, error, message?, stderr?}`. */
function decodePairFailure(raw: Record<string, unknown>): DecodeResult<{ ok: false; error: string; message?: string; stderr?: string }> {
  if (typeof raw.error !== 'string' || !raw.error || raw.error.length > 64) return fail('invalid error');
  const out: { ok: false; error: string; message?: string; stderr?: string } = { ok: false, error: raw.error };
  if (typeof raw.message === 'string') out.message = raw.message.slice(0, CONTRACT_LIMITS.maxHubErrorLen);
  if (typeof raw.stderr === 'string') out.stderr = raw.stderr.slice(0, CONTRACT_LIMITS.maxHubStderrLen);
  return ok(out);
}

const pairSshResultSchema: Schema<PairSshResult> = {
  description: 'SSH pairing result',
  decode(raw) {
    if (!isPlainObject(raw) || typeof raw.ok !== 'boolean') return fail('invalid pair result');
    if (raw.ok) {
      if (raw.status === 'paired') {
        const hub = decodePairedHubSummary(raw.hub);
        return hub ? ok({ ok: true, status: 'paired', hub }) : fail('invalid paired hub');
      }
      if (raw.status === 'pending_approval') {
        if (typeof raw.hubId !== 'string' || !HUB_ID_RE.test(raw.hubId)) return fail('invalid hubId');
        if (typeof raw.requestId !== 'string' || !raw.requestId || raw.requestId.length > 128) return fail('invalid requestId');
        if (typeof raw.expiresAt !== 'number' || !Number.isFinite(raw.expiresAt)) return fail('invalid expiresAt');
        return ok({ ok: true, status: 'pending_approval', hubId: raw.hubId, requestId: raw.requestId, expiresAt: raw.expiresAt });
      }
      return fail('invalid pair status');
    }
    return decodePairFailure(raw);
  },
};

/** An optional plain-text argument: undefined when absent or empty, null when invalid. */
function optionalText(v: unknown, max: number): string | undefined | null {
  if (v === undefined || v === '') return undefined;
  if (typeof v !== 'string' || v.length > max || CONTROL_CHARS.test(v)) return null;
  return v.trim() || undefined;
}

const pairOfferArgsSchema: Schema<PairOfferArgs> = {
  description: 'pairing by code arguments',
  limits: {
    maxOfferLen: CONTRACT_LIMITS.maxPairOfferLen,
    maxTargetLen: CONTRACT_LIMITS.maxSshTargetLen,
    maxNameLen: CONTRACT_LIMITS.maxHubNameLen,
    maxBinaryBytes: CONTRACT_LIMITS.maxHubBinaryBytes,
  },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    for (const k of Object.keys(raw)) {
      if (!PAIR_OFFER_KEYS.has(k)) return fail('unexpected key');
    }
    if (typeof raw.offer !== 'string' || raw.offer.length > CONTRACT_LIMITS.maxPairOfferLen || OFFER_CONTROL_CHARS.test(raw.offer)) {
      return fail('invalid offer');
    }
    const offer = raw.offer.trim();
    if (!offer) return fail('invalid offer');
    const out: PairOfferArgs = { offer };
    const deviceName = optionalText(raw.deviceName, CONTRACT_LIMITS.maxHubNameLen);
    if (deviceName === null) return fail('invalid deviceName');
    if (deviceName) out.deviceName = deviceName;
    const name = optionalText(raw.name, CONTRACT_LIMITS.maxHubNameLen);
    if (name === null) return fail('invalid name');
    if (name) out.name = name;
    const sshTarget = optionalText(raw.sshTarget, CONTRACT_LIMITS.maxSshTargetLen);
    // ssh would read a target starting with '-' as an option.
    if (sshTarget === null || sshTarget?.startsWith('-') || (sshTarget && /\s/.test(sshTarget))) return fail('invalid sshTarget');
    if (sshTarget) out.sshTarget = sshTarget;
    if (raw.instance !== undefined && raw.instance !== '') {
      if (typeof raw.instance !== 'string' || !INSTANCE_RE.test(raw.instance)) return fail('invalid instance');
      out.instance = raw.instance;
    }
    if (raw.binary !== undefined && raw.binary !== '') {
      if (!isValidHubBinary(raw.binary)) return fail('invalid binary');
      out.binary = raw.binary;
    }
    if (raw.hubKey !== undefined && raw.hubKey !== '') {
      if (typeof raw.hubKey !== 'string' || !isValidHubKey(raw.hubKey.trim())) return fail('invalid hubKey');
      out.hubKey = raw.hubKey.trim();
    }
    return ok(out);
  },
};

const pairOfferResultSchema: Schema<PairOfferResult> = {
  description: 'pairing by code result',
  decode(raw) {
    if (!isPlainObject(raw) || typeof raw.ok !== 'boolean') return fail('invalid pair result');
    if (!raw.ok) return decodePairFailure(raw);
    if (raw.status !== 'paired') return fail('invalid pair status');
    const hub = decodePairedHubSummary(raw.hub);
    return hub ? ok({ ok: true, status: 'paired', hub }) : fail('invalid paired hub');
  },
};

const hubPairProgressSchema: Schema<HubPairProgress> = {
  description: 'pairing by code progress',
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    if (typeof raw.stage !== 'string' || !HUB_PAIR_STAGES.has(raw.stage)) return fail('invalid stage');
    const out: HubPairProgress = { stage: raw.stage as HubPairStage };
    if (raw.hubId !== undefined) {
      if (typeof raw.hubId !== 'string' || !HUB_ID_RE.test(raw.hubId)) return fail('invalid hubId');
      out.hubId = raw.hubId;
    }
    if (raw.decideBy !== undefined) {
      if (typeof raw.decideBy !== 'number' || !Number.isSafeInteger(raw.decideBy) || raw.decideBy <= 0) return fail('invalid decideBy');
      out.decideBy = raw.decideBy;
    }
    if (raw.fingerprint !== undefined) {
      if (typeof raw.fingerprint !== 'string' || !KEY_FINGERPRINT_RE.test(raw.fingerprint)) return fail('invalid fingerprint');
      out.fingerprint = raw.fingerprint;
    }
    if (raw.requestId !== undefined) {
      if (
        typeof raw.requestId !== 'string' ||
        !raw.requestId ||
        raw.requestId.length > CONTRACT_LIMITS.maxPairRequestIdLen ||
        CONTROL_CHARS.test(raw.requestId)
      ) {
        return fail('invalid requestId');
      }
      out.requestId = raw.requestId;
    }
    if (raw.error !== undefined) {
      if (typeof raw.error !== 'string' || !raw.error || raw.error.length > 64 || CONTROL_CHARS.test(raw.error))
        return fail('invalid error');
      out.error = raw.error;
    }
    return ok(out);
  },
};

const hubNotificationsArgsSchema: Schema<HubNotificationsArgs> = {
  description: 'set hub background notifications',
  decode(raw) {
    if (!hasExactKeys(raw, ['hubId', 'enabled'])) return fail('expected {hubId, enabled}');
    if (typeof raw.hubId !== 'string' || !HUB_ID_RE.test(raw.hubId)) return fail('invalid hubId');
    if (typeof raw.enabled !== 'boolean') return fail('invalid enabled');
    return ok({ hubId: raw.hubId, enabled: raw.enabled });
  },
};

const hubStatusEventSchema: Schema<HubStatusEvent> = {
  description: 'hub connection status update',
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    if (typeof raw.hubId !== 'string' || !HUB_ID_RE.test(raw.hubId)) return fail('invalid hubId');
    if (typeof raw.state !== 'string' || !HUB_CONN_STATES.has(raw.state)) return fail('invalid state');
    const out: HubStatusEvent = { hubId: raw.hubId, state: raw.state as HubConnectionState };
    if (typeof raw.build === 'string' && raw.build.length <= CONTRACT_LIMITS.maxHubBuildLen) out.build = raw.build;
    if (typeof raw.apiVersion === 'number' && Number.isInteger(raw.apiVersion) && raw.apiVersion >= 1) out.apiVersion = raw.apiVersion;
    if (
      Array.isArray(raw.caps) &&
      raw.caps.length <= CONTRACT_LIMITS.maxHubCaps &&
      raw.caps.every((c) => typeof c === 'string' && c.length <= 64)
    ) {
      out.caps = [...raw.caps];
    }
    if (typeof raw.error === 'string' && raw.error.length <= CONTRACT_LIMITS.maxHubErrorLen) out.error = raw.error;
    if (typeof raw.errorCode === 'string' && raw.errorCode.length <= 64) out.errorCode = raw.errorCode;
    if (typeof raw.stderr === 'string' && raw.stderr.length <= CONTRACT_LIMITS.maxHubStderrLen) out.stderr = raw.stderr;
    if (typeof raw.activeHubId === 'string' && HUB_ID_RE.test(raw.activeHubId)) out.activeHubId = raw.activeHubId;
    return ok(out);
  },
};

function decodeRemoteForward(raw: unknown): RemoteForward | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (typeof raw.hubId !== 'string' || !HUB_ID_RE.test(raw.hubId)) return undefined;
  if (typeof raw.m !== 'string' || !SAFE_TAB_ID_RE.test(raw.m)) return undefined;
  if (typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) return undefined;
  if (typeof raw.local !== 'number' || !Number.isInteger(raw.local) || raw.local < 1 || raw.local > 65535) return undefined;
  if (raw.mode !== 'auto' && raw.mode !== 'manual') return undefined;
  if (typeof raw.created !== 'string' || raw.created.length > 64) return undefined;
  if (typeof raw.connections !== 'number' || !Number.isInteger(raw.connections) || raw.connections < 0) return undefined;
  const out: RemoteForward = {
    hubId: raw.hubId,
    m: raw.m,
    port: raw.port,
    local: raw.local,
    mode: raw.mode,
    created: raw.created,
    connections: raw.connections,
  };
  if (raw.label !== undefined) {
    if (typeof raw.label !== 'string' || raw.label.length > CONTRACT_LIMITS.maxForwardLabelLen) return undefined;
    out.label = raw.label;
  }
  if (raw.suspended !== undefined) {
    if (typeof raw.suspended !== 'boolean') return undefined;
    out.suspended = raw.suspended;
  }
  return out;
}

const remoteForwardOpenSchema: Schema<RemoteForwardOpenArgs> = {
  description: 'open remote loopback port forward',
  limits: { maxMachineIdLen: CONTRACT_LIMITS.maxMachineIdLen, maxLabelLen: CONTRACT_LIMITS.maxForwardLabelLen },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    for (const k of Object.keys(raw)) {
      if (!FORWARD_OPEN_KEYS.has(k)) return fail('unexpected key');
    }
    if (typeof raw.m !== 'string' || !SAFE_TAB_ID_RE.test(raw.m)) return fail('invalid machine');
    if (typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) return fail('invalid port');
    const out: RemoteForwardOpenArgs = { m: raw.m, port: raw.port };
    if (raw.local !== undefined) {
      if (typeof raw.local !== 'number' || !Number.isInteger(raw.local) || raw.local < 1024 || raw.local > 65535) {
        return fail('invalid local port');
      }
      out.local = raw.local;
    }
    if (raw.label !== undefined) {
      if (typeof raw.label !== 'string' || raw.label.length > CONTRACT_LIMITS.maxForwardLabelLen) return fail('invalid label');
      out.label = raw.label;
    }
    if (raw.mode !== undefined) {
      if (raw.mode !== 'auto' && raw.mode !== 'manual') return fail('invalid mode');
      out.mode = raw.mode;
    }
    return ok(out);
  },
};

const remoteForwardSetSchema: Schema<RemoteForwardSetArgs> = {
  description: 'update remote loopback port forward',
  limits: { maxMachineIdLen: CONTRACT_LIMITS.maxMachineIdLen, maxLabelLen: CONTRACT_LIMITS.maxForwardLabelLen },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    for (const k of Object.keys(raw)) {
      if (!FORWARD_SET_KEYS.has(k)) return fail('unexpected key');
    }
    if (typeof raw.m !== 'string' || !SAFE_TAB_ID_RE.test(raw.m)) return fail('invalid machine');
    if (typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) return fail('invalid port');
    const out: RemoteForwardSetArgs = { m: raw.m, port: raw.port };
    if (raw.local !== undefined) {
      if (typeof raw.local !== 'number' || !Number.isInteger(raw.local) || raw.local < 1024 || raw.local > 65535) {
        return fail('invalid local port');
      }
      out.local = raw.local;
    }
    if ('label' in raw) {
      if (raw.label !== null && (typeof raw.label !== 'string' || raw.label.length > CONTRACT_LIMITS.maxForwardLabelLen)) {
        return fail('invalid label');
      }
      out.label = raw.label;
    }
    if (raw.mode !== undefined) {
      if (raw.mode !== 'auto' && raw.mode !== 'manual') return fail('invalid mode');
      out.mode = raw.mode;
    }
    return ok(out);
  },
};

const remoteForwardStopSchema: Schema<RemoteForwardStopArgs> = {
  description: 'stop remote loopback port forward',
  decode(raw) {
    if (!hasExactKeys(raw, ['m', 'port'])) return fail('expected {m, port}');
    if (typeof raw.m !== 'string' || !SAFE_TAB_ID_RE.test(raw.m)) return fail('invalid machine');
    if (typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) return fail('invalid port');
    return ok({ m: raw.m, port: raw.port });
  },
};

const remoteForwardResultSchema: Schema<RemoteForwardResult> = {
  description: 'remote loopback forward operation result',
  decode(raw) {
    if (!isPlainObject(raw) || typeof raw.ok !== 'boolean') return fail('invalid forward result');
    if (raw.ok) {
      const forward = decodeRemoteForward(raw.forward);
      return forward ? ok({ ok: true, forward }) : fail('invalid forward');
    }
    if (typeof raw.error !== 'string' || !REMOTE_FORWARD_ERRORS.has(raw.error)) return fail('invalid forward error');
    const out: Extract<RemoteForwardResult, { ok: false }> = { ok: false, error: raw.error as RemoteForwardError };
    if (typeof raw.message === 'string') out.message = raw.message.slice(0, CONTRACT_LIMITS.maxHubErrorLen);
    return ok(out);
  },
};

const remoteForwardListSchema: Schema<RemoteForwardListResult> = {
  description: 'remote loopback forward list result',
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    if (typeof raw.ok !== 'boolean' || typeof raw.available !== 'boolean') return fail('invalid flags');
    if (typeof raw.rev !== 'number' || !Number.isInteger(raw.rev) || raw.rev < 0) return fail('invalid rev');
    if (!Array.isArray(raw.forwards) || raw.forwards.length > CONTRACT_LIMITS.maxForwards) return fail('invalid forwards array');
    const forwards: RemoteForward[] = [];
    for (const item of raw.forwards) {
      const fw = decodeRemoteForward(item);
      if (!fw) return fail('invalid forward item');
      forwards.push(fw);
    }
    const out: RemoteForwardListResult = { ok: raw.ok, available: raw.available, rev: raw.rev, forwards };
    if (typeof raw.upgradeRequired === 'boolean') out.upgradeRequired = raw.upgradeRequired;
    if (typeof raw.error === 'string' && REMOTE_FORWARD_ERRORS.has(raw.error)) out.error = raw.error as RemoteForwardError;
    return ok(out);
  },
};

const remoteForwardsChangedSchema: Schema<RemoteForwardsChangedEvent> = {
  description: 'remote loopback forwards changed event',
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    if (typeof raw.hubId !== 'string' || !HUB_ID_RE.test(raw.hubId)) return fail('invalid hubId');
    if (typeof raw.rev !== 'number' || !Number.isInteger(raw.rev) || raw.rev < 0) return fail('invalid rev');
    if (!Array.isArray(raw.forwards) || raw.forwards.length > CONTRACT_LIMITS.maxForwards) return fail('invalid forwards array');
    const forwards: RemoteForward[] = [];
    for (const item of raw.forwards) {
      const fw = decodeRemoteForward(item);
      if (!fw) return fail('invalid forward item');
      forwards.push(fw);
    }
    const out: RemoteForwardsChangedEvent = { hubId: raw.hubId, rev: raw.rev, forwards };
    if (raw.stopped !== undefined) {
      if (!Array.isArray(raw.stopped) || raw.stopped.length > CONTRACT_LIMITS.maxForwards) return fail('invalid stopped array');
      const stopped: Array<{ m: string; port: number }> = [];
      for (const s of raw.stopped) {
        if (!hasExactKeys(s, ['m', 'port']) || typeof s.m !== 'string' || !SAFE_TAB_ID_RE.test(s.m)) return fail('invalid stopped item');
        if (typeof s.port !== 'number' || !Number.isInteger(s.port) || s.port < 1 || s.port > 65535) return fail('invalid stopped port');
        stopped.push({ m: s.m, port: s.port });
      }
      out.stopped = stopped;
    }
    return ok(out);
  },
};

// ---- Endpoint table ----

export interface EndpointSpec<P = unknown, R = unknown> {
  readonly name: string;
  readonly channel: string;
  readonly kind: EndpointKind;
  readonly windows: readonly HostWindow[];
  readonly modes: readonly HostMode[];
  readonly platforms?: readonly HostPlatform[];
  readonly params: Schema<P>;
  readonly result?: Schema<R>;
  readonly fallback?: R;
}

const ALL_WINDOWS: readonly HostWindow[] = ['main', 'detached'];
const MAIN_ONLY: readonly HostWindow[] = ['main'];
const DETACHED_ONLY: readonly HostWindow[] = ['detached'];
const ALL_MODES: readonly HostMode[] = ['local', 'remote'];
const LOCAL_ONLY: readonly HostMode[] = ['local'];
const REMOTE_ONLY: readonly HostMode[] = ['remote'];
const MAC_ONLY: readonly HostPlatform[] = ['darwin'];

/** Authoritative IPC endpoint table for window.desktopShell. Both the preload's
 * window.desktopShell types and the main process's IPC validator/decoders are
 * derived from this table. */
export const HOST_ENDPOINTS = {
  // Menu
  'menu.command': {
    name: 'menu.command',
    channel: 'desktop:command',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: commandSchema,
  },
  'menu.setDisabled': {
    name: 'menu.setDisabled',
    channel: 'desktop:menu-state',
    kind: 'send',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: disabledCommandsSchema,
  },

  // Folder queue (local integrated mode only)
  'folderQueue.open': {
    name: 'folderQueue.open',
    channel: 'desktop:open-folders',
    kind: 'event',
    windows: MAIN_ONLY,
    modes: LOCAL_ONLY,
    params: openedFoldersSchema,
  },
  'folderQueue.wanted': {
    name: 'folderQueue.wanted',
    channel: 'desktop:folders-wanted',
    kind: 'send',
    windows: MAIN_ONLY,
    modes: LOCAL_ONLY,
    params: booleanSchema,
  },

  // Full Disk Access / Privacy (macOS local integrated mode only)
  'fullDiskAccess.open': {
    name: 'fullDiskAccess.open',
    channel: 'desktop:open-full-disk-access',
    kind: 'send',
    windows: MAIN_ONLY,
    modes: LOCAL_ONLY,
    platforms: MAC_ONLY,
    params: voidSchema,
  },
  'fullDiskAccess.revealTerminalCore': {
    name: 'fullDiskAccess.revealTerminalCore',
    channel: 'desktop:reveal-terminal-core',
    kind: 'send',
    windows: MAIN_ONLY,
    modes: LOCAL_ONLY,
    platforms: MAC_ONLY,
    params: voidSchema,
  },
  'fullDiskAccess.relaunch': {
    name: 'fullDiskAccess.relaunch',
    channel: 'desktop:relaunch',
    kind: 'send',
    windows: MAIN_ONLY,
    modes: LOCAL_ONLY,
    platforms: MAC_ONLY,
    params: voidSchema,
  },

  // Haptics (macOS)
  'haptics.tick': {
    name: 'haptics.tick',
    channel: 'desktop:haptic',
    kind: 'send',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    platforms: MAC_ONLY,
    params: voidSchema,
  },

  // Close confirmation
  'closeConfirm.setUnsaved': {
    name: 'closeConfirm.setUnsaved',
    channel: 'desktop:unsaved',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: intRangeSchema(0, CONTRACT_LIMITS.maxUnsavedCount, 'unsaved count'),
  },
  'closeConfirm.request': {
    name: 'closeConfirm.request',
    channel: 'desktop:close-request',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: closeReasonSchema,
  },
  'closeConfirm.answer': {
    name: 'closeConfirm.answer',
    channel: 'desktop:close-answer',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: closeAnswerSchema,
  },

  // Vault user verification (local & remote via session verify key)
  'vault.available': {
    name: 'vault.available',
    channel: 'desktop:verify-available',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: voidSchema,
    result: verifyKindSchema,
    fallback: null as VerifyKind,
  },
  'vault.prove': {
    name: 'vault.prove',
    channel: 'desktop:verify-prove',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: nonceSchema,
    result: hexMacOrNullSchema,
    fallback: null as string | null,
  },
  'vault.canUnlock': {
    name: 'vault.canUnlock',
    channel: 'desktop:verify-can-unlock',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: voidSchema,
    result: booleanSchema,
    fallback: false,
  },
  'vault.unlock': {
    name: 'vault.unlock',
    channel: 'desktop:verify-unlock',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: nonceSchema,
    result: unlockResultSchema,
    fallback: null as DesktopUnlock | 'none' | null,
  },
  'vault.enroll': {
    name: 'vault.enroll',
    channel: 'desktop:verify-enroll',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: nonceSchema,
    result: enrollResultSchema,
    fallback: null as DesktopEnroll | null,
  },

  // App process metrics
  'metrics.sample': {
    name: 'metrics.sample',
    channel: 'desktop:metrics',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: voidSchema,
    result: metricsListSchema,
    fallback: [] as ProcessUsage[],
  },

  // Native browser views (WebContentsView) and guest events
  'browser.open': {
    name: 'browser.open',
    channel: 'desktop:browser-open',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: webUrlSchema,
  },
  'browser.keyUp': {
    name: 'browser.keyUp',
    channel: 'desktop:browser-key-up',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: swipeKeySchema,
  },
  'browser.create': {
    name: 'browser.create',
    channel: 'desktop:browser-create',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: browserCreateSchema,
    result: browserViewResultSchema,
    fallback: { ok: false, error: 'unavailable' } as BrowserViewResult,
  },
  'browser.place': {
    name: 'browser.place',
    channel: 'desktop:browser-place',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: browserPlaceSchema,
  },
  'browser.navigate': {
    name: 'browser.navigate',
    channel: 'desktop:browser-navigate',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: browserNavigateSchema,
    result: browserViewResultSchema,
    fallback: { ok: false, error: 'unavailable' } as BrowserViewResult,
  },
  'browser.goBack': {
    name: 'browser.goBack',
    channel: 'desktop:browser-go-back',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: viewIdSchema,
  },
  'browser.goForward': {
    name: 'browser.goForward',
    channel: 'desktop:browser-go-forward',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: viewIdSchema,
  },
  'browser.reload': {
    name: 'browser.reload',
    channel: 'desktop:browser-reload',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: viewIdSchema,
  },
  'browser.stop': {
    name: 'browser.stop',
    channel: 'desktop:browser-stop',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: viewIdSchema,
  },
  'browser.devtools': {
    name: 'browser.devtools',
    channel: 'desktop:browser-devtools',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: viewIdSchema,
    result: booleanSchema,
    fallback: false,
  },
  'browser.setShortcuts': {
    name: 'browser.setShortcuts',
    channel: 'desktop:browser-set-shortcuts',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: browserShortcutsSchema,
  },
  'browser.reparent': {
    name: 'browser.reparent',
    channel: 'desktop:browser-reparent',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: browserReparentSchema,
    result: booleanSchema,
    fallback: false,
  },
  'browser.destroy': {
    name: 'browser.destroy',
    channel: 'desktop:browser-destroy',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: viewIdSchema,
  },
  'browser.closePopup': {
    name: 'browser.closePopup',
    channel: 'desktop:browser-close-popup',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: viewIdSchema,
  },
  'browser.focus': {
    name: 'browser.focus',
    channel: 'desktop:browser-focus',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: viewIdSchema,
  },
  'browser.navState': {
    name: 'browser.navState',
    channel: 'desktop:browser-nav-state',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: browserNavStateSchema,
  },
  'browser.popupOpen': {
    name: 'browser.popupOpen',
    channel: 'desktop:browser-popup-open',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: browserPopupOpenSchema,
  },
  'browser.popupClosed': {
    name: 'browser.popupClosed',
    channel: 'desktop:browser-popup-closed',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: browserPopupClosedSchema,
  },
  'browser.viewFocus': {
    name: 'browser.viewFocus',
    channel: 'desktop:browser-view-focus',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: browserViewFocusSchema,
  },
  'browser.shortcut': {
    name: 'browser.shortcut',
    channel: 'desktop:browser-shortcut',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: browserShortcutEventSchema,
  },
  'browser.findInPage': {
    name: 'browser.findInPage',
    channel: 'desktop:browser-find-in-page',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: browserFindInPageSchema,
  },
  'browser.stopFindInPage': {
    name: 'browser.stopFindInPage',
    channel: 'desktop:browser-stop-find-in-page',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: browserStopFindInPageSchema,
  },
  'browser.foundInPage': {
    name: 'browser.foundInPage',
    channel: 'desktop:browser-found-in-page',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: browserFoundInPageSchema,
  },

  // Browser identity partitions & Web Apps whitelist
  'profiles.deletePartition': {
    name: 'profiles.deletePartition',
    channel: 'desktop:profiles-delete-partition',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: profileIdSchema,
    result: booleanSchema,
    fallback: false,
  },
  'profiles.sync': {
    name: 'profiles.sync',
    channel: 'desktop:profiles-sync',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: voidSchema,
    result: profileSyncResultSchema,
    fallback: { ok: false, profiles: [] } as ProfileSyncResult,
  },
  'profiles.appIcons': {
    name: 'profiles.appIcons',
    channel: 'desktop:profiles-app-icons',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: voidSchema,
    result: webAppIconListSchema,
    fallback: { icons: [] } as WebAppIconList,
  },
  'profiles.appIcon': {
    name: 'profiles.appIcon',
    channel: 'desktop:profiles-app-icon',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: webAppIconUpdateSchema,
  },

  // Isolated-origin VS Code views (WebContentsView per hub+machine)
  'vscode.open': {
    name: 'vscode.open',
    channel: 'desktop:vscode-open',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: vscodeOpenSchema,
    result: booleanSchema,
    fallback: false,
  },
  'vscode.place': {
    name: 'vscode.place',
    channel: 'desktop:vscode-place',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: browserPlaceSchema,
  },
  'vscode.destroy': {
    name: 'vscode.destroy',
    channel: 'desktop:vscode-destroy',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: viewIdSchema,
  },
  'vscode.focus': {
    name: 'vscode.focus',
    channel: 'desktop:vscode-focus',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: viewIdSchema,
  },
  'vscode.reparent': {
    name: 'vscode.reparent',
    channel: 'desktop:vscode-reparent',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: browserReparentSchema,
    result: booleanSchema,
    fallback: false,
  },
  'vscode.viewFocus': {
    name: 'vscode.viewFocus',
    channel: 'desktop:vscode-view-focus',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: vscodeViewFocusSchema,
  },

  // Integrated titlebar (macOS)
  'titlebar.fullScreen': {
    name: 'titlebar.fullScreen',
    channel: 'desktop:full-screen',
    kind: 'event',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    platforms: MAC_ONLY,
    params: booleanSchema,
  },
  'titlebar.fullScreenQuery': {
    name: 'titlebar.fullScreenQuery',
    channel: 'desktop:full-screen-query',
    kind: 'send',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    platforms: MAC_ONLY,
    params: voidSchema,
  },

  // Native notifications & badge
  'notifications.supported': {
    name: 'notifications.supported',
    channel: 'desktop:notify-supported',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: voidSchema,
    result: booleanSchema,
    fallback: false,
  },
  'notifications.show': {
    name: 'notifications.show',
    channel: 'desktop:notify-show',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: notificationOptionsSchema,
    result: booleanSchema,
    fallback: false,
  },
  'notifications.close': {
    name: 'notifications.close',
    channel: 'desktop:notify-close',
    kind: 'send',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: notifyTagSchema,
  },
  'notifications.setBadgeCount': {
    name: 'notifications.setBadgeCount',
    channel: 'desktop:notify-badge',
    kind: 'send',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: intRangeSchema(0, CONTRACT_LIMITS.maxBadgeCount, 'badge count'),
  },
  'notifications.click': {
    name: 'notifications.click',
    channel: 'desktop:notify-click',
    kind: 'event',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: notificationTargetSchema,
  },
  'notifications.clickWanted': {
    name: 'notifications.clickWanted',
    channel: 'desktop:notify-click-wanted',
    kind: 'send',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: booleanSchema,
  },

  // Standalone secondary tab windows
  'windows.openTab': {
    name: 'windows.openTab',
    channel: 'desktop:window-open-tab',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: openTabOptionsSchema,
    result: booleanSchema,
    fallback: false,
  },
  'windows.focusMain': {
    name: 'windows.focusMain',
    channel: 'desktop:window-focus-main',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: voidSchema,
  },
  'windows.isOverMain': {
    name: 'windows.isOverMain',
    channel: 'desktop:window-is-over-main',
    kind: 'call',
    windows: DETACHED_ONLY,
    modes: ALL_MODES,
    params: screenPointSchema,
    result: booleanSchema,
    fallback: false,
  },

  // Paired remote Hubs (Step 3: local & remote main windows)
  'hubs.list': {
    name: 'hubs.list',
    channel: 'desktop:hubs-list',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: voidSchema,
    result: hubListSnapshotSchema,
    fallback: { activeHubId: 'local', devicePubkey: '', hubs: [] } as HubListSnapshot,
  },
  'hubs.pairSsh': {
    name: 'hubs.pairSsh',
    channel: 'desktop:hubs-pair-ssh',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: pairSshArgsSchema,
    result: pairSshResultSchema,
    fallback: { ok: false, error: 'unavailable' } as PairSshResult,
  },
  'hubs.pairOffer': {
    name: 'hubs.pairOffer',
    channel: 'desktop:hubs-pair-offer',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: pairOfferArgsSchema,
    result: pairOfferResultSchema,
    fallback: { ok: false, error: 'unavailable' } as PairOfferResult,
  },
  'hubs.cancelPair': {
    name: 'hubs.cancelPair',
    channel: 'desktop:hubs-cancel-pair',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: voidSchema,
    result: booleanSchema,
    fallback: false,
  },
  'hubs.pairProgress': {
    name: 'hubs.pairProgress',
    channel: 'desktop:hubs-pair-progress',
    kind: 'event',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: hubPairProgressSchema,
  },
  'hubs.remove': {
    name: 'hubs.remove',
    channel: 'desktop:hubs-remove',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: hubIdSchema,
    result: booleanSchema,
    fallback: false,
  },
  'hubs.switchWindowHub': {
    name: 'hubs.switchWindowHub',
    channel: 'desktop:hubs-switch-window',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: hubIdSchema,
    result: booleanSchema,
    fallback: false,
  },
  'hubs.reconnect': {
    name: 'hubs.reconnect',
    channel: 'desktop:hubs-reconnect',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: hubIdSchema,
    result: booleanSchema,
    fallback: false,
  },
  'hubs.setNotifications': {
    name: 'hubs.setNotifications',
    channel: 'desktop:hubs-set-notifications',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: hubNotificationsArgsSchema,
    result: booleanSchema,
    fallback: false,
  },
  'hubs.status': {
    name: 'hubs.status',
    channel: 'desktop:hubs-status',
    kind: 'event',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: hubStatusEventSchema,
  },

  // Remote loopback port forwards (Step 3: desktop-managed loopback listeners, remote windows only)
  'forwards.open': {
    name: 'forwards.open',
    channel: 'desktop:forwards-open',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: REMOTE_ONLY,
    params: remoteForwardOpenSchema,
    result: remoteForwardResultSchema,
    fallback: { ok: false, error: 'unavailable' } as RemoteForwardResult,
  },
  'forwards.set': {
    name: 'forwards.set',
    channel: 'desktop:forwards-set',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: REMOTE_ONLY,
    params: remoteForwardSetSchema,
    result: remoteForwardResultSchema,
    fallback: { ok: false, error: 'unavailable' } as RemoteForwardResult,
  },
  'forwards.stop': {
    name: 'forwards.stop',
    channel: 'desktop:forwards-stop',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: REMOTE_ONLY,
    params: remoteForwardStopSchema,
    result: booleanSchema,
    fallback: false,
  },
  'forwards.list': {
    name: 'forwards.list',
    channel: 'desktop:forwards-list',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: REMOTE_ONLY,
    params: voidSchema,
    result: remoteForwardListSchema,
    fallback: { ok: false, available: false, rev: 0, forwards: [], error: 'unavailable' } as RemoteForwardListResult,
  },
  'forwards.changed': {
    name: 'forwards.changed',
    channel: 'desktop:forwards-changed',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: REMOTE_ONLY,
    params: remoteForwardsChangedSchema,
  },
} as const satisfies Record<string, EndpointSpec<unknown, unknown>>;

export type EndpointTable = typeof HOST_ENDPOINTS;
export type EndpointName = keyof EndpointTable;
export type EndpointEntry<K extends EndpointName = EndpointName> = EndpointTable[K];
export type CallEndpointName = { [K in EndpointName]: EndpointTable[K]['kind'] extends 'call' ? K : never }[EndpointName];
export type SendEndpointName = { [K in EndpointName]: EndpointTable[K]['kind'] extends 'send' ? K : never }[EndpointName];
export type EventEndpointName = { [K in EndpointName]: EndpointTable[K]['kind'] extends 'event' ? K : never }[EndpointName];
export type InboundEndpointName = CallEndpointName | SendEndpointName;
export type EndpointChannel<K extends EndpointName = EndpointName> = EndpointTable[K]['channel'];
export type EndpointParams<K extends EndpointName> = SchemaType<EndpointTable[K]['params']>;
export type EndpointResult<K extends EndpointName> = EndpointTable[K] extends { readonly result: Schema<infer R> } ? R : void;

/** Flat list of every declared endpoint spec. */
export const HOST_ENDPOINT_LIST: readonly EndpointEntry[] = Object.values(HOST_ENDPOINTS);

/** Fast lookup from IPC channel string to its endpoint spec. */
export const HOST_ENDPOINTS_BY_CHANNEL: ReadonlyMap<string, EndpointEntry> = new Map(HOST_ENDPOINT_LIST.map((ep) => [ep.channel, ep]));

/** Returns true when endpoint permits the given window, mode, and OS platform. */
export function endpointPermits(ep: EndpointSpec<unknown, unknown>, window: HostWindow, mode: HostMode, platform: string): boolean {
  if (!ep.windows.includes(window)) return false;
  if (!ep.modes.includes(mode)) return false;
  if (ep.platforms && !ep.platforms.includes(platform as HostPlatform)) return false;
  return true;
}

/** Decodes a raw IPC argument against an endpoint's parameter schema. */
export function decodeEndpointParams<K extends EndpointName>(name: K, raw: unknown): DecodeResult<EndpointParams<K>> {
  return HOST_ENDPOINTS[name].params.decode(raw) as DecodeResult<EndpointParams<K>>;
}

/** Decodes a raw IPC response against a `call` endpoint's result schema. */
export function decodeEndpointResult<K extends CallEndpointName>(name: K, raw: unknown): DecodeResult<EndpointResult<K>> {
  return HOST_ENDPOINTS[name].result.decode(raw) as DecodeResult<EndpointResult<K>>;
}

// ---- Derived window.desktopShell TypeScript interface ----

type CallMethod<K extends CallEndpointName> =
  EndpointParams<K> extends void ? () => Promise<EndpointResult<K>> : (arg: EndpointParams<K>) => Promise<EndpointResult<K>>;

type SendMethod<K extends SendEndpointName> = EndpointParams<K> extends void ? () => void : (arg: EndpointParams<K>) => void;

type EventMethod<K extends EventEndpointName> =
  undefined extends EndpointParams<K>
    ? (fn: (payload?: EndpointParams<K>) => void) => () => void
    : (fn: (payload: EndpointParams<K>) => void) => () => void;

/** Secondary standalone tab windows managed by the desktop shell. */
export interface DesktopWindows {
  openTab: CallMethod<'windows.openTab'>;
  focusMain: SendMethod<'windows.focusMain'>;
  isOverMain(screenX: number, screenY: number): Promise<EndpointResult<'windows.isOverMain'>>;
}

export interface DesktopNotifications {
  supported: CallMethod<'notifications.supported'>;
  show: CallMethod<'notifications.show'>;
  close: SendMethod<'notifications.close'>;
  setBadgeCount?: SendMethod<'notifications.setBadgeCount'>;
  onClick: EventMethod<'notifications.click'>;
}

export interface DesktopBrowser {
  onOpen: EventMethod<'browser.open'>;
  onKeyUp?: EventMethod<'browser.keyUp'>;
  create?: CallMethod<'browser.create'>;
  place?: SendMethod<'browser.place'>;
  navigate?: CallMethod<'browser.navigate'>;
  goBack?: SendMethod<'browser.goBack'>;
  goForward?: SendMethod<'browser.goForward'>;
  reload?: SendMethod<'browser.reload'>;
  stop?: SendMethod<'browser.stop'>;
  devtools?: CallMethod<'browser.devtools'>;
  setShortcuts?: SendMethod<'browser.setShortcuts'>;
  reparent?: CallMethod<'browser.reparent'>;
  destroy?: SendMethod<'browser.destroy'>;
  closePopup?: SendMethod<'browser.closePopup'>;
  focus?: SendMethod<'browser.focus'>;
  onNavState?: EventMethod<'browser.navState'>;
  onPopupOpen?: EventMethod<'browser.popupOpen'>;
  onPopupClosed?: EventMethod<'browser.popupClosed'>;
  onViewFocus?: EventMethod<'browser.viewFocus'>;
  onShortcut?: EventMethod<'browser.shortcut'>;
  findInPage?: SendMethod<'browser.findInPage'>;
  stopFindInPage?: SendMethod<'browser.stopFindInPage'>;
  onFoundInPage?: EventMethod<'browser.foundInPage'>;
}

export interface DesktopProfiles {
  deletePartition?: CallMethod<'profiles.deletePartition'>;
  sync: CallMethod<'profiles.sync'>;
  appIcons?: CallMethod<'profiles.appIcons'>;
  onAppIcon?: EventMethod<'profiles.appIcon'>;
}

export interface DesktopVscode {
  open: CallMethod<'vscode.open'>;
  place: SendMethod<'vscode.place'>;
  destroy: SendMethod<'vscode.destroy'>;
  focus: SendMethod<'vscode.focus'>;
  reparent: CallMethod<'vscode.reparent'>;
  onFocus: EventMethod<'vscode.viewFocus'>;
}

export interface DesktopVerifyUser {
  available: CallMethod<'vault.available'>;
  canUnlock: CallMethod<'vault.canUnlock'>;
  prove: CallMethod<'vault.prove'>;
  unlock: CallMethod<'vault.unlock'>;
  enroll: CallMethod<'vault.enroll'>;
}

export interface DesktopPrivacy {
  openFullDiskAccess: SendMethod<'fullDiskAccess.open'>;
  revealTerminalCore: SendMethod<'fullDiskAccess.revealTerminalCore'>;
  relaunch: SendMethod<'fullDiskAccess.relaunch'>;
}

export interface DesktopTitlebar extends DesktopTitlebarMeta {
  onFullScreen: EventMethod<'titlebar.fullScreen'>;
}

export interface DesktopHubs {
  list: CallMethod<'hubs.list'>;
  pairSsh: CallMethod<'hubs.pairSsh'>;
  pairOffer?: CallMethod<'hubs.pairOffer'>;
  cancelPair?: CallMethod<'hubs.cancelPair'>;
  onPairProgress?: EventMethod<'hubs.pairProgress'>;
  remove: CallMethod<'hubs.remove'>;
  switchWindowHub: CallMethod<'hubs.switchWindowHub'>;
  reconnect: CallMethod<'hubs.reconnect'>;
  setNotifications: CallMethod<'hubs.setNotifications'>;
  onStatus: EventMethod<'hubs.status'>;
}

export interface DesktopForwards {
  open: CallMethod<'forwards.open'>;
  set: CallMethod<'forwards.set'>;
  stop: CallMethod<'forwards.stop'>;
  list: CallMethod<'forwards.list'>;
  onChanged: EventMethod<'forwards.changed'>;
}

/** Preload bridge exposed on window.desktopShell in the main window (derived
 * from HOST_ENDPOINTS). Only web/src/host/desktop/ may access this directly. */
export interface DesktopShell {
  /** True when this page is a detached secondary tab window rather than the main window. */
  detached?: boolean;
  /** Hub mode for this window ('local' integrated hub, or 'remote' hub). Defaults to 'local'. */
  mode?: HostMode;
  onCommand: EventMethod<'menu.command'>;
  /** Where a file the user dropped on the page (or picked) is on disk; empty
   * for anything else. Implemented purely in preload via webUtils.getPathForFile. */
  pathForFile(file: File): string;
  onOpenFolders?: EventMethod<'folderQueue.open'>;
  setDisabledCommands?: SendMethod<'menu.setDisabled'>;
  privacy?: DesktopPrivacy;
  titlebar?: DesktopTitlebar;
  setUnsaved: SendMethod<'closeConfirm.setUnsaved'>;
  onCloseRequest: EventMethod<'closeConfirm.request'>;
  answerClose: SendMethod<'closeConfirm.answer'>;
  verifyUser?: DesktopVerifyUser;
  browser?: DesktopBrowser;
  profiles?: DesktopProfiles;
  vscode?: DesktopVscode;
  hubs?: DesktopHubs;
  forwards?: DesktopForwards;
  metrics?: CallMethod<'metrics.sample'>;
  notifications?: DesktopNotifications;
  windows?: DesktopWindows;
  materials?: readonly string[];
  haptic?: SendMethod<'haptics.tick'>;
}

/** Narrow per-window bridge exposed to detached tab windows (least privilege:
 * omits main-window-only privacy, titlebar, vault biometric, notifications,
 * metrics, opened-folder queue, profile partition deletion, hubs management,
 * and menu-state controls). */
export type DetachedDesktopShell = Pick<
  DesktopShell,
  | 'detached'
  | 'mode'
  | 'onCommand'
  | 'pathForFile'
  | 'setUnsaved'
  | 'onCloseRequest'
  | 'answerClose'
  | 'windows'
  | 'browser'
  | 'profiles'
  | 'vscode'
  | 'forwards'
  | 'materials'
>;

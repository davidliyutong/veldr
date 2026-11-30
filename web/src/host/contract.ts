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
export type CloseReason = 'close' | 'quit';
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

/** Result of refreshing the main process's profile partition whitelist from /api/web-apps. */
export interface ProfileSyncResult {
  ok: boolean;
  profiles: string[];
}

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
  maxNavTitleLen: 512,
  maxFaviconLen: 49_152,
  maxNavErrorTextLen: 512,
  maxViewDim: 16_384,
  maxMachineIdLen: 128,
  maxHubIdLen: 64,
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
const BROWSER_CREATE_KEYS: ReadonlySet<string> = new Set(['viewId', 'url', 'profile', 'isApp']);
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
    return raw === undefined || raw === 'close' || raw === 'quit' ? ok(raw) : fail('invalid close reason');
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
}

export interface DesktopProfiles {
  deletePartition?: CallMethod<'profiles.deletePartition'>;
  sync: CallMethod<'profiles.sync'>;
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
  metrics?: CallMethod<'metrics.sample'>;
  notifications?: DesktopNotifications;
  windows?: DesktopWindows;
  materials?: readonly string[];
  haptic?: SendMethod<'haptics.tick'>;
}

/** Narrow per-window bridge exposed to detached tab windows (least privilege:
 * omits main-window-only privacy, titlebar, vault biometric, notifications,
 * metrics, opened-folder queue, profile partition deletion, and menu-state controls). */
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
  | 'materials'
>;

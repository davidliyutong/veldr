// Window, menu, folder queue, close confirmation, haptics, titlebar,
// metrics, and desktop channel IPC contract definitions.

import {
  ALL_MODES,
  ALL_WINDOWS,
  booleanSchema,
  CONTRACT_LIMITS,
  CONTROL_CHARS,
  DETACHED_ONLY,
  fail,
  hasExactKeys,
  intRangeSchema,
  isPlainObject,
  LOCAL_ONLY,
  MAC_ONLY,
  MAIN_ONLY,
  ok,
  SAFE_TAB_ID_RE,
  voidSchema,
  type EndpointSpec,
  type Schema,
} from './schema';

/** Folders opened with the app (dropped on its Dock icon) in one request,
 * and how many other items came with them. */
export interface OpenedFolders {
  folders: string[];
  skipped: number;
}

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

export type CloseAnswer = 'asking' | 'close' | 'stay';
/** Why the shell asks a page about its unsaved changes: its window closes,
 * the app quits, or a hub switch replaces the window (the desktop shell). */
export type CloseReason = 'close' | 'quit' | 'switch';

/** OS/shell desktop presence snapshot pushed by the desktop main process. */
export interface DesktopPresenceState {
  /** Milliseconds since the last human input across app windows, child views, or OS. */
  readonly idleMs: number;
  /** Whether any tracked app window or child WebContentsView currently has focus. */
  readonly focused: boolean;
  /** Whether the OS screen is locked or the system is suspending. */
  readonly screenLocked: boolean;
}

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
   * backend/shared/proto/hublink/bridgewire.ts's. */
  open(path: string, protocols: string[]): string;
}

/** The member of the window message that carries a channel's port. */
export const CHANNEL_PORT = 'desktopChannelPort';

// ---- Validation helpers & decoders ----

const COMMAND_ID_RE = /^[a-z]+(?:\.[A-Za-z0-9]+)+$/;
const OPEN_TAB_KEYS: ReadonlySet<string> = new Set(['m', 'pane', 'x', 'y', 'width', 'height', 'title']);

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

// ---- Schemas ----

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

const MAX_PRESENCE_IDLE_MS = 30 * 24 * 3600_000;

const desktopPresenceStateSchema: Schema<DesktopPresenceState> = {
  description: 'desktop presence snapshot',
  limits: { maxIdleMs: MAX_PRESENCE_IDLE_MS },
  decode(raw) {
    if (!hasExactKeys(raw, ['idleMs', 'focused', 'screenLocked'])) return fail('expected {idleMs, focused, screenLocked}');
    const { idleMs, focused, screenLocked } = raw;
    if (typeof idleMs !== 'number' || !Number.isFinite(idleMs) || idleMs < 0 || idleMs > MAX_PRESENCE_IDLE_MS) {
      return fail('invalid idleMs');
    }
    if (typeof focused !== 'boolean' || typeof screenLocked !== 'boolean') {
      return fail('invalid presence booleans');
    }
    return ok({ idleMs: Math.trunc(idleMs), focused, screenLocked });
  },
};

// ---- Endpoints ----

export const WINDOW_ENDPOINTS = {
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

  // Desktop human presence (window focus, sub-view input, OS lock/idle)
  'presence.state': {
    name: 'presence.state',
    channel: 'desktop:presence-state',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: desktopPresenceStateSchema,
  },
  'presence.query': {
    name: 'presence.query',
    channel: 'desktop:presence-query',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: voidSchema,
  },
} as const satisfies Record<string, EndpointSpec<unknown, unknown>>;

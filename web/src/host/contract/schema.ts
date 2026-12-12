// Shared primitives, parameter limits, regex guards, and reusable schemas
// for the desktop shell IPC contract. Strictly zero external imports.

export type HostWindow = 'main' | 'detached';
export type HostMode = 'local' | 'remote';
export type EndpointKind = 'call' | 'send' | 'event';
export type HostPlatform = 'darwin' | 'win32' | 'linux';

/** Rectangle in CSS pixels relative to the host window's viewport. */
export interface ViewRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Destination window for reparenting an existing WebContentsView without reload. */
export type ReparentTarget = { window: 'main' } | { window: 'self' } | { window: 'detached'; m: string; pane: string };

/** Placement update for a native WebContentsView (`null` hides it). */
export interface ViewPlaceArgs {
  viewId: string;
  rect: ViewRect | null;
}

/** Request to move an existing WebContentsView into another app window. */
export interface ViewReparentArgs {
  viewId: string;
  target: ReparentTarget;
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
  /** Downloads the page asks about at once (download.ts keeps fewer). */
  maxDownloads: 200,
  /** Desktop shell diagnostics ring snapshot cap & field length bounds. */
  maxDiagnosticEntries: 500,
  maxDiagnosticChannelLen: 64,
  maxDiagnosticCodeLen: 64,
  maxDiagnosticMessageLen: 4096,
  maxDiagnosticDetailLen: 16_384,
} as const;

// ---- Schema & decoder primitives ----

export type DecodeResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };

export interface Schema<T> {
  readonly description: string;
  readonly limits?: Readonly<Record<string, number | string>>;
  decode(raw: unknown): DecodeResult<T>;
}

export type SchemaType<S> = S extends Schema<infer T> ? T : never;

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

export const ALL_WINDOWS: readonly HostWindow[] = ['main', 'detached'];
export const MAIN_ONLY: readonly HostWindow[] = ['main'];
export const DETACHED_ONLY: readonly HostWindow[] = ['detached'];
export const ALL_MODES: readonly HostMode[] = ['local', 'remote'];
export const LOCAL_ONLY: readonly HostMode[] = ['local'];
export const REMOTE_ONLY: readonly HostMode[] = ['remote'];
export const MAC_ONLY: readonly HostPlatform[] = ['darwin'];

export function ok<T>(value: T): DecodeResult<T> {
  return { ok: true, value };
}

export function fail<T = never>(reason: string): DecodeResult<T> {
  return { ok: false, reason };
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function hasExactKeys(v: unknown, keys: readonly string[]): v is Record<string, unknown> {
  if (!isPlainObject(v)) return false;
  const got = Object.keys(v);
  return got.length === keys.length && keys.every((k) => Object.hasOwn(v, k));
}

export const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
export const HEX64_RE = /^[0-9a-f]{64}$/;
export const SAFE_TAB_ID_RE = /^[A-Za-z0-9._:@/-]{1,128}$/;
export const VIEW_ID_RE = /^[A-Za-z0-9._:|/-]{1,160}$/;
export const PROFILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const HUB_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const INSTANCE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export const voidSchema: Schema<void> = {
  description: 'void (no arguments)',
  limits: { maxArgs: 0 },
  decode(raw) {
    return raw === undefined ? ok(undefined) : fail('expected no arguments');
  },
};

export const booleanSchema: Schema<boolean> = {
  description: 'boolean',
  decode(raw) {
    return typeof raw === 'boolean' ? ok(raw) : fail('expected boolean');
  },
};

export function intRangeSchema(min: number, max: number, label: string): Schema<number> {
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

export const webUrlSchema: Schema<string> = {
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

export const viewIdSchema: Schema<string> = {
  description: 'native view id',
  limits: { maxLen: CONTRACT_LIMITS.maxViewIdLen },
  decode(raw) {
    return typeof raw === 'string' && VIEW_ID_RE.test(raw) ? ok(raw) : fail('invalid viewId');
  },
};

export const profileIdSchema: Schema<string> = {
  description: 'browser profile id',
  limits: { maxLen: CONTRACT_LIMITS.maxProfileIdLen },
  decode(raw) {
    return typeof raw === 'string' && PROFILE_ID_RE.test(raw) ? ok(raw) : fail('invalid profileId');
  },
};

export function decodeViewRect(raw: unknown): ViewRect | undefined {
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

export function decodeReparentTarget(raw: unknown): ReparentTarget | undefined {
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

export const viewPlaceSchema: Schema<ViewPlaceArgs> = {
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

export const viewReparentSchema: Schema<ViewReparentArgs> = {
  description: 'reparent native view to another window',
  limits: { maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen, maxTabIdLen: CONTRACT_LIMITS.maxTabIdLen },
  decode(raw) {
    if (!hasExactKeys(raw, ['viewId', 'target'])) return fail('expected {viewId, target}');
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    const target = decodeReparentTarget(raw.target);
    return target ? ok({ viewId: raw.viewId, target }) : fail('invalid reparent target');
  },
};

/** An optional plain-text argument: undefined when absent or empty, null when invalid. */
export function optionalText(v: unknown, max: number): string | undefined | null {
  if (v === undefined || v === '') return undefined;
  if (typeof v !== 'string' || v.length > max || CONTROL_CHARS.test(v)) return null;
  return v.trim() || undefined;
}

// Shared primitives, parameter limits, regex guards, and reusable schemas
// for the desktop shell IPC contract.
import * as z from 'zod/mini';

// This module initializes before the first object schema. Sandboxed windows
// must never probe dynamic code generation, even inside a try/catch.
z.config({ jitless: true });

export function boundedList<T extends z.ZodMiniType>(item: T, max: number) {
  // Reject oversized input before Zod visits elements and builds errors.
  return z.pipe(
    z.transform((v: unknown, ctx) => {
      if (Array.isArray(v) && v.length <= max) return v;
      ctx.issues.push({ code: 'custom', input: v });
      return z.NEVER;
    }),
    z.array(item).check(z.maxLength(max)),
  );
}

export type HostWindow = 'main' | 'detached';
export type HostMode = 'local' | 'remote';
export type EndpointKind = 'call' | 'send' | 'event';
export type HostPlatform = 'darwin' | 'win32' | 'linux';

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

export type DecodeResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };

export interface EndpointSpec<P = unknown, R = unknown> {
  readonly name: string;
  readonly channel: string;
  readonly kind: EndpointKind;
  readonly windows: readonly HostWindow[];
  readonly modes: readonly HostMode[];
  readonly platforms?: readonly HostPlatform[];
  readonly params: z.ZodMiniType<P>;
  readonly decode?: (raw: unknown) => DecodeResult<P>;
  readonly result?: z.ZodMiniType<R>;
  readonly fallback?: R;
}

export const ALL_WINDOWS: readonly HostWindow[] = ['main', 'detached'];
export const MAIN_ONLY: readonly HostWindow[] = ['main'];
export const DETACHED_ONLY: readonly HostWindow[] = ['detached'];
export const ALL_MODES: readonly HostMode[] = ['local', 'remote'];
export const LOCAL_ONLY: readonly HostMode[] = ['local'];
export const REMOTE_ONLY: readonly HostMode[] = ['remote'];
export const MAC_ONLY: readonly HostPlatform[] = ['darwin'];

export const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
export const HEX64_RE = /^[0-9a-f]{64}$/;
export const SAFE_TAB_ID_RE = /^[A-Za-z0-9._:@/-]{1,128}$/;
export const VIEW_ID_RE = /^[A-Za-z0-9._:|/-]{1,160}$/;
export const PROFILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const HUB_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const INSTANCE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export const voidSchema = z.void();
export const booleanSchema = z.boolean();
export const integerSchema = z.number().check(z.refine(Number.isInteger));
export const intRangeSchema = (min: number, max: number) => integerSchema.check(z.gte(min), z.lte(max));
export const text = (max: number, min = 0) => z.string().check(z.minLength(min), z.maxLength(max));
export const plainText = (max: number, min = 1) => text(max, min).check(z.refine((s) => !CONTROL_CHARS.test(s)));
export const webUrlSchema = text(CONTRACT_LIMITS.maxWebUrlLen, 1).check(
  z.refine((raw) => {
    try {
      const protocol = new URL(raw).protocol;
      return protocol === 'http:' || protocol === 'https:';
    } catch {
      return false;
    }
  }),
);

// Keep omitted fields absent on the wire, including normalized empty strings.
export function omitUndefined<T extends object>(value: T) {
  for (const key in value) if (value[key] === undefined) delete value[key];
  return value;
}
export function emptyAsAbsent(schema: z.ZodMiniType<string>) {
  return z.optional(
    z.pipe(
      z.union([z.literal(''), schema]),
      z.transform((s) => s || undefined),
    ),
  );
}

export const viewIdSchema = z.string().check(z.regex(VIEW_ID_RE));
export const profileIdSchema = z.string().check(z.regex(PROFILE_ID_RE));
export const tabIdSchema = z.string().check(z.regex(SAFE_TAB_ID_RE));
export const shortcutSchema = z.string().check(z.regex(/^[a-z0-9+]{1,64}$/));
export const profileRemovalSchema = z.strictObject({ profileId: profileIdSchema, removalId: z.string().check(z.regex(HEX64_RE)) });
export const coordinate = z.number().check(z.gte(-CONTRACT_LIMITS.maxScreenCoord), z.lte(CONTRACT_LIMITS.maxScreenCoord));
const dimension = z.number().check(z.gte(0), z.lte(CONTRACT_LIMITS.maxViewDim));
const rect = z.strictObject({ x: coordinate, y: coordinate, width: dimension, height: dimension });
export const viewPlaceSchema = z.strictObject({ viewId: viewIdSchema, rect: z.nullable(rect) });
export type ViewRect = z.output<typeof rect>;
export type ViewPlaceArgs = z.output<typeof viewPlaceSchema>;

function checkFiniteRange(v: unknown, min: number, max: number): string | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 'invalid_type';
  if (v < min) return 'too_small';
  if (v > max) return 'too_big';
  return undefined;
}

/** Fast-path decoder equivalent to `viewPlaceSchema.safeParse` for high-frequency `*.place` IPC. */
export function decodeViewPlace(raw: unknown): DecodeResult<ViewPlaceArgs> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: 'invalid_type' };
  }
  const obj = raw as Record<string, unknown>;
  const viewId = obj.viewId;
  if (typeof viewId !== 'string') return { ok: false, reason: 'invalid_type' };
  if (!VIEW_ID_RE.test(viewId)) return { ok: false, reason: 'invalid_format' };

  const rawRect = obj.rect;
  let parsedRect: ViewRect | null;
  if (rawRect === null) {
    parsedRect = null;
  } else {
    if (typeof rawRect !== 'object' || Array.isArray(rawRect)) {
      return { ok: false, reason: 'invalid_type' };
    }
    const r = rawRect as Record<string, unknown>;
    const x = r.x;
    const xErr = checkFiniteRange(x, -CONTRACT_LIMITS.maxScreenCoord, CONTRACT_LIMITS.maxScreenCoord);
    if (xErr) return { ok: false, reason: xErr };
    const y = r.y;
    const yErr = checkFiniteRange(y, -CONTRACT_LIMITS.maxScreenCoord, CONTRACT_LIMITS.maxScreenCoord);
    if (yErr) return { ok: false, reason: yErr };
    const width = r.width;
    const wErr = checkFiniteRange(width, 0, CONTRACT_LIMITS.maxViewDim);
    if (wErr) return { ok: false, reason: wErr };
    const height = r.height;
    const hErr = checkFiniteRange(height, 0, CONTRACT_LIMITS.maxViewDim);
    if (hErr) return { ok: false, reason: hErr };
    for (const k in r) {
      if (k !== 'x' && k !== 'y' && k !== 'width' && k !== 'height') {
        return { ok: false, reason: 'unrecognized_keys' };
      }
    }
    parsedRect = { x: x as number, y: y as number, width: width as number, height: height as number };
  }

  for (const k in obj) {
    if (k !== 'viewId' && k !== 'rect') {
      return { ok: false, reason: 'unrecognized_keys' };
    }
  }
  return { ok: true, value: { viewId, rect: parsedRect } };
}

// Shell snapshots can contain optional fields from another version.
export const clippedText = (max: number) =>
  z.catch(
    z.optional(
      z.pipe(
        z.string(),
        z.transform((s) => s.slice(0, max)),
      ),
    ),
    undefined,
  );
export const hubIdSchema = z.string().check(z.regex(HUB_ID_RE));

import * as z from 'zod/mini';
import {
  type EndpointSpec,
  ALL_MODES,
  ALL_WINDOWS,
  MAIN_ONLY,
  LOCAL_ONLY,
  DETACHED_ONLY,
  MAC_ONLY,
  booleanSchema,
  voidSchema,
  intRangeSchema,
  CONTRACT_LIMITS as limits,
  coordinate,
  tabIdSchema,
  plainText,
  text,
  boundedList,
  omitUndefined,
} from './schema';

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

const commandSchema = plainText(limits.maxCommandLen);
const disabledCommandsSchema = boundedList(
  text(limits.maxCommandLen).check(z.regex(/^[a-z]+(?:\.[A-Za-z0-9]+)+$/)),
  limits.maxDisabledCommands,
);
const openedFoldersSchema = z.strictObject({
  folders: boundedList(text(limits.maxFolderPathLen, 1), limits.maxOpenFolders),
  skipped: intRangeSchema(0, limits.maxSkippedFolders),
});
const closeAnswerSchema = z.enum(['asking', 'close', 'stay']);
const reason = z.enum(['close', 'quit', 'switch']);
const closeReasonSchema = z.optional(reason);
const screenPointSchema = z.strictObject({ x: coordinate, y: coordinate });
const desktopPresenceStateSchema = z.strictObject({
  idleMs: z.number().check(z.gte(0), z.lte(30 * 24 * 3600_000), z.overwrite(Math.trunc)),
  focused: z.boolean(),
  screenLocked: z.boolean(),
});

// A metrics response is best-effort. Truncate before inspecting any rows.
const metricText = z.string().check(z.overwrite((s) => s.slice(0, limits.maxMetricsTextLen)));
const amount = z.catch(z.number().check(z.gte(0)), 0);
const metric = z.object({ type: metricText.check(z.minLength(1)), name: z.catch(metricText, ''), cpu: amount, memory: amount });
const metricsListSchema = z.pipe(
  z.custom<unknown[]>(Array.isArray),
  z.transform((rows) =>
    rows.slice(0, limits.maxMetricsEntries).flatMap((item) => {
      const result = metric.safeParse(item);
      return result.success ? [result.data] : [];
    }),
  ),
);

const position = coordinate.check(z.overwrite(Math.round));
const dimension = (min: number, max: number) => z.number().check(z.gte(min), z.lte(max), z.overwrite(Math.round));
const tab = { m: tabIdSchema, pane: tabIdSchema };
const openTabOptionsSchema = z
  .strictObject({
    ...tab,
    x: z.optional(position),
    y: z.optional(position),
    width: z.optional(dimension(limits.minTabWidth, limits.maxTabWidth)),
    height: z.optional(dimension(limits.minTabHeight, limits.maxTabHeight)),
    title: z.optional(
      z.pipe(
        plainText(limits.maxTabTitleLen, 0),
        z.transform((s) => s.trim() || undefined),
      ),
    ),
  })
  .check(z.overwrite(omitUndefined));
// The preload accepts drag measurements and clips the title before IPC.
// The main process only accepts values within the declared limits.
const dragPosition = z.catch(z.optional(z.number().check(z.overwrite(Math.round))), undefined);
const clamp = (min: number, max: number) =>
  z.catch(z.optional(z.number().check(z.overwrite((n) => Math.round(Math.min(max, Math.max(min, n)))))), undefined);
const dragOptions = z
  .object({
    ...tab,
    x: dragPosition,
    y: dragPosition,
    width: clamp(limits.minTabWidth, limits.maxTabWidth),
    height: clamp(limits.minTabHeight, limits.maxTabHeight),
    title: z.catch(
      z.optional(
        z.pipe(
          z.string(),
          z.transform((s) => s.trim().slice(0, limits.maxTabTitleLen) || undefined),
        ),
      ),
      undefined,
    ),
  })
  .check(z.overwrite(omitUndefined));
export function decodeOpenTabOptions(v: unknown, strictLimits = true) {
  return (strictLimits ? openTabOptionsSchema : dragOptions).safeParse(v).data;
}
export type OpenTabWindowOptions = z.output<typeof openTabOptionsSchema>;
export type OpenedFolders = z.output<typeof openedFoldersSchema>;
export type CloseAnswer = z.output<typeof closeAnswerSchema>;
export type CloseReason = z.output<typeof reason>;
export type ProcessUsage = z.output<typeof metric>;
export type ScreenPoint = z.output<typeof screenPointSchema>;
export type DesktopPresenceState = Readonly<z.output<typeof desktopPresenceStateSchema>>;

export const WINDOW_ENDPOINTS = {
  'extensions.processes': {
    name: 'extensions.processes',
    channel: 'desktop:extension-processes',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: voidSchema,
    result: z.nullable(
      z.strictObject({
        renderer: z.int().check(z.positive()),
        extensions: boundedList(
          z.strictObject({ id: text(64, 1), digest: z.optional(text(64, 64)), pid: z.int().check(z.positive()) }),
          512,
        ),
      }),
    ),
    fallback: null,
  },
  'extensions.open': {
    name: 'extensions.open',
    channel: 'desktop:extension-open',
    kind: 'send',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: z.strictObject({
      id: text(64, 1).check(z.regex(/^[a-z][a-z0-9]*$/)),
      ticket: text(32, 32).check(z.regex(/^[a-f0-9]{32}$/)),
      digest: z.optional(text(64, 64).check(z.regex(/^[a-f0-9]{64}$/))),
    }),
  },
  'extensions.port': {
    name: 'extensions.port',
    channel: 'desktop:extension-port',
    kind: 'event',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: text(32, 32).check(z.regex(/^[a-f0-9]{32}$/)),
  },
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
    windows: ALL_WINDOWS,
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
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: intRangeSchema(0, limits.maxUnsavedCount),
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
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: openTabOptionsSchema,
    result: text(64),
    fallback: '',
  },
  'windows.dock': {
    name: 'windows.dock',
    channel: 'desktop:window-dock',
    kind: 'call',
    windows: DETACHED_ONLY,
    modes: ALL_MODES,
    params: voidSchema,
    result: booleanSchema,
    fallback: false,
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
  'windows.ready': {
    name: 'windows.ready',
    channel: 'desktop:window-ready',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: voidSchema,
  },

  // Desktop human presence (window focus, sub-view input, OS lock/idle)
  'presence.state': {
    name: 'presence.state',
    channel: 'desktop:presence-state',
    kind: 'event',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: desktopPresenceStateSchema,
  },
  'presence.query': {
    name: 'presence.query',
    channel: 'desktop:presence-query',
    kind: 'send',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: voidSchema,
  },
} as const satisfies Record<string, EndpointSpec<unknown, unknown>>;

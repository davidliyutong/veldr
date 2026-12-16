import * as z from 'zod/mini';
import { ALL_MODES, LOCAL_ONLY, MAIN_ONLY, booleanSchema, voidSchema, boundedList, intRangeSchema, type EndpointSpec } from './schema';

// A paired request has one budget for the initial hub check and another
// for the renderer reply and final hub check together.
export const inspectionPhaseMs = 3000;
export const captureLineLimit = 8 * 1024 * 1024;
const integer = z.int().check(z.gte(0));
const id = integer.check(z.gte(1));
const windowId = z.string().check(z.regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/));
const destination = { window: windowId, revision: id };
const target = z.strictObject(destination);
const request = z.union([
  z.strictObject({ op: z.literal('window.list') }),
  z.strictObject({
    op: z.enum([
      'window.capabilities',
      'layout.read',
      'panes.activity',
      'plugins.list',
      'plugins.apply',
      'performance.sample',
      'window.capture',
      'sidebar.show',
    ]),
    ...destination,
  }),
]);
export type InspectionRequest = z.output<typeof request>;
export function inspectionRequest(value: unknown): value is InspectionRequest {
  return request.safeParse(value).success;
}

const pluginId = z.string().check(z.regex(/^[a-z][a-z0-9]{0,127}$/));
const choice = z.union([
  z.strictObject({
    id: pluginId,
    enabled: z.boolean(),
    scope: z.exactOptional(z.never()),
  }),
  z.strictObject({
    id: pluginId,
    enabled: z.nullable(z.boolean()),
    scope: z.literal('machine'),
  }),
]);
export type PluginChoice = z.output<typeof choice>;
const approved = z.exactOptional(z.literal(true));
const approval = z.strictObject({
  layout: z.literal(true),
  timing: approved,
  capture: approved,
  sidebar: approved,
  plugins: approved,
  activity: approved,
  pluginSwitch: z.exactOptional(choice),
});
const grant = z.union([z.literal(false), approval]);
export type InspectionGrant = z.output<typeof grant>;

// Adding an operation requires an explicit consent decision in both processes.
type PayloadKey<T> = T extends { ok: true } ? Exclude<keyof T, 'ok' | 'target'> : never;
type LayoutPolicy = {
  output: PayloadKey<InspectionOutput>;
  permission: keyof z.output<typeof approval>;
  effect: 'read' | 'sample' | 'capture' | 'preference';
  executor: 'renderer' | 'shell';
  sensitive: readonly string[];
  sdk: string;
} & (
  | { localOnly: true; flag: '--layout-activity'; once: false }
  | { localOnly: false; flag: null | '--layout-plugins'; once: false }
  | { localOnly: false; flag: '--layout-capture'; once: true }
  | {
      localOnly: true;
      flag: '--layout-show-sidebar' | '--layout-plugin-switch';
      once: true;
    }
);
const sharedRead = {
  permission: 'layout',
  effect: 'read',
  executor: 'renderer',
  localOnly: false,
  flag: null,
  once: false,
} as const;
export const inspectionPolicy = {
  'window.list': {
    ...sharedRead,
    sdk: 'list',
    output: 'windows',
    sensitive: ['window binding', 'revision'],
  },
  'window.capabilities': {
    ...sharedRead,
    executor: 'shell',
    sdk: 'capabilities',
    output: 'capabilities',
    sensitive: ['active permissions'],
  },
  'layout.read': {
    ...sharedRead,
    sdk: 'read',
    output: 'layout',
    sensitive: [
      'workspace and tab indices',
      'pane geometry',
      'keyboard focus',
      'plugin and view identifiers',
      'panel and command identifiers',
      'sidebar visibility',
    ],
  },
  'panes.activity': {
    ...sharedRead,
    permission: 'activity',
    localOnly: true,
    flag: '--layout-activity',
    sdk: 'readPaneActivity',
    output: 'activity',
    sensitive: ['visible pane indices', 'terminal and agent activity', 'unsaved editor changes'],
  },
  'plugins.apply': {
    permission: 'pluginSwitch',
    effect: 'preference',
    executor: 'renderer',
    localOnly: true,
    once: true,
    flag: '--layout-plugin-switch',
    sdk: 'applyPluginSwitch',
    output: 'pluginSwitch',
    sensitive: ['approved plugin, scope and switch value'],
  },
  'plugins.list': {
    ...sharedRead,
    permission: 'plugins',
    flag: '--layout-plugins',
    sdk: 'listPlugins',
    output: 'plugins',
    sensitive: ['plugin identifiers and switch states'],
  },
  'performance.sample': {
    ...sharedRead,
    permission: 'timing',
    effect: 'sample',
    sdk: 'sample',
    output: 'timing',
    sensitive: ['frame timing'],
  },
  'window.capture': {
    permission: 'capture',
    effect: 'capture',
    executor: 'shell',
    localOnly: false,
    once: true,
    flag: '--layout-capture',
    sdk: 'capture',
    output: 'image',
    sensitive: ['visible window pixels'],
  },
  'sidebar.show': {
    permission: 'sidebar',
    effect: 'preference',
    executor: 'renderer',
    localOnly: true,
    once: true,
    flag: '--layout-show-sidebar',
    sdk: 'showSidebar',
    output: 'sidebar',
    sensitive: ['sidebar visibility'],
  },
} as const satisfies Record<InspectionRequest['op'], LayoutPolicy>;

export function inspectionEvents(op: InspectionRequest['op']) {
  return {
    success: op + '.ok',
    denied: op + '.denied',
    consumed: inspectionPolicy[op].once ? op + '.consumed' : null,
  };
}

export function inspectionAllowed(grant: InspectionGrant, op: InspectionRequest['op']): boolean {
  const permission = inspectionPolicy[op]?.permission;
  if (!grant || !permission || !Object.hasOwn(grant, permission) || !approval.safeParse(grant).success) return false;
  return permission === 'pluginSwitch' ? grant.pluginSwitch !== undefined : grant[permission] === true;
}

const symbol = z.string().check(z.regex(/^[a-zA-Z0-9_.-]{1,128}$/));
const dimension = intRangeSchema(1, 65535);
const coordinate = intRangeSchema(-65535, 65535);
const size = { width: dimension, height: dimension };
const rectangle = z.strictObject({ ...size, x: coordinate, y: coordinate });
const viewport = z.strictObject(size);
const rect = z.nullable(rectangle);
const mask = z.strictObject({ ...size, x: integer, y: integer });
const capturePlan = z
  .strictObject({ ...size, masks: boundedList(mask, 128) })
  .check(z.refine((p) => p.masks.every((r) => r.x + r.width <= p.width && r.y + r.height <= p.height)));
const timing = z
  .strictObject({
    intervals: z.literal(12),
    elapsedMs: intRangeSchema(0, 1500),
    longestMs: integer,
    over32Ms: intRangeSchema(0, 12),
  })
  .check(z.refine((t) => t.longestMs <= t.elapsedMs));
const capabilities = z.strictObject({
  'layout.read': z.literal(true),
  'performance.sample': z.boolean(),
  'window.capture': z.boolean(),
  'sidebar.show': z.exactOptional(z.boolean()),
  'panes.activity': z.exactOptional(z.boolean()),
  'plugins.list': z.exactOptional(z.boolean()),
  'plugins.apply': z.exactOptional(z.boolean()),
});
const index = intRangeSchema(0, 127);
const activityRow = z.discriminatedUnion('kind', [
  z.strictObject({ index, kind: z.literal('terminal'), status: z.enum(['live', 'exited']) }),
  z.strictObject({ index, kind: z.literal('editor'), dirty: z.boolean() }),
  z.strictObject({ index, kind: z.literal('agent'), status: z.enum(['working', 'waiting', 'idle']) }),
]);
const activity = boundedList(activityRow, 128).check(z.refine((rows) => new Set(rows.map((r) => r.index)).size === rows.length));
export type InspectionActivity = z.output<typeof activityRow>;
const plugin = z
  .strictObject({
    id: pluginId,
    enabled: z.boolean(),
    suspended: z.boolean(),
    switchable: z.boolean(),
    override: z.exactOptional(z.nullable(z.boolean())),
    inherited: z.exactOptional(z.boolean()),
  })
  .check(
    z.refine((p) =>
      p.override === undefined
        ? p.inherited === undefined
        : p.switchable && p.inherited !== undefined && p.enabled === (p.override ?? p.inherited),
    ),
  );
const plugins = boundedList(plugin, 128).check(z.refine((list) => new Set(list.map((p) => p.id)).size === list.length));

// Strict nested records prevent unintentional forwarding of DOM or editor data.
const focus = z.nullable(z.union([z.strictObject({ pane: integer }), z.strictObject({ panel: symbol })]));
const view = z
  .strictObject({
    plugin: symbol,
    kind: symbol,
    panel: z.exactOptional(symbol),
  })
  .check(z.refine((v) => (v.kind === 'panel') === (v.panel !== undefined)));
const pane = z.strictObject({
  rect,
  index: integer,
  focused: z.boolean(),
  role: z.enum(['terminal', 'code', 'plugin', 'preview']),
  view: z.exactOptional(view),
});
const panel = z.strictObject({
  id: symbol,
  command: z.nullable(symbol),
  selected: z.nullable(z.enum(['right', 'bottom'])),
  rect: z.exactOptional(rect),
});
const layout = z
  .strictObject({
    workspace: integer,
    tab: z.nullable(integer),
    version: integer,
    viewport,
    keyboardFocus: z.exactOptional(focus),
    sidebarOpen: z.exactOptional(z.boolean()),
    panes: boundedList(pane, 128),
    panels: boundedList(panel, 128),
  })
  .check(
    z.refine(({ panes, panels, keyboardFocus, sidebarOpen }) => {
      // Older readers reported selection without bounds or keyboard focus.
      if (sidebarOpen !== undefined && keyboardFocus === undefined) return false;
      const ids = new Set<string>();
      const positions = new Set<string>();
      for (const row of panels) {
        if (ids.has(row.id)) return false;
        ids.add(row.id);
        if (row.selected === null) {
          if (row.rect) return false;
          continue;
        }
        if (positions.has(row.selected)) return false;
        positions.add(row.selected);
      }
      if (!panes.every((p, i) => p.index === i && (!p.view || (p.role === 'plugin' && p.rect && (!p.view.panel || ids.has(p.view.panel))))))
        return false;
      if (!keyboardFocus) return true;
      if ('pane' in keyboardFocus) return !!panes[keyboardFocus.pane]?.rect;
      return panels.some((p) => p.id === keyboardFocus.panel && p.selected && p.rect);
    }),
  );
const failure = z.enum(['unavailable', 'forbidden', 'invalid_request', 'stale_target', 'expired']);
const success = { ok: z.literal(true), target };
const response = z.union([
  z.strictObject({ ok: z.literal(false), error: failure }),
  z.strictObject({
    ok: z.literal(true),
    windows: boundedList(target, 1).check(z.refine((rows) => rows.length === 1)),
  }),
  z.strictObject({ ...success, capabilities }),
  z.strictObject({ ...success, pluginSwitch: choice }),
  z.strictObject({ ...success, activity }),
  z.strictObject({ ...success, plugins }),
  z.strictObject({
    ...success,
    sidebar: z.strictObject({ open: z.literal(true), changed: z.boolean() }),
  }),
  z.strictObject({ ...success, capturePlan }),
  z.strictObject({ ...success, timing }),
  z.strictObject({ ...success, layout }),
]);
export type InspectionSize = z.output<typeof viewport>;
export type InspectionFocus = z.output<typeof focus>;
export type InspectionView = z.output<typeof view>;
export type InspectionRect = z.output<typeof rectangle>;
export type InspectionPlugin = z.output<typeof plugin>;
export type CapturePlan = z.output<typeof capturePlan>;
export type FrameTiming = z.output<typeof timing>;
export type InspectionCapabilities = z.output<typeof capabilities>;
export type InspectionFailure = z.output<typeof failure>;
export type InspectionResult = z.output<typeof response>;

function validResult(v: unknown): v is InspectionResult {
  return response.safeParse(v).success;
}
export function inspectionResponse(request: InspectionRequest, result: unknown): result is InspectionResult {
  if (!validResult(result)) return false;
  if (!result.ok) return true;
  if (request.op === 'window.list') return 'windows' in result;
  if (!('target' in result) || result.target.window !== request.window || result.target.revision !== request.revision) return false;
  // Only the shell turns a masking plan into an image.
  const field = request.op === 'window.capture' ? 'capturePlan' : inspectionPolicy[request.op].output;
  return Object.hasOwn(result, field);
}

// Only the desktop process can produce image bytes. The renderer can
// supply bounded masking coordinates but never an image for the pipe.

const image = z.strictObject({
  ...success,
  image: z.strictObject({
    mimeType: z.literal('image/png'),
    data: z
      .string()
      .check(z.refine((data) => data.length < captureLineLimit && data.startsWith('iVBORw0KGgo') && /^[a-zA-Z0-9+/]+={0,2}$/.test(data))),
  }),
});
export type CaptureOutput = z.output<typeof image>;
export type InspectionOutput = Exclude<InspectionResult, { capturePlan: CapturePlan }> | CaptureOutput;
export function inspectionOutput(request: InspectionRequest, result: unknown): result is InspectionOutput {
  if (request.op !== 'window.capture') return inspectionResponse(request, result);
  if (inspectionResponse(request, result)) return !result.ok;
  const parsed = image.safeParse(result);
  return parsed.success && parsed.data.target.window === request.window && parsed.data.target.revision === request.revision;
}

// Correlation is private to the launch pipes. Renderer jobs have an
// independent sequence because capture requires two observations.
export const inspectionPipeRequest = z.strictObject({ id, request });
const job = z.nullable(inspectionPipeRequest);
const reply = z.nullable(z.strictObject({ id, result: response }));
const scope = z.strictObject({
  machine: symbol,
  workspace: symbol,
});
export type InspectionJob = NonNullable<z.output<typeof job>>;
export type InspectionReply = NonNullable<z.output<typeof reply>>;
export type LayoutScope = z.output<typeof scope>;
const mainWindow = { windows: MAIN_ONLY, modes: ALL_MODES };
export const INSPECTION_ENDPOINTS = {
  'inspection.allow': {
    ...mainWindow,
    name: 'inspection.allow',
    channel: 'desktop:inspection-allow',
    kind: 'call',
    params: scope,
    result: grant,
    fallback: false,
  },
  'inspection.offer': {
    ...mainWindow,
    name: 'inspection.offer',
    channel: 'desktop:inspection-offer',
    kind: 'call',
    params: voidSchema,
    result: booleanSchema,
    fallback: false,
  },
  'inspection.next': {
    ...mainWindow,
    name: 'inspection.next',
    channel: 'desktop:inspection-next',
    kind: 'call',
    params: reply,
    result: job,
    fallback: null,
  },
  'inspection.claimAction': {
    ...mainWindow,
    modes: LOCAL_ONLY,
    name: 'inspection.claimAction',
    channel: 'desktop:inspection-claim-action',
    kind: 'call',
    params: id,
    result: booleanSchema,
    fallback: false,
  },
  'inspection.stop': {
    ...mainWindow,
    name: 'inspection.stop',
    channel: 'desktop:inspection-stop',
    kind: 'send',
    params: voidSchema,
  },
} as const satisfies Record<string, EndpointSpec<unknown, unknown>>;

const pipeReply = z.strictObject({ id, result: z.unknown() });
export function inspectionPipeOutput(
  serial: number,
  op: InspectionRequest,
  value: unknown,
): value is { id: number; result: InspectionOutput } {
  const parsed = pipeReply.safeParse(value);
  return parsed.success && parsed.data.id === serial && inspectionOutput(op, parsed.data.result);
}

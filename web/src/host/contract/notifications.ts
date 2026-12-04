// Native desktop notifications and badge IPC contract definitions.

import {
  ALL_MODES,
  booleanSchema,
  CONTRACT_LIMITS,
  CONTROL_CHARS,
  fail,
  intRangeSchema,
  isPlainObject,
  MAIN_ONLY,
  ok,
  voidSchema,
  type EndpointSpec,
  type Schema,
} from './schema';

/** Where a notification click routes focus when activated. */
export type NotificationTarget =
  | { kind: 'pane'; machine: string; pane: string }
  | { kind: 'chat'; machine: string; chat: string; agent?: string }
  | { kind: 'panel'; panel: string };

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

const NOTIFY_OPTION_KEYS: ReadonlySet<string> = new Set(['title', 'body', 'tag', 'silent', 'urgency', 'target']);
const NOTIFY_URGENCIES: ReadonlySet<string> = new Set(['normal', 'critical', 'low']);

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

export const NOTIFICATION_ENDPOINTS = {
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
} as const satisfies Record<string, EndpointSpec<unknown, unknown>>;

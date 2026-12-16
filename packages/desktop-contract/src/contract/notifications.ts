import * as z from 'zod/mini';
import {
  type EndpointSpec,
  ALL_MODES,
  booleanSchema,
  CONTRACT_LIMITS as limits,
  intRangeSchema,
  MAIN_ONLY,
  voidSchema,
  plainText,
  text,
  omitUndefined,
} from './schema';

function line(max: number, strict = true) {
  return z
    .pipe(
      strict ? text(max) : z.string(),
      z.transform((s) =>
        s
          .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
          .trim()
          .slice(0, max),
      ),
    )
    .check(z.refine(Boolean));
}
const machine = plainText(limits.maxNotifyId);
const notificationTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('pane'), machine, pane: machine }),
  z.strictObject({ kind: z.literal('panel'), panel: plainText(limits.maxNotifyAgent) }),
  z
    .strictObject({ kind: z.literal('chat'), machine, chat: machine, agent: z.optional(line(limits.maxNotifyAgent)) })
    .check(z.overwrite(omitUndefined)),
]);
const notifyTagSchema = plainText(limits.maxNotifyTag);
function options(strict: boolean) {
  const body = z.pipe(
    strict ? text(limits.maxNotifyBody) : z.string(),
    z.transform(
      (s) =>
        s
          .replace(/\r\n?/g, '\n')
          .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '')
          .trim()
          .slice(0, limits.maxNotifyBody) || undefined,
    ),
  );
  return z
    .strictObject({
      title: line(limits.maxNotifyTitle, strict),
      body: z.optional(body),
      tag: z.optional(notifyTagSchema),
      silent: z.optional(z.boolean()),
      urgency: z.optional(z.enum(['normal', 'critical', 'low'])),
      target: z.optional(notificationTargetSchema),
    })
    .check(z.overwrite(omitUndefined));
}
const notificationOptionsSchema = options(true);
const preloadOptions = options(false);
export type NotificationTarget = z.output<typeof notificationTargetSchema>;
export type DesktopNotificationOptions = z.output<typeof notificationOptionsSchema>;
export function decodeNotificationTarget(v: unknown) {
  return notificationTargetSchema.safeParse(v).data;
}
export function decodeNotificationOptions(v: unknown, strictLimits = true) {
  return (strictLimits ? notificationOptionsSchema : preloadOptions).safeParse(v).data;
}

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
    params: intRangeSchema(0, limits.maxBadgeCount),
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

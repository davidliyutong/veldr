// Authoritative desktop shell IPC endpoint table and runtime decoders
// composed from the domain contract modules.

import { AUTH_ENDPOINTS } from './auth';
import { BROWSER_CORE_ENDPOINTS } from './browser';
import { BROWSER_EVENT_ENDPOINTS } from './browserEvents';
import { DIAGNOSTIC_ENDPOINTS } from './diagnostics';
import { DOWNLOAD_ENDPOINTS } from './downloads';
import { FORWARD_ENDPOINTS } from './forwards';
import { HUB_PAIR_ENDPOINTS } from './hubPairing';
import { HUB_CORE_ENDPOINTS } from './hubs';
import { INSPECTION_ENDPOINTS } from './inspection';
import { NOTIFICATION_ENDPOINTS } from './notifications';
import type * as z from 'zod/mini';
import type { EndpointSpec, HostMode, HostPlatform, HostWindow } from './schema';
import { VSCODE_ENDPOINTS } from './vscode';
import { WINDOW_ENDPOINTS } from './window';

/** Authoritative IPC endpoint table for window.desktopShell. Both the preload's
 * window.desktopShell types and the main process's IPC validator/decoders are
 * derived from this table. */
export const HOST_ENDPOINTS = {
  ...WINDOW_ENDPOINTS,
  ...NOTIFICATION_ENDPOINTS,
  ...AUTH_ENDPOINTS,
  ...BROWSER_CORE_ENDPOINTS,
  ...BROWSER_EVENT_ENDPOINTS,
  ...VSCODE_ENDPOINTS,
  ...HUB_CORE_ENDPOINTS,
  ...HUB_PAIR_ENDPOINTS,
  ...FORWARD_ENDPOINTS,
  ...DOWNLOAD_ENDPOINTS,
  ...DIAGNOSTIC_ENDPOINTS,
  ...INSPECTION_ENDPOINTS,
} as const satisfies Record<string, EndpointSpec<unknown, unknown>>;

export type EndpointTable = typeof HOST_ENDPOINTS;
export type EndpointName = keyof EndpointTable;
export type EndpointEntry<K extends EndpointName = EndpointName> = EndpointTable[K];
export type CallEndpointName = { [K in EndpointName]: EndpointTable[K]['kind'] extends 'call' ? K : never }[EndpointName];
export type SendEndpointName = { [K in EndpointName]: EndpointTable[K]['kind'] extends 'send' ? K : never }[EndpointName];
export type EventEndpointName = { [K in EndpointName]: EndpointTable[K]['kind'] extends 'event' ? K : never }[EndpointName];
export type InboundEndpointName = CallEndpointName | SendEndpointName;
export type EndpointChannel<K extends EndpointName = EndpointName> = EndpointTable[K]['channel'];
export type EndpointParams<K extends EndpointName> = z.output<EndpointTable[K]['params']>;
export type EndpointResult<K extends EndpointName> = EndpointTable[K] extends { readonly result: z.ZodMiniType<infer R> } ? R : void;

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

// Do not send Zod errors (which can include untrusted input) across IPC.
function decode<T>(schema: z.ZodMiniType, raw: unknown) {
  const result = schema.safeParse(raw);
  return result.success
    ? ({ ok: true, value: result.data as T } as const)
    : ({ ok: false, reason: result.error.issues[0]?.code ?? 'invalid' } as const);
}

export function decodeEndpointParams<K extends EndpointName>(name: K, raw: unknown) {
  return decode<EndpointParams<K>>(HOST_ENDPOINTS[name].params, raw);
}

export function decodeEndpointResult<K extends CallEndpointName>(name: K, raw: unknown) {
  return decode<EndpointResult<K>>(HOST_ENDPOINTS[name].result, raw);
}

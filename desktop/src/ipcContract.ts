// Main-process IPC contract enforcement derived from packages/desktop-contract/src/contract.ts.
// Every inbound desktopShell IPC message (`call` via ipcMain.handle, `send` via
// ipcMain.on) is validated in strict order before reaching any handler:
//   1. A registered top frame at the expected origin may address a live
//      child. Check the endpoint's windows, hub mode and OS for that target.
//   2. Parameter decoding & limits: at most one payload argument, decoded
//      strictly through the endpoint's schema and caps.
//   3. Allowlist enforcement: any channel not listed in HOST_ENDPOINTS or the
//      generated desktop plugin endpoint registry (or invoked with the wrong
//      kind, including main->renderer `event` channels) is denied; unlisted
//      channels cannot be registered on the router.
import {
  decodeSpecParams,
  endpointPermits,
  HOST_ENDPOINT_LIST,
  HOST_ENDPOINTS,
  HOST_ENDPOINTS_BY_CHANNEL,
  type CallEndpointName,
  type CallSpecKey,
  type EndpointParams,
  type EndpointResult,
  type EndpointSpec,
  type EndpointSpecTable,
  type HostMode,
  type HostPlatform,
  type HostWindow,
  type PluginEndpointRegistry,
  type SendEndpointName,
  type SendSpecKey,
  type SpecParams,
  type SpecResult,
} from '@workspace/desktop-contract';
import { isTrustedTopFrame, type FrameOriginLike } from './policy';

export interface IpcWebContentsLike {
  readonly mainFrame?: FrameOriginLike | null;
}

export interface IpcEventLike {
  readonly sender: IpcWebContentsLike;
  readonly senderFrame?: FrameOriginLike | null;
}

export interface IpcMainLike {
  handle(channel: string, listener: (event: IpcEventLike, ...args: unknown[]) => unknown): void;
  on(channel: string, listener: (event: IpcEventLike, ...args: unknown[]) => void): void;
}

export interface ResolvedIpcSender<TDetached = unknown> {
  readonly window: HostWindow;
  readonly mode: HostMode;
  /** The sender's WebContents (for replies or window lookup). */
  readonly sender: IpcWebContentsLike;
  /** Present when `window === 'detached'`. */
  readonly detached?: TDetached;
}

export interface IpcSenderPolicy<TDetached = unknown> {
  resolveTarget?(id: string, request: unknown, channel: string): TDetached | undefined;
  /** Expected origin for app windows (e.g. APP_ORIGIN). */
  readonly origin: string;
  /** Current OS platform (`process.platform`). */
  readonly platform: HostPlatform;
  /** Maps a WebContents to a trusted sender and its mode, or
   * undefined for untracked windows (VS Code, GUI windows, webview guests). */
  resolveWindow(sender: IpcWebContentsLike): Omit<ResolvedIpcSender<TDetached>, 'sender'> | undefined;
  /** Optional custom origin predicate per resolved window (used in remote mode
   * where each paired hub has its own origin). */
  allowOrigin?(frame: FrameOriginLike, mainFrame: FrameOriginLike, resolved: ResolvedIpcSender<TDetached>): boolean;
}

export type IpcDenyCode =
  'invalid_sender' | 'unlisted_channel' | 'window_not_allowed' | 'mode_not_allowed' | 'platform_not_allowed' | 'invalid_params';

export type IpcValidationResult<T = unknown, TDetached = unknown> =
  | {
      readonly ok: true;
      readonly endpoint: EndpointSpec<unknown, unknown>;
      readonly sender: ResolvedIpcSender<TDetached>;
      readonly value: T;
    }
  | {
      readonly ok: false;
      readonly code: IpcDenyCode;
      readonly reason?: string;
    };

/** Builds the unified channel -> EndpointSpec allowlist from core endpoints and
 * registered desktop plugin endpoint tables, enforcing plugin channel namespaces
 * and rejecting any duplicate channel. */
export function buildEndpointLookup(pluginEndpoints: PluginEndpointRegistry = {}): ReadonlyMap<string, EndpointSpec<unknown, unknown>> {
  const map = new Map<string, EndpointSpec<unknown, unknown>>(HOST_ENDPOINTS_BY_CHANNEL);
  for (const [pluginId, table] of Object.entries(pluginEndpoints)) {
    const prefix = `desktop:plugin:${pluginId}:`;
    for (const [key, ep] of Object.entries(table)) {
      if (!ep.channel.startsWith(prefix)) throw new Error(`plugin '${pluginId}' channel outside namespace: ${ep.channel}`);
      if (ep.name !== `${pluginId}.${key}`) throw new Error(`plugin '${pluginId}' endpoint name mismatch: ${ep.name}`);
      if (map.has(ep.channel)) throw new Error(`duplicate IPC channel: ${ep.channel}`);
      map.set(ep.channel, ep);
    }
  }
  return map;
}

/** Step 1a: verifies that `event` originates from the top-level frame of a
 * tracked app window on an allowed origin. A child is only a routing target. */
export function validateIpcSender<TDetached = unknown>(
  event: IpcEventLike,
  policy: IpcSenderPolicy<TDetached>,
): ResolvedIpcSender<TDetached> | undefined {
  const frame = event.senderFrame;
  const mainFrame = event.sender?.mainFrame;
  if (!frame || !mainFrame || frame !== mainFrame) return undefined;
  const tracked = policy.resolveWindow(event.sender);
  if (!tracked) return undefined;
  const resolved: ResolvedIpcSender<TDetached> = { ...tracked, sender: event.sender };
  const originOk = policy.allowOrigin ? policy.allowOrigin(frame, mainFrame, resolved) : isTrustedTopFrame(frame, mainFrame, policy.origin);
  return originOk ? resolved : undefined;
}

/** Validates an inbound renderer->main IPC call or send in strict order:
 *   1. Sender top-level app window + allowlisted channel + window/mode/platform
 *   2. Argument count & parameter schema / limits decoding
 *   3. Any unlisted channel or wrong IPC kind is denied. */
export function validateIpcCall<TDetached = unknown>(
  channel: string,
  kind: 'call' | 'send',
  event: IpcEventLike,
  rawArgs: readonly unknown[],
  policy: IpcSenderPolicy<TDetached>,
  endpointsByChannel: ReadonlyMap<string, EndpointSpec<unknown, unknown>> = HOST_ENDPOINTS_BY_CHANNEL,
): IpcValidationResult<unknown, TDetached> {
  // 1. Validate the opener before interpreting a target supplied by its bridge.
  let sender = validateIpcSender(event, policy);
  if (sender?.window === 'main' && rawArgs.length === 2 && policy.resolveTarget) {
    const target = rawArgs[1] as { id?: unknown; request?: unknown } | null;
    if (typeof target?.id !== 'string') return { ok: false, code: 'invalid_sender' };
    const detached = policy.resolveTarget(target.id, target.request, channel);
    if (!detached) return { ok: false, code: 'invalid_sender' };
    sender = { ...sender, window: 'detached', detached };
    rawArgs = rawArgs.slice(0, 1);
  }
  if (!sender) return { ok: false, code: 'invalid_sender' };

  // 3. Deny any unlisted channel or direction mismatch (including `event` channels).
  const endpoint = endpointsByChannel.get(channel);
  if (!endpoint || endpoint.kind !== kind) return { ok: false, code: 'unlisted_channel' };

  // 1b. Enforce endpoint window, mode, and OS platform permissions.
  if (!endpoint.windows.includes(sender.window)) return { ok: false, code: 'window_not_allowed' };
  if (!endpoint.modes.includes(sender.mode)) return { ok: false, code: 'mode_not_allowed' };
  if (!endpointPermits(endpoint, sender.window, sender.mode, policy.platform)) {
    return { ok: false, code: 'platform_not_allowed' };
  }

  // 2. Decode and enforce parameter schema & limits.
  if (rawArgs.length > 1) return { ok: false, code: 'invalid_params', reason: 'too_many_args' };
  const decoded = decodeSpecParams(endpoint, rawArgs[0]);
  if (!decoded.ok) return { ok: false, code: 'invalid_params', reason: decoded.reason };

  return { ok: true, endpoint, sender, value: decoded.value };
}

export type CallHandler<K extends CallEndpointName, TDetached> = (
  sender: ResolvedIpcSender<TDetached>,
  params: EndpointParams<K>,
) => EndpointResult<K> | Promise<EndpointResult<K>>;

export type SendHandler<K extends SendEndpointName, TDetached> = (sender: ResolvedIpcSender<TDetached>, params: EndpointParams<K>) => void;

export interface PluginIpcRegistrar<T extends EndpointSpecTable = EndpointSpecTable, TDetached = unknown> {
  handle<K extends CallSpecKey<T>>(
    name: K,
    handler: (sender: ResolvedIpcSender<TDetached>, params: SpecParams<T[K]>) => SpecResult<T[K]> | Promise<SpecResult<T[K]>>,
  ): void;
  on<K extends SendSpecKey<T>>(name: K, handler: (sender: ResolvedIpcSender<TDetached>, params: SpecParams<T[K]>) => void): void;
}

export interface IpcContractRouter<TDetached = unknown> {
  /** Registers a guarded `ipcMain.handle` listener for a core contract `call` endpoint. */
  handle<K extends CallEndpointName>(name: K, handler: CallHandler<K, TDetached>): void;
  /** Registers a guarded `ipcMain.on` listener for a core contract `send` endpoint. */
  on<K extends SendEndpointName>(name: K, handler: SendHandler<K, TDetached>): void;
  /** Returns a plugin-scoped registrar limited strictly to `pluginId`'s declared endpoints. */
  plugin<T extends EndpointSpecTable = EndpointSpecTable>(pluginId: string): PluginIpcRegistrar<T, TDetached>;
  /** Dispatches a call or send through the router's validation pipeline (used by tests). */
  dispatch(
    channel: string,
    kind: 'call' | 'send',
    event: IpcEventLike,
    ...args: unknown[]
  ): Promise<{ allowed: boolean; code?: IpcDenyCode; reason?: string; result?: unknown }>;
  /** Lists any inbound (`call` or `send`) core or installed-plugin endpoints not yet registered. */
  missingEndpoints(): string[];
}

/** Creates an allowlist-enforcing IPC router bound to `ipcMain`, `policy`, and
 * optional compiled-in desktop plugin endpoint tables. Attempting to register
 * an unlisted or duplicate endpoint throws immediately. */
export function createIpcRouter<TDetached = unknown>(
  ipcMain: IpcMainLike,
  policy: IpcSenderPolicy<TDetached>,
  pluginEndpoints: PluginEndpointRegistry = {},
): IpcContractRouter<TDetached> {
  const endpointsByChannel = buildEndpointLookup(pluginEndpoints);
  const allEndpoints: readonly EndpointSpec<unknown, unknown>[] = [
    ...HOST_ENDPOINT_LIST,
    ...Object.values(pluginEndpoints).flatMap((table) => Object.values(table)),
  ];
  const registeredCalls = new Map<string, (sender: ResolvedIpcSender<TDetached>, params: unknown) => unknown>();
  const registeredSends = new Map<string, (sender: ResolvedIpcSender<TDetached>, params: unknown) => void>();

  function requireEndpoint(ep: EndpointSpec<unknown, unknown> | undefined, label: string, kind: 'call' | 'send') {
    if (!ep || ep.kind !== kind) {
      throw new Error(`unlisted IPC ${kind} endpoint: ${label}`);
    }
    if (registeredCalls.has(ep.channel) || registeredSends.has(ep.channel)) {
      throw new Error(`duplicate IPC handler for channel: ${ep.channel}`);
    }
    return ep;
  }

  function bindCall(ep: EndpointSpec<unknown, unknown>, fn: (sender: ResolvedIpcSender<TDetached>, params: unknown) => unknown) {
    const fallback = 'fallback' in ep ? ep.fallback : undefined;
    registeredCalls.set(ep.channel, fn);
    ipcMain.handle(ep.channel, async (event, ...args) => {
      const check = validateIpcCall(ep.channel, 'call', event, args, policy, endpointsByChannel);
      if (!check.ok) return fallback;
      return await fn(check.sender, check.value);
    });
  }

  function bindSend(ep: EndpointSpec<unknown, unknown>, fn: (sender: ResolvedIpcSender<TDetached>, params: unknown) => void) {
    registeredSends.set(ep.channel, fn);
    ipcMain.on(ep.channel, (event, ...args) => {
      const check = validateIpcCall(ep.channel, 'send', event, args, policy, endpointsByChannel);
      if (!check.ok) return;
      fn(check.sender, check.value);
    });
  }

  return {
    handle<K extends CallEndpointName>(name: K, handler: CallHandler<K, TDetached>) {
      const ep = requireEndpoint(Object.hasOwn(HOST_ENDPOINTS, name) ? HOST_ENDPOINTS[name] : undefined, name, 'call');
      bindCall(ep, handler as (sender: ResolvedIpcSender<TDetached>, params: unknown) => unknown);
    },

    on<K extends SendEndpointName>(name: K, handler: SendHandler<K, TDetached>) {
      const ep = requireEndpoint(Object.hasOwn(HOST_ENDPOINTS, name) ? HOST_ENDPOINTS[name] : undefined, name, 'send');
      bindSend(ep, handler as (sender: ResolvedIpcSender<TDetached>, params: unknown) => void);
    },

    plugin<T extends EndpointSpecTable = EndpointSpecTable>(pluginId: string): PluginIpcRegistrar<T, TDetached> {
      const table = Object.hasOwn(pluginEndpoints, pluginId) ? pluginEndpoints[pluginId] : undefined;
      return {
        handle(name, handler) {
          const ep = requireEndpoint(table && Object.hasOwn(table, name) ? table[name] : undefined, `${pluginId}.${name}`, 'call');
          bindCall(ep, handler as (sender: ResolvedIpcSender<TDetached>, params: unknown) => unknown);
        },
        on(name, handler) {
          const ep = requireEndpoint(table && Object.hasOwn(table, name) ? table[name] : undefined, `${pluginId}.${name}`, 'send');
          bindSend(ep, handler as (sender: ResolvedIpcSender<TDetached>, params: unknown) => void);
        },
      };
    },

    async dispatch(channel, kind, event, ...args) {
      const check = validateIpcCall(channel, kind, event, args, policy, endpointsByChannel);
      if (!check.ok) return { allowed: false, code: check.code, ...(check.reason !== undefined ? { reason: check.reason } : {}) };
      if (kind === 'call') {
        const fn = registeredCalls.get(channel);
        if (!fn) return { allowed: false, code: 'unlisted_channel' };
        return { allowed: true, result: await fn(check.sender, check.value) };
      }
      const fn = registeredSends.get(channel);
      if (!fn) return { allowed: false, code: 'unlisted_channel' };
      fn(check.sender, check.value);
      return { allowed: true };
    },

    missingEndpoints() {
      const missing: string[] = [];
      for (const ep of allEndpoints) {
        if (ep.kind === 'call' && !registeredCalls.has(ep.channel)) missing.push(ep.name);
        if (ep.kind === 'send' && !registeredSends.has(ep.channel)) missing.push(ep.name);
      }
      return missing;
    },
  };
}

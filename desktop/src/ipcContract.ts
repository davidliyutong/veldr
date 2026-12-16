// Main-process IPC contract enforcement derived from packages/desktop-contract/src/contract.ts.
// Every inbound desktopShell IPC message (`call` via ipcMain.handle, `send` via
// ipcMain.on) is validated in strict order before reaching any handler:
//   1. Sender check: must be the top-level frame of a tracked app main or
//      detached window at the allowed origin, permitted by the endpoint's
//      allowed windows, mode (`local` vs `remote`), and OS platform.
//   2. Parameter decoding & limits: at most one payload argument, decoded
//      strictly through the endpoint's schema and caps.
//   3. Allowlist enforcement: any channel not listed in HOST_ENDPOINTS (or
//      invoked with the wrong kind, including main->renderer `event` channels)
//      is denied; unlisted channels cannot be registered on the router.
import {
  decodeEndpointParams,
  endpointPermits,
  HOST_ENDPOINT_LIST,
  HOST_ENDPOINTS,
  HOST_ENDPOINTS_BY_CHANNEL,
  type CallEndpointName,
  type EndpointEntry,
  type EndpointParams,
  type EndpointResult,
  type HostMode,
  type HostPlatform,
  type HostWindow,
  type InboundEndpointName,
  type SendEndpointName,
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
  /** Expected origin for app windows (e.g. APP_ORIGIN). */
  readonly origin: string;
  /** Current OS platform (`process.platform`). */
  readonly platform: HostPlatform;
  /** Maps a WebContents to a tracked main or detached window and its mode, or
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
      readonly endpoint: EndpointEntry;
      readonly sender: ResolvedIpcSender<TDetached>;
      readonly value: T;
    }
  | {
      readonly ok: false;
      readonly code: IpcDenyCode;
      readonly reason?: string;
    };

/** Step 1a: verifies that `event` originates from the top-level frame of a
 * tracked app main or detached window on an allowed origin. */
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
): IpcValidationResult<unknown, TDetached> {
  // 1. Validate sender is the top-level frame of a tracked main or detached app window.
  const sender = validateIpcSender(event, policy);
  if (!sender) return { ok: false, code: 'invalid_sender' };

  // 3. Deny any unlisted channel or direction mismatch (including `event` channels).
  const endpoint = HOST_ENDPOINTS_BY_CHANNEL.get(channel);
  if (!endpoint || endpoint.kind !== kind) return { ok: false, code: 'unlisted_channel' };

  // 1b. Enforce endpoint window, mode, and OS platform permissions.
  if (!endpoint.windows.includes(sender.window)) return { ok: false, code: 'window_not_allowed' };
  if (!endpoint.modes.includes(sender.mode)) return { ok: false, code: 'mode_not_allowed' };
  if (!endpointPermits(endpoint, sender.window, sender.mode, policy.platform)) {
    return { ok: false, code: 'platform_not_allowed' };
  }

  // 2. Decode and enforce parameter schema & limits.
  if (rawArgs.length > 1) return { ok: false, code: 'invalid_params', reason: 'too_many_args' };
  const decoded = decodeEndpointParams(endpoint.name, rawArgs[0]);
  if (!decoded.ok) return { ok: false, code: 'invalid_params', reason: decoded.reason };

  return { ok: true, endpoint, sender, value: decoded.value };
}

export type CallHandler<K extends CallEndpointName, TDetached> = (
  sender: ResolvedIpcSender<TDetached>,
  params: EndpointParams<K>,
) => EndpointResult<K> | Promise<EndpointResult<K>>;

export type SendHandler<K extends SendEndpointName, TDetached> = (sender: ResolvedIpcSender<TDetached>, params: EndpointParams<K>) => void;

export interface IpcContractRouter<TDetached = unknown> {
  /** Registers a guarded `ipcMain.handle` listener for a contract `call` endpoint. */
  handle<K extends CallEndpointName>(name: K, handler: CallHandler<K, TDetached>): void;
  /** Registers a guarded `ipcMain.on` listener for a contract `send` endpoint. */
  on<K extends SendEndpointName>(name: K, handler: SendHandler<K, TDetached>): void;
  /** Dispatches a call or send through the router's validation pipeline (used by tests). */
  dispatch(
    channel: string,
    kind: 'call' | 'send',
    event: IpcEventLike,
    ...args: unknown[]
  ): Promise<{ allowed: boolean; code?: IpcDenyCode; reason?: string; result?: unknown }>;
  /** Lists any inbound (`call` or `send`) contract endpoints not yet registered. */
  missingEndpoints(): InboundEndpointName[];
}

/** Creates an allowlist-enforcing IPC router bound to `ipcMain` and `policy`.
 * Attempting to register an unlisted or duplicate endpoint throws immediately. */
export function createIpcRouter<TDetached = unknown>(
  ipcMain: IpcMainLike,
  policy: IpcSenderPolicy<TDetached>,
): IpcContractRouter<TDetached> {
  const registeredCalls = new Map<string, (sender: ResolvedIpcSender<TDetached>, params: unknown) => unknown>();
  const registeredSends = new Map<string, (sender: ResolvedIpcSender<TDetached>, params: unknown) => void>();

  function requireEndpoint(name: string, kind: 'call' | 'send'): EndpointEntry {
    const ep = (HOST_ENDPOINTS as Record<string, EndpointEntry | undefined>)[name];
    if (!ep || ep.kind !== kind) {
      throw new Error(`unlisted IPC ${kind} endpoint: ${name}`);
    }
    if (registeredCalls.has(ep.channel) || registeredSends.has(ep.channel)) {
      throw new Error(`duplicate IPC handler for channel: ${ep.channel}`);
    }
    return ep;
  }

  return {
    handle<K extends CallEndpointName>(name: K, handler: CallHandler<K, TDetached>) {
      const ep = requireEndpoint(name, 'call');
      const fallback = 'fallback' in ep ? ep.fallback : undefined;
      const fn = handler as (sender: ResolvedIpcSender<TDetached>, params: unknown) => unknown;
      registeredCalls.set(ep.channel, fn);
      ipcMain.handle(ep.channel, async (event, ...args) => {
        const check = validateIpcCall(ep.channel, 'call', event, args, policy);
        if (!check.ok) return fallback;
        return await fn(check.sender, check.value);
      });
    },

    on<K extends SendEndpointName>(name: K, handler: SendHandler<K, TDetached>) {
      const ep = requireEndpoint(name, 'send');
      const fn = handler as (sender: ResolvedIpcSender<TDetached>, params: unknown) => void;
      registeredSends.set(ep.channel, fn);
      ipcMain.on(ep.channel, (event, ...args) => {
        const check = validateIpcCall(ep.channel, 'send', event, args, policy);
        if (!check.ok) return;
        fn(check.sender, check.value);
      });
    },

    async dispatch(channel, kind, event, ...args) {
      const check = validateIpcCall(channel, kind, event, args, policy);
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
      const missing: InboundEndpointName[] = [];
      for (const ep of HOST_ENDPOINT_LIST) {
        if (ep.kind === 'call' && !registeredCalls.has(ep.channel)) missing.push(ep.name as InboundEndpointName);
        if (ep.kind === 'send' && !registeredSends.has(ep.channel)) missing.push(ep.name as InboundEndpointName);
      }
      return missing;
    },
  };
}

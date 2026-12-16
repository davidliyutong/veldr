// The feature contract. A feature is everything one part of the product
// does on the hub's side: its routes, channels, background services,
// settings, the streams agents open towards the hub, what it keeps per
// machine. It is defined once (defineFeature) and set up by the kernel with
// a FeatureContext that holds what it may use, never the whole hub.
import type { Hono, MiddlewareHandler } from 'hono';
import type { Logger } from '#shared/lib/log.ts';
import type { Header } from '#shared/proto/agentproto/index.ts';
import type { Protocol } from '#shared/proto/protocol.ts';
import type { ForwardDialer } from './hublink/forward.ts';
import type { Operation } from './http/operations.ts';
import type { Switchable } from './config/toggles.ts';
import type { Audit } from './audit.ts';
import type { CallOptions } from './agent.ts';
import type { Module as SettingsModule, Settings } from './config/settings/index.ts';
import { routeMeta, type RouteMeta } from './http/app.ts';
import type { Env } from './http/env.ts';
import type { Machine } from './machines/machine.ts';
import type { Machines } from './machines/manager.ts';
import type { AgentStream } from './machines/transport/session.ts';
import type { Owner } from './ownership.ts';
import type { PresenceArbitrator } from './devices/presence.ts';
import type { Pages } from './pages.ts';
import type { ParamsOf, ResultOf } from '#shared/proto/protocol.ts';

export { routeMeta, type RouteMeta };
export { enableSetting } from './config/toggles.ts';

export interface FeatureWsEvent {
  readonly type: string;
  readonly direction: 'in' | 'out';
  readonly owner?: Owner;
}

export interface FeatureDef extends Switchable {
  /** Default owner for this feature's routes and /ws events (default: 'backend'). */
  owner?: Owner;
  /** Default backend operation category for this feature's routes and /ws plugin events. */
  operation?: Operation;
  /** Its settings and sections. */
  settings?: SettingsModule;
  /** The prefix of its audit events (the id by default). */
  audit?: string;
  /** Public /ws event tags handled or emitted by this feature (exported `as const` in protocol.ts). */
  wsEvents?: readonly FeatureWsEvent[];
  /** Public HTTP/protocol error codes emitted by this feature (exported `as const` in protocol.ts). */
  errorCodes?: readonly string[];
  /** The provider of the hublink forward stream, governed by this feature's switch. */
  dialForward?: ForwardDialer;
  setup(ctx: FeatureContext): void;
}

export const defineFeature = (d: FeatureDef): FeatureDef => d;

export interface ServiceOptions {
  /** When true, the kernel runs the service only while the feature is enabled:
   * it waits without starting when disabled at startup, aborts its child
   * AbortSignal and awaits clean shutdown when toggled off, and spawns it
   * again with a fresh AbortController when toggled back on. */
  whileEnabled?: boolean;
}

export interface FeatureContext {
  readonly id: string;
  readonly logger: Logger;
  readonly machines: Machines;
  readonly settings: Settings;
  readonly pages: Pages;
  readonly presence: PresenceArbitrator;
  readonly hubId?: string;
  readonly audit: Audit;

  /** The hub's current switch for this feature. */
  enabled(): boolean;

  /** Routes below /api/p/<id>. Every route of the feature answers 404
   * plugin_disabled while it is off. */
  readonly api: Hono<Env>;
  /** Routes below /api/m/:id/p/<id>; c.var.machine is the machine. */
  readonly machineApi: Hono<Env>;
  /** Routes below another prefix (VS Code's /m/:id/code); ":id" in it
   * resolves the machine. Optional `meta` sets defaults for routes under prefix. */
  route(prefix: string, meta?: RouteMeta): Hono<Env>;
  /** Attaches declarative route metadata in-place on an individual route
   * (`{ owner, kind, operation, subOp, ... }`). */
  meta(meta: RouteMeta): MiddlewareHandler<Env>;
  /** Resolves the machine of the path's :id (c.var.machine); fails
   * unknown (404). */
  readonly machine: MiddlewareHandler<Env>;
  /** Audits changes with the feature prefix, event and outcome. */
  mutating(event?: string): MiddlewareHandler<Env>;
  /** Drops what every feature keeps for a removed machine (onForget). */
  forget(machine: string): void;

  /** Sends a plugin event to connected pages. */
  broadcast(data: unknown, machine?: string): void;

  /** Calls an action of a protocol on a machine (kernel/agent.ts). */
  call<P extends Protocol, K extends keyof P['actions'] & string>(
    m: Machine,
    proto: P,
    action: K,
    params: ParamsOf<P['actions'][K]>,
    opts?: CallOptions,
  ): Promise<ResultOf<P['actions'][K]>>;

  /** Calls a streaming action: its result and the stream after the reply,
   * which the caller closes (kernel/agent.ts open). */
  open<P extends Protocol, K extends keyof P['actions'] & string>(
    m: Machine,
    proto: P,
    action: K,
    params: ParamsOf<P['actions'][K]>,
    opts?: CallOptions,
  ): Promise<{ result: ResultOf<P['actions'][K]>; conn: AgentStream }>;

  /** Serves the streams agents open towards the hub with op (after the
   * header); while the feature is off they fail with plugin_disabled. */
  agentStream(op: string, serve: (m: Machine, conn: AgentStream, h: Header) => void): void;

  /** Runs fn whenever the feature's enable setting transitions between enabled
   * and disabled (no-op for always-on features). Returns an unsubscribe
   * function; remaining listeners are cleaned up on hub shutdown. */
  onEnabledChange(fn: (enabled: boolean) => void): () => void;

  /** Runs fn while the hub runs. By default it runs whether the feature is on
   * or off (it checks enabled itself); with opts.whileEnabled, the kernel
   * runs fn only while the feature is enabled, aborting its signal and
   * awaiting clean shutdown on disable and respawning with a fresh signal on
   * re-enable. */
  service(name: string, fn: (signal: AbortSignal) => Promise<void>, opts?: ServiceOptions): void;

  /** Runs fn when the user removes a machine (whether the feature is on or
   * off), so that an id that comes back later inherits nothing. */
  onForget(fn: (machine: string) => void): void;
}

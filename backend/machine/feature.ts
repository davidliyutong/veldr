// A feature's machine side: the handlers of its protocol's actions
// (#shared/proto/protocol.ts), which the agent runs for the plugin op
// (dispatch.ts). A feature's machine.ts exports one, made with
// defineMachine: start(env) runs once per agent (a node's sessions share
// it) and returns the handlers, which keep what the feature shares between
// its requests (a limit on searches running at once, a capture that one
// hub started and another waits for).
import type { z } from 'zod';
import type { Reader } from '#shared/lib/streamio.ts';
import type { Logger } from '#shared/lib/log.ts';
import type { CoreKind, Header, NodeInfo, Reply } from '#shared/proto/agentproto/index.ts';
import type { Action, Protocol } from '#shared/proto/protocol.ts';
import type { MuxStream } from '#shared/proto/mux.ts';
import type { Conn } from './stream.ts';

/** One hub's session of the agent, as the machine sides of features see
 * it. */
export interface MachineSession {
  /** Numbers the agent's sessions in the order they came. */
  readonly id: number;
  /** Names the hub (its process), the same for its sessions after
   * reconnects; "" when unknown. */
  readonly client: string;
  readonly live: boolean;
  /** The session's pipes to the unix socket at path (op dial-unix): how
   * many are open, and when it last opened one (performance.now(); 0 for
   * never). */
  dialed(path: string): { open: number; last: number };
  /** Opens a stream towards the hub with header h and reads its reply
   * within timeoutMs; the stream and its reader after the reply. */
  ask(h: Header, timeoutMs: number, signal?: AbortSignal): Promise<{ conn: Conn; reply: Reply }>;
}

/** What the agent gives the machine sides of features. */
export interface MachineEnv {
  /** The instance (its data directory: ~/<brand.dataDir(instance)>). */
  readonly instance: string;
  /** The user's home directory. */
  readonly home: string;
  /** The instance's data directory, shared by the hosts that share the home. */
  readonly base: string;
  /** This host's own directory of the instance (hostdirs). */
  readonly host: string;
  /** This host's private run directory of the instance, 0700. */
  readonly run: string;
  /** Private per Hub, plugin and version for distributed machine code. */
  readonly cachePath?: string;
  readonly logger: Logger;
  /** p with "~" resolved and made absolute relative to the home directory;
   * throws Fail bad_params for an empty path. */
  expand(p: string): string;
  /** The environment of programs the agent starts (env.ts cleanEnv). */
  environ(): Record<string, string>;
  /** The instance's terminal core's socket. */
  readonly hcSocket: string;
  /** The kind of the terminal core that answers on hcSocket, null when
   * none does (core.ts). */
  coreKind(signal?: AbortSignal): Promise<CoreKind | null>;
  /** Starts a detached machine service with private stdio. */
  launchService(argv: string[], signal: AbortSignal): Promise<import('node:child_process').ChildProcess>;
  /** The agent's live sessions, oldest first. */
  sessions(): MachineSession[];
  /** Ends with the agent. */
  readonly signal: AbortSignal;
  /** Loads this plugin's SHA-256 verified native N-API addon for the current
   * machine platform (same loader for built-in and packaged plugins). */
  loadNativeAddon?<T = Record<string, unknown>>(): T;
}

/** What one action gets besides its params. */
export interface ActionContext extends Omit<MachineEnv, 'signal'> {
  readonly taskTrace?: string;
  /** Names the hub that asked (its process; "" when unknown): the hubs a
   * node serves share work that concerns the machine and tell each other
   * apart by it. */
  readonly client: string;
  /** The session of the hub that asked. */
  readonly session: MachineSession;
  /** Ends with the agent, with the session, and for an action that does not
   * stream when the hub closes the stream (it gave up on the action). */
  readonly signal: AbortSignal;
}

/** The stream of a streaming action, after its params. */
export interface ActionStream {
  readonly stream: MuxStream;
  /** What follows the header on the stream. */
  readonly reader: Reader;
  /** The reply line: ok, with the result when there is one. */
  reply(result?: unknown): Promise<void>;
}

type Params<A extends Action> = z.output<A['params']>;
type Result<A extends Action> = z.input<A['result']>;

/** A verified socket target for the native node. Only result goes to the caller. */
export interface ServiceGrant<T = unknown> {
  socket: string;
  pid: number;
  token: string;
  cacheable?: boolean;
  result: T;
}

/** A handler of one action: the result (what goes on the wire, as the
 * hub's schema reads it), or for a streaming action whatever it writes
 * after its reply. A Fail it throws is the refusal's code. */
export type Handler<A extends Action, C = ActionContext> = A extends { transfer: 'service' }
  ? (params: Params<A>, ctx: C) => Promise<ServiceGrant<Result<A>>>
  : A extends { stream: true }
    ? (params: Params<A>, ctx: C, s: ActionStream) => Promise<void>
    : (params: Params<A>, ctx: C) => Promise<Result<A>> | Result<A>;

export type Handlers<P extends Protocol, C = ActionContext> = { [K in keyof P['actions']]: Handler<P['actions'][K], C> };

/** An op of the agent protocol a feature serves besides its actions (the
 * agents feature's detect, which the hub opens as an op of its own): it
 * gets the stream after the header, writes the reply itself and returns
 * when it is done with the stream, which the agent then closes. */
export type OpHandler = (conn: Conn, h: Header, ctx: ActionContext) => Promise<void>;

/** What a feature's machine side runs for an agent. */
export interface Served<P extends Protocol = Protocol, C = ActionContext> {
  readonly actions: Handlers<P, C>;
  /** A resource that must outlive an individual operation prevents idle exit. */
  canSuspend?(): boolean | Promise<boolean>;
  /** Its ops, by name (agentproto's Op). */
  readonly ops?: Readonly<Record<string, OpHandler>>;
  /** Its own retention rules, run with the agent's housekeeping. */
  housekeep?(now: Date): void | Promise<void>;
  /** The files the programs it starts in sessions of their own write
   * their output to (appending), which the agent keeps within their bound
   * while they run (logbound.ts). */
  readonly logs?: readonly string[];
  /** Runs when the node gives way to the node next (a newer build took it
   * over): what the feature runs for the instance becomes that node's. */
  handOver?(next: NodeInfo): void;
  /** Runs when the agent ends, once its signal ended and its sessions'
   * requests were waited for: ends what the feature started and owns. */
  close?(): void | Promise<void>;
}

/** A standalone service can launch programs and see its own namespace.
 * It has no extension session, terminal core or shared plugin state. */
export type ServiceEnv = Pick<
  MachineEnv,
  'instance' | 'home' | 'host' | 'run' | 'base' | 'logger' | 'signal' | 'environ' | 'launchService' | 'loadNativeAddon'
> & { packageVersion?: string };

export interface ServiceSide<P extends Protocol = Protocol> {
  readonly protocol: P;
  start(env: ServiceEnv): Pick<Served<P, ServiceEnv>, 'actions' | 'housekeep' | 'canSuspend' | 'close'>;
}

export function defineService<P extends Protocol>(protocol: P, start: ServiceSide<P>['start']): ServiceSide<P> {
  return { protocol, start };
}

export interface MachineSide<P extends Protocol = Protocol> {
  readonly protocol: P;
  start(env: MachineEnv): Served<P>;
}

export function defineMachine<P extends Protocol>(protocol: P, start: (env: MachineEnv) => Served<P>): MachineSide<P> {
  return { protocol, start };
}

/** Only action handlers may be deferred. Background work and dedicated
 * protocol ops belong to startup contributions. Dispatch validates the action
 * and its parameters against the shared protocol before invoking a loader. */
export function onDemand<P extends Protocol>(protocol: P, load: () => Promise<MachineSide<P>>): MachineSide<P> {
  return defineMachine(protocol, (env) => {
    let active: Promise<Served<P>> | undefined;
    const activate = async () => {
      const side = await load();
      env.signal.throwIfAborted();
      if (side.protocol !== protocol) throw Error('machine protocol mismatch: ' + protocol.id);
      return side.start(env);
    };
    const actions = Object.fromEntries(
      Object.keys(protocol.actions).map((name) => [
        name,
        async (params: unknown, ctx: ActionContext, stream?: ActionStream) => {
          ctx.signal.throwIfAborted();
          const instance = await (active ??= activate());
          ctx.signal.throwIfAborted();
          const handler = instance.actions[name] as (params: unknown, ctx: ActionContext, stream?: ActionStream) => unknown;
          return handler(params, ctx, stream);
        },
      ]),
    ) as Handlers<P>;
    return {
      actions,
      async close() {
        await (await active)?.close?.();
      },
    };
  });
}

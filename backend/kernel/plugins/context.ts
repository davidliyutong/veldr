import type { Header } from '#shared/proto/agentproto/index.ts';
import type { Logger } from '#shared/lib/log.ts';
import { unknownMachine } from '../fail.ts';
import { call, open } from '../agent.ts';
import type { Audit } from '../audit.ts';
import type { Settings } from '../config/settings/index.ts';
import type { PresenceArbitrator } from '../devices/presence.ts';
import type { ForwardDialer } from '../hublink/forward.ts';
import type { Machine } from '../machines/machine.ts';
import type { Machines, MachinesListener } from '../machines/manager.ts';
import type { AgentStream } from '../machines/transport/session.ts';
import type { Activation } from './activation.ts';
import { ownStream } from './connections.ts';
import type { HostInputs, Kernel } from './host.ts';

export type AgentHandler = (machine: Machine, connection: AgentStream, header: Header) => void | Promise<void>;
export type PluginMachines = Pick<
  Machines,
  | 'get'
  | 'must'
  | 'list'
  | 'states'
  | 'write'
  | 'subscribe'
  | 'publishAgent'
  | 'add'
  | 'remove'
  | 'replaceTarget'
  | 'setEnabled'
  | 'setOrder'
  | 'setLabel'
> & {
  /** Capture before reading a request whose machine IDs are in its body. */
  captureWrites(): <T>(ids: readonly string[], task: () => Promise<T>) => Promise<T>;
  onForget(fn: NonNullable<MachinesListener['forget']>): void;
  login(handler: NonNullable<Machines['storedLogin']>): void;
};
export type PluginSettings = Pick<Settings, 'path' | 'get' | 'bool' | 'number' | 'string' | 'set' | 'reset' | 'moveMachine' | 'onChange'>;
export type PluginPresence = Pick<PresenceArbitrator, 'touchImplicitDesktopInput' | 'removeDesktopSession'>;

export interface Capabilities {
  readonly id: string;
  readonly hubId: string;
  readonly logger: Logger;
  readonly audit: Audit;
  readonly machines: PluginMachines;
  readonly settings: PluginSettings;
  readonly presence: PluginPresence;
  readonly host: HostInputs;
  readonly call: typeof call;
  /** A non-streaming write. Check cancellation at admission, then wait
   * for the node's reply even if the initiating request is withdrawn. */
  readonly commitCall: typeof call;
  readonly open: typeof open;
  agentStream(op: string, handler: AgentHandler): void;
  forward(dial: ForwardDialer): void;
}

/** Subscriptions made while preparing are attached only after commit.
 * Listeners created later (e.g. for a connected page) share the same
 * owner and are detached before a successor can receive events. */
export function stageCapabilities(kernel: Kernel, hubId: string, owner: Activation, check: () => void, report: (error: unknown) => void) {
  const { machines, settings, presence, host } = kernel;
  const id = owner.id.plugin;
  const listeners = new Set<() => void>();
  const staged = new Set<() => void>();
  const agents = new Map<string, AgentHandler>();
  let forward: ForwardDialer | undefined;
  const subscribe = (attach: () => () => void) => {
    let remove: (() => void) | undefined;
    const start = () => {
      remove = attach();
      listeners.add(off);
    };
    const off = () => {
      staged.delete(start);
      if (listeners.delete(off)) remove?.();
    };
    if (owner.active) start();
    else {
      check();
      staged.add(start);
    }
    return off;
  };
  const listener =
    <T>(notify?: (event: T) => void) =>
    (event: T) => {
      if (notify && owner.active) void owner.run(() => notify(event)).catch(report);
    };
  const mutable =
    <A extends unknown[], R>(invoke: (...args: A) => R) =>
    (...args: A) => {
      owner.assertActive();
      return invoke(...args);
    };
  // A host hook can fail independently. Never roll back a published
  // batch or leave the remaining listeners attached because one threw.
  const dispatch = (actions: Set<() => void>) => {
    for (const action of actions) {
      try {
        action();
      } catch (error) {
        report(error);
      }
    }
    actions.clear();
  };
  const capabilities: Capabilities = {
    id,
    hubId,
    logger: (message) => kernel.logger(id + ': ' + message),
    audit: {
      log: (...args) => {
        if (owner.reporting) kernel.audit.log(...args);
        else if (!owner.signal.aborted) owner.assertActive();
      },
    },
    host: {
      ...host,
      oneShot: host.oneShot && { scratchRoot: host.oneShot.scratchRoot, create: mutable(host.oneShot.create.bind(host.oneShot)) },
      desktopControl: host.desktopControl && {
        get connected() {
          return host.desktopControl!.connected;
        },
        transportKind: host.desktopControl.transportKind,
        sendRpc: mutable(host.desktopControl.sendRpc.bind(host.desktopControl)),
        onRpcResponse: (fn) => subscribe(() => host.desktopControl!.onRpcResponse(listener(fn))),
        onEvent: (fn) => subscribe(() => host.desktopControl!.onEvent(listener(fn))),
        onDisconnect: (fn) => subscribe(() => host.desktopControl!.onDisconnect(() => listener<void>(fn)(undefined))),
      },
      hubSSH: host.hubSSH && {
        knownHosts: host.hubSSH.knownHosts,
        ready: mutable(host.hubSSH.ready.bind(host.hubSSH)),
        args: mutable(host.hubSSH.args.bind(host.hubSSH)),
        spawnConfig: mutable(host.hubSSH.spawnConfig.bind(host.hubSSH)),
      },
      pty: host.pty && mutable(host.pty),
      payloads: host.payloads && {
        encoder: mutable(host.payloads.encoder.bind(host.payloads)),
        embeddedHC: mutable(host.payloads.embeddedHC.bind(host.payloads)),
        bridgeVSIX: mutable(host.payloads.bridgeVSIX.bind(host.payloads)),
      },
    },
    presence: {
      touchImplicitDesktopInput: mutable(presence.touchImplicitDesktopInput.bind(presence)),
      removeDesktopSession: (session) => {
        if (!owner.signal.aborted) owner.assertActive();
        presence.removeDesktopSession(session);
      },
    },
    settings: {
      path: settings.path,
      get: settings.get.bind(settings),
      string: settings.string.bind(settings),
      bool: settings.bool.bind(settings),
      number: settings.number.bind(settings),
      set: mutable(settings.set.bind(settings)),
      reset: mutable(settings.reset.bind(settings)),
      moveMachine: mutable(settings.moveMachine.bind(settings)),
      onChange: (fn) => subscribe(() => settings.onChange(listener(fn))),
    },
    machines: {
      // Machine handles can start work. Only immutable state snapshots
      // are available during preparation.
      get: mutable(machines.get.bind(machines)),
      must: mutable(machines.must.bind(machines)),
      list: mutable(machines.list.bind(machines)),
      states: machines.states.bind(machines),
      captureWrites: mutable(() => {
        const snapshot = new Map(machines.list().map((m) => [m.id, m]));
        return <T>(ids: readonly string[], task: () => Promise<T>) =>
          owner.run(() => {
            const targets = [...new Set(ids)].map((id) => {
              const machine = snapshot.get(id);
              if (!machine) throw unknownMachine();
              return machine;
            });
            const enter = (index: number): Promise<T> =>
              index === targets.length ? task() : machines.write(targets[index]!, () => enter(index + 1));
            return enter(0);
          });
      }),
      write: (m, task) => owner.run(() => machines.write(m, task)),
      publishAgent: mutable(machines.publishAgent.bind(machines)),
      add: (spec) => owner.run(() => machines.add(spec)),
      remove: (machine) => owner.run(() => machines.remove(machine)),
      replaceTarget: mutable(machines.replaceTarget.bind(machines)),
      setEnabled: mutable(machines.setEnabled.bind(machines)),
      setOrder: mutable(machines.setOrder.bind(machines)),
      setLabel: mutable(machines.setLabel.bind(machines)),
      onForget: (forget) => {
        check();
        subscribe(() => machines.subscribe({ forget: (key) => owner.run(() => forget(key)) }));
      },
      subscribe: ({ state, agent, restored, forget, forgotten }) =>
        subscribe(() =>
          machines.subscribe({
            state: listener(state),
            forgotten: listener(forgotten),
            agent: listener(agent),
            restored:
              restored &&
              (() => {
                if (owner.active) void owner.run(restored).catch(report);
              }),
            forget: forget && ((key) => owner.run(() => forget(key))),
          }),
        ),
      login: (handler) => {
        check();
        subscribe(() => {
          const login: typeof handler = (spec, signal) =>
            owner.run((stop) => {
              const machine = machines.get(spec.id);
              if (!machine || machine.target !== spec.target || signal.aborted) return false;
              return machines.write(machine, (retired) => handler(spec, AbortSignal.any([retired, signal, stop])));
            });
          machines.storedLogin = login;
          return () => {
            if (machines.storedLogin === login) machines.storedLogin = undefined;
          };
        });
      },
    },
    agentStream: (op, handler) => {
      check();
      if (agents.has(op)) throw Error('duplicate agent op: ' + op);
      agents.set(op, handler);
    },
    forward: (dial) => {
      check();
      if (forward) throw Error('duplicate forward');
      forward = dial;
    },
    commitCall: (m, proto, action, params, opts) =>
      owner.run(() =>
        machines.write(m, () => {
          opts?.signal?.throwIfAborted();
          return call(m, proto, action, params, { ...opts, signal: undefined });
        }),
      ),
    call: (m, proto, action, params, opts) =>
      owner.run((signal) =>
        call(m, proto, action, params, { ...opts, signal: opts?.signal ? AbortSignal.any([signal, opts.signal]) : signal }),
      ),
    open: (m, proto, action, params, opts) =>
      owner.run(async (signal) => {
        const result = await open(m, proto, action, params, {
          ...opts,
          signal: opts?.signal ? AbortSignal.any([signal, opts.signal]) : signal,
        });
        ownStream(owner, result.conn);
        return result;
      }),
  };
  return {
    capabilities,
    agents,
    get forward() {
      return forward;
    },
    attach() {
      dispatch(staged);
    },
    detach() {
      dispatch(listeners);
    },
  };
}

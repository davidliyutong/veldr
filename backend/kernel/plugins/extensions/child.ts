import type { WorkspaceContext } from '../../../../packages/services/src/plugin.ts';
import { z } from 'zod';
import { hubWorker } from '#shared/lib/hub-worker.ts';
import { dirname } from 'node:path';
import { openPluginStorage } from '#shared/plugins/storage.ts';
import { importModule } from '#shared/plugins/loader.ts';
import { createPluginNativeLoader, currentNativePlatform } from '#shared/plugins/native.ts';
import { packageMetadata } from '../packages/entry.ts';
import type { Protocol, ParamsOf, ResultOf } from '#shared/proto/protocol.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Hono, type MiddlewareHandler } from 'hono';
import { RpcPeer, RpcError, type BinaryPort } from '../../../../packages/services/src/rpc.ts';
import type { Change } from '../../config/settings/index.ts';
import type { Env, Vars, MachineView } from '../../http/env.ts';
import type { CallOptions } from '../../agent.ts';
import type { Page } from '../../pages.ts';
import { Activation, type Retirement } from '../activation.ts';
import { stageHttp } from '../bindings.ts';
import { PageBindings } from '../pages.ts';
import type { ExtensionContext, ExtensionPlugin, ExtensionModules } from './api.ts';
import {
  failure,
  remoteError,
  MAX_FRAME,
  type CoreEvent,
  type Prepared,
  type ExtensionEvent,
  type RequestData,
  type ResponseData,
  type ToCore,
  type ToExtension,
} from './contract.ts';

type Peer = RpcPeer<ToCore, ToExtension, CoreEvent, ExtensionEvent>;
type RequestVars = Omit<Vars, 'machine'> & { machine?: MachineView };
type Scope = { input: RequestData; vars: RequestVars; failure?: ResponseData['failure'] };

async function prepare(peer: Peer, plugin: ExtensionPlugin, input: ToExtension['prepare']['input'], signal: AbortSignal) {
  const owner = new Activation(input.activation);
  const { seq, plugin: id } = owner.id;
  const info = plugin.declarations();
  if (info.id !== id) throw new RpcError('extension_mismatch');
  const log = (text: string) => peer.notify({ t: 'log', seq, text });
  const report = (e: unknown) => log(failure(e).body.message);
  let preparing = true;
  const check = () => {
    if (!preparing || signal.aborted) throw Error('registration_closed');
  };
  const { http, handlers } = stageHttp<MachineView>(id, info.routes, check);
  const pageMap = new Map<string, Page>();
  let faults = 0;
  const pages = new PageBindings(owner, info, undefined, check, (error) => {
    report(error);
    if (++faults === 3) peer.notify({ t: 'fault', seq });
  });
  const settings = new Set<(changes: Change[]) => void>();
  const forget = new Set<(machine: string) => void | Promise<void>>();
  const forgotten = new Set<(machine: string) => void>();
  const started: Array<(signal: AbortSignal) => Promise<void>> = [];
  const scope = new AsyncLocalStorage<Scope>();
  function request() {
    owner.assertActive();
    const current = scope.getStore();
    if (!current) throw Error('missing request');
    return current;
  }
  const setting = (key: string) => {
    if (!Object.hasOwn(input.settings, key)) throw Error('unknown extension setting: ' + key);
    return input.settings[key]!;
  };
  const loadNativeAddon = input.manifest
    ? input.native
      ? createPluginNativeLoader({ pluginId: id, installed: input.native })
      : <T = Record<string, unknown>>(): T => {
          const plat = currentNativePlatform() ?? `${process.platform}-${process.arch}`;
          throw new Error(`Native addon for plugin "${id}" is not available for platform ${plat}`);
        }
    : createPluginNativeLoader({ pluginId: id });
  const ctx: ExtensionContext = {
    worker: hubWorker,
    activation: owner.id,
    id,
    hubId: input.hubId,
    logger: log,
    audit: { log: (who, event, fields) => peer.notify({ seq, t: 'audit', who, event, fields }) },
    signal: owner.signal,
    host: { offline: input.offline },
    loadNativeAddon,
    settings: {
      path: input.path,
      get: (key) => structuredClone(setting(key)),
      bool: (key) => setting(key) === true,
      string: (key) => {
        const value = setting(key);
        return typeof value === 'string' ? value : '';
      },
      number: (key) => {
        const value = setting(key);
        return typeof value === 'number' ? value : 0;
      },
      onChange(fn) {
        check();
        settings.add(fn);
        return () => settings.delete(fn);
      },
    },
    machines: {
      onForget(fn) {
        check();
        forget.add(fn);
      },
      subscribe(listener) {
        check();
        const fn = listener.forgotten;
        if (fn) forgotten.add(fn);
        return () => {
          if (fn) forgotten.delete(fn);
        };
      },
      captureWrites() {
        const {
          input: { request: rid },
        } = request();
        return async (machines, task) => {
          await peer.call('reserve', { seq, request: rid, machines }).catch(remoteError);
          return task();
        };
      },
    },
    async callMachine(action, params, signal) {
      const { vars } = request();
      if (!vars.machine || !info.machineProtocol || !Object.hasOwn(info.machineProtocol.actions, action))
        throw Error('invalid machine action');
      return ctx.call(vars.machine, info.machineProtocol, action, params, { signal });
    },
    async call<P extends Protocol, K extends keyof P['actions'] & string>(
      machine: MachineView,
      proto: P,
      action: K,
      params: ParamsOf<P['actions'][K]>,
      options?: CallOptions,
    ): Promise<ResultOf<P['actions'][K]>> {
      const current = request();
      if (current.vars.machine !== machine || proto !== info.machineProtocol) throw Error('invalid machine request');
      const result = await peer
        .call(
          'call',
          {
            seq,
            request: current.input.request,
            action,
            params,
            taskTrace: options?.taskTrace,
            timeoutMs: options?.timeoutMs,
          },
          { signal: options?.signal },
        )
        .catch(remoteError);
      return result.value as ResultOf<P['actions'][K]>;
    },
    http,
    pages: pages.view,
    broadcast: (data, machine = '') => {
      if (owner.active) peer.notify({ t: 'broadcast', seq, data, machine });
    },
    dispose: (resource) => {
      check();
      owner.stage(resource);
    },
    start: (task) => {
      check();
      started.push(task);
    },
  };
  const app = new Hono<Env<MachineView>>();
  app.use(async (c, next) => {
    const { vars } = request();
    for (const [k, v] of Object.entries(vars)) c.set(k as keyof Vars, v);
    await next();
    vars.unchanged = c.var.unchanged;
    vars.event = c.var.event;
  });
  app.onError((error, c) => {
    const info = failure(error);
    request().failure = info;
    return c.body(null, info.status as 400);
  });
  const retire = async (reason: Retirement) => {
    owner.seal();
    await owner.retire(reason, AbortSignal.timeout(8000), () => false, report);
  };
  try {
    await owner.prepare(async () => {
      if (input.path) {
        const { close, ...storage } = openPluginStorage(dirname(input.path), id);
        owner.stage(close);
        ctx.storage = storage;
      }
      return plugin.activate(ctx);
    }, signal);
    preparing = false;
    pages.validate();
    if (handlers.size !== info.routes.length) throw Error('unbound extension route');
    for (const route of info.routes) {
      const chain = handlers.get(route)! as [MiddlewareHandler<Env<MachineView>>];
      if (route.method === 'ALL') app.all(route.path, ...chain);
      else app.on(route.method, route.path, ...chain);
    }
  } catch (error) {
    preparing = false;
    await retire('restart');
    throw error;
  }
  return {
    prepared: {
      routes: info.routes.map((r) => r.method + ' ' + r.path),
      pages: pages.observesPages,
      forget: !!forget.size,
      forgotten: !!forgotten.size,
    } satisfies Prepared,
    retire,
    forget: (machine: string) =>
      owner.run(async () => {
        for (const fn of forget) await fn(machine);
      }),
    async fetch(data: RequestData, bytes: Uint8Array, signal: AbortSignal) {
      const raw = data.machine;
      const machine = raw && { id: raw.id, local: raw.local, state: () => raw.state };
      const vars: RequestVars = { ...data.vars, audit: {}, machine };
      const current: Scope = { input: data, vars };
      return owner.run(() =>
        scope.run(current, async () => {
          const req = new Request(data.url, {
            method: data.method,
            headers: data.headers,
            ...(bytes.length && { body: bytes as Uint8Array<ArrayBuffer> }),
            signal: AbortSignal.any([signal, owner.signal]),
          });
          const res = await app.fetch(req, { desktop: vars.sameHost, deviceClass: vars.deviceClass });
          const value: ResponseData = {
            status: res.status,
            headers: [...res.headers],
            audit: vars.audit,
            event: vars.event,
            unchanged: vars.unchanged,
            failure: current.failure,
          };
          return { value, bytes: new Uint8Array(await res.arrayBuffer()) };
        }),
      );
    },
    event(event: ExtensionEvent) {
      if (event.t === 'commit') {
        owner.commit();
        for (const task of started) void owner.run(task).catch(report);
        return;
      }
      if (!owner.active) return;
      switch (event.t) {
        case 'settings': {
          Object.assign(input.settings, event.values);
          const changes = Object.keys(event.values).map((key) => ({ key, machine: '' }));
          for (const fn of settings) void owner.run(() => fn(changes)).catch(report);
          break;
        }
        case 'forgotten':
          for (const fn of forgotten) void owner.run(() => fn(event.machine)).catch(report);
          break;
        case 'open': {
          const { id } = event.page;
          const page: Page = {
            ...event.page,
            send: (message) => peer.notify({ seq, t: 'send', page: id, message }),
            close: () => peer.notify({ seq, t: 'close', page: id }),
          };
          pageMap.set(id, page);
          pages.open(page);
          break;
        }
        case 'close':
        case 'message': {
          const page = pageMap.get(event.page);
          if (!page) return;
          if (event.t === 'message') pages.receive(page, event.message);
          else {
            pageMap.delete(event.page);
            pages.close(page);
          }
          break;
        }
      }
    },
  };
}

async function loadProgram(
  input: ToExtension['prepare']['input'],
  bytes: Uint8Array,
  modules: ExtensionModules,
  sdk?: ReadonlyMap<string, unknown>,
): Promise<ExtensionPlugin> {
  const { key, activation, manifest } = input;
  if (manifest) {
    if (activation.plugin !== manifest.id) throw Error('extension_mismatch');
    const module = await importModule(bytes, manifest.integrity.hub, sdk);
    const worker: typeof hubWorker = (config) => {
      if (!manifest.hub?.stateWorker || config.kind !== manifest.id) throw Error('unknown plugin worker');
      return hubWorker({ kind: 'package', bytes, integrity: manifest.integrity.hub, config });
    };
    const plugin: ExtensionPlugin | undefined = manifest.api ? module.createPlugin() : undefined;
    if (plugin && plugin.manifest.id !== manifest.id) throw Error('extension_mismatch');
    const activate = plugin?.activate ?? module.activate;
    if (typeof activate !== 'function') throw Error('missing activate');
    return {
      ...(plugin ?? packageMetadata(manifest, key)),
      activate(context) {
        if (plugin) return plugin.activate({ ...context, worker });
        if (!context.storage) throw Error('missing plugin storage');
        const { state, storagePath, cachePath } = context.storage;
        return activate({
          ...context,
          version: manifest.version,
          state,
          storagePath,
          cachePath,
          callMachine: async (action, params, signal) => z.json().parse(await context.callMachine(action, params, signal)),
        } satisfies WorkspaceContext);
      },
    };
  }
  const module = modules.get(key);
  if (!module || module.id !== activation.plugin) throw Error('invalid_extension');
  return module.load();
}

export function serveExtensions(port: BinaryPort, modules: ExtensionModules, closed: () => void, sdk?: ReadonlyMap<string, unknown>) {
  const live = new Map<number, Awaited<ReturnType<typeof prepare>>>();
  const get = (seq: number) => {
    const session = live.get(seq);
    if (!session) throw new RpcError('stale_activation');
    return session;
  };
  const peer: Peer = new RpcPeer<ToCore, ToExtension, CoreEvent, ExtensionEvent>(
    port,
    {
      async prepare(input, { signal, bytes }) {
        const { seq } = input.activation;
        if (live.has(seq)) throw new RpcError('invalid_extension');
        try {
          const session = await prepare(peer, await loadProgram(input, bytes, modules, sdk), input, signal);
          live.set(seq, session);
          return { value: session.prepared };
        } catch (error) {
          peer.notify({ t: 'log', seq, text: failure(error).body.message });
          throw new RpcError('activate_failed');
        }
      },
      request: (input, { bytes, signal }) => get(input.seq).fetch(input, bytes, signal),
      async forget({ seq, machine }) {
        await get(seq).forget(machine);
        return { value: undefined };
      },
      async retire({ seq, reason }) {
        const session = get(seq);
        live.delete(seq);
        await session.retire(reason);
        return { value: undefined };
      },
      ping: () => ({ value: undefined }),
    },
    { maxBytes: MAX_FRAME, closed, event: (event) => live.get(event.seq)?.event(event) },
  );
  return peer;
}

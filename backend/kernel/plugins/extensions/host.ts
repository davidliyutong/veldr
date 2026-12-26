import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ensurePrivateDirSync } from '#shared/host/hostdirs.ts';
import { currentNativePlatform, extractPluginNativeAddon, type VerifiedPluginNative } from '#shared/plugins/native.ts';
import { pluginPaths } from '#shared/plugins/storage.ts';
import { RpcPeer } from '../../../../packages/services/src/rpc.ts';
import { Fail, forbidden } from '../../fail.ts';
import { readBody } from '../../http/app.ts';
import type { Ctx } from '../../http/env.ts';
import type { Page } from '../../pages.ts';
import type { Context } from '../runtime.ts';
import type { Declarations } from '../declarations.ts';
import type { ExtensionSource, Resolved } from '../catalog.ts';
import type { PluginMachines } from '../context.ts';
import {
  MAX_FRAME,
  fromFailure,
  remoteError,
  reply,
  type CoreEvent,
  type ExtensionEvent,
  type ExtensionProcess,
  type SpawnExtensionHost,
  type ToExtension,
  type ToCore,
} from './contract.ts';

type Peer = RpcPeer<ToExtension, ToCore, ExtensionEvent, CoreEvent>;
type Lost = (activations: Context['activation'][]) => void;

interface Binding {
  ctx: Context;
  info: Declarations;
  pages: Map<string, Page>;
}
interface RequestScope {
  binding: Binding;
  controller: Ctx;
  reserve: ReturnType<PluginMachines['captureWrites']>;
  done: Promise<void>;
}

const unavailable = () => new Fail('plugin_unavailable', 503);

/** One process per hub generation. All reverse calls refer to the original
 * request and activation, never a machine or plugin looked up by name. */
class Session {
  readonly child: ExtensionProcess;
  readonly peer: Peer;
  readonly bindings = new Map<number, Binding>();
  readonly #requests = new Map<number, RequestScope>();
  #next = 0;
  #stopping = false;
  readonly #heartbeat?: ReturnType<typeof setInterval>;

  constructor(spawn: SpawnExtensionHost, log: (text: string) => void, lost: Lost) {
    this.child = spawn(log);
    const get = ({ seq, request }: { seq: number; request: number }) => {
      const scope = this.#requests.get(request);
      if (!scope || scope.binding !== this.bindings.get(seq) || scope.binding.ctx.signal.aborted) throw unavailable();
      return scope;
    };
    this.peer = new RpcPeer<ToExtension, ToCore, ExtensionEvent, CoreEvent>(
      this.child.port,
      {
        call: (input, { signal }) =>
          reply(async () => {
            const {
              binding: { ctx, info },
              controller: c,
            } = get(input);
            const protocol = info.machineProtocol;
            if (!protocol || !Object.hasOwn(protocol.actions, input.action) || !c.var.machine) throw unavailable();
            return ctx.call(c.var.machine, protocol, input.action, input.params, {
              taskTrace: input.taskTrace,
              timeoutMs: input.timeoutMs,
              signal: AbortSignal.any([signal, c.req.raw.signal]),
            });
          }),
        reserve: (input) =>
          reply(async () => {
            const { reserve, done } = get(input);
            // Acquire the original machines before the child commits. Keep
            // them through the actual write, even if the client disconnects.
            const admitted = Promise.withResolvers<void>();
            void reserve(input.machines, () => {
              admitted.resolve();
              return done;
            }).catch(admitted.reject);
            await admitted.promise;
          }),
      },
      {
        maxBytes: MAX_FRAME,
        event: (msg) => this.#event(msg, lost),
        closed: () => {
          if (!this.#stopping) this.child.kill();
        },
      },
    );
    void this.child.exited.then(() => {
      clearInterval(this.#heartbeat);
      this.peer.close();
      // A new activation may already be waiting on stop() after a pipe
      // failure. The previous members still need a loss notification.
      const affected = [...this.bindings.values()].filter((b) => !b.ctx.signal.aborted);
      if (affected.length) lost(affected.map((b) => b.ctx.activation));
    });
    if (!this.child.pid) return;
    let checking = false;
    this.#heartbeat = setInterval(() => {
      if (checking) {
        this.child.kill();
        return;
      }
      checking = true;
      void this.peer.call('ping', null).then(
        () => {
          checking = false;
        },
        () => this.child.kill(),
      );
    }, 10000);
    this.#heartbeat.unref();
  }

  #event(msg: CoreEvent, lost: Lost) {
    const binding = this.bindings.get(msg.seq);
    if (!binding) return;
    const { ctx, pages } = binding;
    if (msg.t === 'log') {
      ctx.logger(msg.text);
      return;
    }
    if (msg.t === 'audit') {
      ctx.audit.log(msg.who, msg.event, msg.fields);
      return;
    }
    if (ctx.signal.aborted) return;
    switch (msg.t) {
      case 'broadcast':
        ctx.broadcast(msg.data, msg.machine);
        break;
      case 'send':
        pages.get(msg.page)?.send(msg.message);
        break;
      case 'close':
        pages.get(msg.page)?.close();
        break;
      case 'fault':
        lost([ctx.activation]);
        break;
    }
  }

  async fetch(binding: Binding, c: Ctx, signal: AbortSignal) {
    if (this.peer.closed) throw unavailable();
    const { ctx } = binding;
    const request = ++this.#next;
    const done = Promise.withResolvers<void>();
    const reserve = ctx.machines.captureWrites();
    const { who, client, sameHost, deviceClass, trustedOrigin, machine } = c.var;
    const raw = c.req.raw;
    try {
      const bytes = await readBody(raw, 32 << 20, signal);
      this.#requests.set(request, { binding, controller: c, reserve, done: done.promise });
      const response = await this.peer.call(
        'request',
        {
          seq: ctx.activation.seq,
          request,
          method: raw.method,
          url: raw.url,
          headers: [...raw.headers],
          vars: { who, client, sameHost, deviceClass, trustedOrigin },
          machine: machine && { id: machine.id, local: machine.local, state: machine.state() },
        },
        { signal, bytes },
      );
      const { value } = response;
      Object.assign(c.var.audit, value.audit);
      if (value.event) c.set('event', value.event);
      if (value.unchanged) c.set('unchanged', true);
      if (value.failure) throw fromFailure(value.failure);
      return new Response(response.bytes as Uint8Array<ArrayBuffer> | undefined, { status: value.status, headers: value.headers });
    } catch (error) {
      // A cancellation can win the race with the child's HTTP response.
      // The caller still belongs to the original plugin and machine scope.
      if (signal.aborted) throw machine ? forbidden() : unavailable();
      remoteError(error);
    } finally {
      this.#requests.delete(request);
      if (this.peer.closed) await this.child.exited;
      done.resolve();
    }
  }

  async stop() {
    this.#stopping = true;
    clearInterval(this.#heartbeat);
    this.peer.close();
    const timer = setTimeout(() => this.child.kill(), 500);
    try {
      await this.child.exited;
    } finally {
      clearTimeout(timer);
    }
  }
}

export class ExtensionHost {
  #session?: Session;
  #starting?: Promise<Session>;
  #stopping?: { session: Session; done: Promise<void> };
  #stopSeq = 0;
  #activating = 0;
  get pid() {
    return this.#session?.child.pid;
  }

  async #ensureSession(spawn: SpawnExtensionHost, log: (text: string) => void, lost: Lost): Promise<Session> {
    if (this.#starting) return this.#starting;
    if (this.#session && !this.#session.peer.closed) return this.#session;
    const stopSeqBefore = this.#stopSeq;
    const start = (async () => {
      if (this.#session?.peer.closed) {
        await this.stop();
        // A concurrent external stop() increments #stopSeq beyond our own stop() call.
        if (this.#stopSeq > stopSeqBefore + 1) throw Error('extension host stopped');
      } else if (this.#stopSeq !== stopSeqBefore) {
        throw Error('extension host stopped');
      }
      return (this.#session ??= new Session(spawn, log, lost));
    })();
    this.#starting = start;
    try {
      return await start;
    } finally {
      if (this.#starting === start) this.#starting = undefined;
    }
  }

  async activate(spawn: SpawnExtensionHost, source: ExtensionSource, { info }: Resolved, ctx: Context, lost: Lost) {
    ctx.signal.throwIfAborted();
    let session: Session | undefined;
    let peer!: Session['peer'];
    const { seq } = ctx.activation;
    const pages = new Map<string, Page>();
    const binding = { ctx, info, pages };
    let prepared = false,
      committed = false;
    let force: ReturnType<typeof setTimeout> | undefined;
    this.#activating++;
    try {
      session = await this.#ensureSession(spawn, ctx.logger, lost);
      ctx.signal.throwIfAborted();
      peer = session.peer;
      const owned = session;
      const abort = () => {
        force = setTimeout(() => owned.child.kill(), ctx.signal.reason === 'shutdown' ? 2000 : 8000);
      };
      ctx.dispose(async (reason, deadline) => {
        const kill = () => owned.child.kill();
        deadline.addEventListener('abort', kill, { once: true });
        try {
          if (prepared && !peer.closed) {
            try {
              await peer.call('retire', { seq, reason });
            } catch (error) {
              if (!peer.closed) throw error;
            }
          }
        } finally {
          if (peer.closed) await owned.child.exited;
          deadline.removeEventListener('abort', kill);
          clearTimeout(force);
          owned.bindings.delete(seq);
          if (!owned.bindings.size && !this.#activating && owned === this.#session) await this.stop();
        }
      });
      owned.bindings.set(seq, binding);
      ctx.signal.addEventListener('abort', abort, { once: true });
    } catch (error) {
      this.#activating--;
      if (session && !session.bindings.size && !this.#activating && session === this.#session) await this.stop();
      throw error;
    }
    this.#activating--;
    const keys = Object.keys(info.settings?.settings ?? {});
    const snapshot = (selection = keys) => Object.fromEntries(selection.map((key) => [key, ctx.settings.get(key)]));
    const settings = snapshot();
    let native: VerifiedPluginNative | undefined;
    if (typeof source !== 'string' && source.manifest.native?.targets.includes('hub') && ctx.settings.path) {
      const plat = currentNativePlatform();
      const bin = plat ? source.native?.[plat] : undefined;
      const spec = plat ? source.manifest.nativeArtifacts?.[plat] : undefined;
      if (bin && spec) {
        const paths = pluginPaths(dirname(ctx.settings.path), info.id);
        if (paths) {
          if (process.platform !== 'win32') ensurePrivateDirSync(paths.cachePath, 'plugin cache directory');
          const extracted = extractPluginNativeAddon(bin, join(paths.cachePath, 'native'), info.id, spec.integrity);
          native = { path: extracted.path, integrity: extracted.integrity, size: extracted.size };
        }
      }
    }
    const { value } = await peer.call(
      'prepare',
      {
        key: typeof source === 'string' ? source : source.digest,
        manifest: typeof source === 'string' ? undefined : source.manifest,
        ...(native && { native }),
        activation: ctx.activation,
        hubId: ctx.hubId,
        offline: ctx.host.offline,
        path: ctx.settings.path,
        settings,
      },
      { signal: ctx.signal, bytes: typeof source === 'string' ? undefined : source.modules.hub },
    );
    prepared = true;
    if (
      !isDeepStrictEqual(
        value.routes,
        info.routes.map((r) => r.method + ' ' + r.path),
      )
    )
      throw Error('extension declaration mismatch');
    for (const route of info.routes) ctx.http.handle(route, (c, signal) => session.fetch(binding, c, signal));

    const open = ({ id, who, client, deviceClass, deviceId }: Page) =>
      peer.notify({ t: 'open', seq, page: { id, who, client, deviceClass, deviceId } });
    if (value.pages) {
      ctx.pages.onOpen((page) => {
        pages.set(page.id, page);
        if (committed) open(page);
        return () => {
          pages.delete(page.id);
          if (committed && !ctx.signal.aborted) peer.notify({ seq, t: 'close', page: page.id });
        };
      });
      for (const event of info.wsEvents ?? [])
        if (event.direction === 'in')
          ctx.pages.on(event.type, (page, message) => peer.notify({ seq, t: 'message', page: page.id, message }));
    }
    ctx.start(async () => {
      committed = true;
      peer.notify({ seq, t: 'commit' });
      for (const page of pages.values()) open(page);
    });
    if (info.settings) {
      const update = (selection = keys) => {
        const values = Object.fromEntries(Object.entries(snapshot(selection)).filter(([key, v]) => !isDeepStrictEqual(v, settings[key])));
        if (!Object.keys(values).length) return;
        Object.assign(settings, values);
        peer.notify({ seq, t: 'settings', values });
      };
      ctx.settings.onChange((changes) => {
        const selected = changes.filter(({ key, machine }) => !machine && Object.hasOwn(settings, key));
        if (selected.length) update(selected.map(({ key }) => key));
      });
      ctx.start(async () => update());
    }
    if (value.forget)
      ctx.machines.onForget(async (machine) => {
        await peer.call('forget', { seq, machine });
      });
    if (value.forgotten) ctx.machines.subscribe({ forgotten: (machine) => peer.notify({ seq, t: 'forgotten', machine }) });
  }

  async stop() {
    this.#stopSeq++;
    const session = this.#session;
    if (!session) return;
    if (this.#stopping?.session === session) return this.#stopping.done;
    const done = session.stop().finally(() => {
      if (this.#session === session) this.#session = undefined;
      if (this.#stopping?.session === session) this.#stopping = undefined;
    });
    this.#stopping = { session, done };
    return done;
  }
}

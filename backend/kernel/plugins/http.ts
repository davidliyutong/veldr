import { z } from 'zod';
import type { MiddlewareHandler } from 'hono';
import { Http, jsonBody, routeMeta, type HttpOptions } from '../http/app.ts';
import { Fail } from '../fail.ts';
import type { Ctx, Env } from '../http/env.ts';
import type { Machines } from '../machines/manager.ts';
import type { Activation } from './activation.ts';
import type { Handlers } from './bindings.ts';
import { ServiceStream } from '#shared/host/network.ts';
import { downloads, requestStreams, requestTransfer } from '#shared/proto/hublink/bridge/transfer.ts';
import { ownedChannel, withMachine, type Lifetime } from './connections.ts';
import type { PluginRuntime } from './runtime.ts';
import type { PluginState } from '../../../packages/hub-contract/src/plugins.ts';
import type { Resolved } from './catalog.ts';

const restart = z.strictObject({
  hubId: z.string(),
  bootId: z.string(),
  catalogRevision: z.int().nonnegative(),
  generation: z.int().positive(),
  applied: z.record(z.string(), z.boolean()),
});
type Binding = { kind: 'active'; activation: Activation; handlers: Handlers };
type Reservation = Exclude<PluginState, { kind: 'active' }>;
export type HttpSlot = Reservation | Binding;

export function refusal(state: Reservation) {
  if (state.kind === 'off') return 'plugin_disabled';
  if (state.kind === 'failed') return 'plugin_failed';
  return 'plugin_unavailable';
}

function refuse(c: Ctx, state: HttpSlot): never {
  if (state.kind === 'active') throw new Fail('plugin_unavailable', 503);
  if (state.kind === 'activating' || state.kind === 'retiring') c.header('Retry-After', '1');
  throw new Fail(refusal(state), state.kind === 'off' ? 404 : 503);
}

// Records when a plugin handler constructs a fully-buffered response via Hono
// (`c.json`, `c.text`, `c.html`, or non-stream `c.body`/`c.newResponse`) so
// `streamBody` can skip allocating a `TransformStream` + `pipeTo()` pipeline
// without ever bypassing retirement/cancellation tracking for real
// `ReadableStream` responses (even ones that set `Content-Length`, such as
// streamed file downloads).
function trackBufferedResponse(c: Ctx): () => Response | undefined {
  let buffered: Response | undefined;
  const origJson = c.json;
  const origText = c.text;
  const origHtml = c.html;
  const origBody = c.body;
  const origNewResponse = c.newResponse;
  const isBufferedBody = (data: unknown): boolean =>
    data == null || typeof data === 'string' || data instanceof ArrayBuffer || ArrayBuffer.isView(data);
  Object.defineProperties(c, {
    json: {
      value: (...args: Parameters<typeof origJson>) => {
        const res = origJson(...args);
        buffered = res;
        return res;
      },
      configurable: true,
    },
    text: {
      value: (...args: Parameters<typeof origText>) => {
        const res = origText(...args);
        buffered = res;
        return res;
      },
      configurable: true,
    },
    html: {
      value: (...args: Parameters<typeof origHtml>) => {
        const res = origHtml(...args);
        if (res instanceof Response) buffered = res;
        return res;
      },
      configurable: true,
    },
    body: {
      value: (...args: Parameters<typeof origBody>) => {
        const res = origBody(...args);
        if (isBufferedBody(args[0])) buffered = res;
        return res;
      },
      configurable: true,
    },
    newResponse: {
      value: (...args: Parameters<typeof origNewResponse>) => {
        const res = origNewResponse(...args);
        if (isBufferedBody(args[0])) buffered = res;
        return res;
      },
      configurable: true,
    },
  });
  return () => buffered;
}

// A response's headers can leave the hub before the last write. Hold a
// separate lease through the body's real completion, including cancellation.
async function streamBody(c: Ctx, owner: Lifetime, signal: AbortSignal, buffered: Response | undefined) {
  const response = c.res;
  if (response === buffered) {
    if (!owner.active || signal.aborted) {
      throw new Fail('plugin_unavailable', 503);
    }
    if (c.req.method === 'HEAD') {
      c.res = new Response(null, response);
    }
    return;
  }
  const { body } = response;
  if (!body) return;
  if (!owner.active || signal.aborted) {
    await body.cancel(signal.reason);
    throw new Fail('plugin_unavailable', 503);
  }
  // Hono dispatches HEAD to GET, then discards the body without
  // cancelling it. A download must not outlive that missing reader.
  if (c.req.method === 'HEAD') {
    c.res = new Response(null, response);
    void owner.run(() => body.cancel()).catch(() => {});
    return;
  }
  // The native body reader takes this lease itself. Piping here would
  // consume the first chunk before the bridge can perform the handoff.
  const source = downloads.get(body);
  if (source && requestTransfer.has(c.req.raw)) {
    downloads.set(body, (transfer) =>
      owner.run(async () => {
        signal.throwIfAborted();
        await source(transfer);
      }),
    );
    return;
  }
  // pipeTo waits for its in-flight write before cancelling the source.
  // Release backpressure even if the client never reads another chunk.
  let abort: () => void;
  const stream = new TransformStream<Uint8Array, Uint8Array>(
    {
      start(controller) {
        abort = () => controller.error(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
      },
    },
    undefined,
    { highWaterMark: 1 },
  );
  void owner.run(() => body.pipeTo(stream.writable, { signal }).finally(() => signal.removeEventListener('abort', abort))).catch(() => {});
  c.res = new Response(stream.readable, response);
}

/** The host is registered once. A candidate has a new Hono router and
 * metadata, with no references to any binding it will replace. */
export function pluginHttp(
  options: HttpOptions,
  runtime: PluginRuntime,
  entries: () => readonly Resolved[],
  lookup: (id: string) => HttpSlot,
  machines?: Machines,
) {
  const base = new Http(options);
  base.app.use(async (_c, next) => {
    if (runtime.closed) throw new Fail('unavailable', 503);
    await next();
  });
  base.app.get('/api/plugins', routeMeta({ operation: 'hub' }), (c) => c.json(runtime.document()));
  base.app.post(
    '/api/plugins/restart',
    routeMeta({ operation: 'hub' }),
    base.mutating('plugins.restart'),
    jsonBody(restart, { limit: 64 << 10 }),
    (c) => {
      const result = runtime.restart(c.req.valid('json'));
      if ('error' in result) return c.json({ ...result, document: runtime.document() }, 409);
      return c.json(result, 202);
    },
  );
  let current = base;
  function prepare(changed?: string, replacement?: Binding) {
    const http = base.fork();
    for (const {
      info: { id, routes, audit = id, toggle },
    } of entries()) {
      const slot = id === changed ? replacement : lookup(id);
      for (const route of routes) {
        http.routeOwners.set(route.method + ' ' + route.path, id);
        const chain: MiddlewareHandler<Env>[] = [];
        if (slot?.kind !== 'active') {
          chain.push(async (c) => refuse(c, lookup(id)));
        } else {
          const { activation } = slot;
          chain.push(async (c, next) => {
            if (!activation.active) return refuse(c, lookup(id));
            const stream = requestStreams.get(c.req.raw);
            if (stream instanceof ServiceStream) {
              try {
                await stream.grant(activation.id, { kind: 'route', method: route.method, path: route.path });
              } catch {
                return refuse(c, lookup(id));
              }
              if (!activation.active) return refuse(c, lookup(id));
            }
            await next();
          });
          if (route.guard) chain.push(http.machine);
          chain.push(async (c, next) => {
            const serve = async (owner: Lifetime) => {
              const upgrade = c.env.upgrade;
              if (upgrade)
                c.env = {
                  ...c.env,
                  upgrade: (open, opts) => {
                    if (!owner.active) return refuse(c, lookup(id));
                    return upgrade(
                      ownedChannel(owner, open, (error) => options.logger(id + ': ' + String(error))),
                      opts,
                    );
                  },
                };
              const combined = AbortSignal.any([owner.signal, c.req.raw.signal]);
              const original = c.req.raw;
              const transfer = requestTransfer.get(original);
              // Cloning a streaming Request in Bun starts a tee and reads
              // one chunk before the plugin can choose a native reader.
              c.req.raw = transfer
                ? new Request(original.url, {
                    method: original.method,
                    headers: original.headers,
                    body: original.body,
                    signal: combined,
                    ...({ duplex: 'half' } as object),
                  })
                : new Request(original, { signal: combined });
              if (transfer) {
                requestTransfer.delete(original);
                requestTransfer.set(c.req.raw, transfer);
              }
              const getBuffered = trackBufferedResponse(c);
              await next();
              if (!c.error) await streamBody(c, owner, combined, getBuffered());
            };
            await activation.run(() =>
              route.guard && machines && !route.retiresMachine
                ? withMachine(activation, machines, c.var.machine, serve)
                : serve(activation),
            );
          });
          for (const event of route.events ?? []) {
            const spec = event === audit || event.startsWith(audit + '.') ? { prefix: audit, name: event.slice(audit.length + 1) } : event;
            chain.push(http.mutating(spec, toggle === undefined ? { plugin: id } : {}));
          }
          chain.push(...slot.handlers.get(route)!);
        }
        if (route.method === 'ALL') http.app.all(route.path, ...(chain as [MiddlewareHandler<Env>]));
        else http.app.on(route.method, route.path, ...(chain as [MiddlewareHandler<Env>]));
      }
    }
    return () => {
      if (!runtime.closed) current = http;
    };
  }
  return {
    base,
    prepare,
    // The common guard now refuses all work. Discard the whole route
    // table once, before the bindings drain in dependency order.
    close() {
      current = base;
    },
    get current() {
      return current;
    },
  };
}

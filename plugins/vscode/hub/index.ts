// VS Code (code-server, docs/features/05-vscode-panes.md) on the hub's
// side. The feature is off by default (plugins.vscode.enabled). In the desktop
// app, each (hub, machine) VS Code pane renders in an isolated-origin
// WebContentsView (`desktop/src/vscodeHost.ts`). While it is off, its routes
// answer plugin_disabled, its work ends (work.ts), and bridge messages stop.
//
//   GET  /api/m/:id/code/status   preparing code-server: phase, progress, error
//   POST /api/m/:id/code/stop     stops code-server on this machine
//   POST /api/m/:id/code/start    prepares (installs, starts) code-server again
//   ALL  /m/:id/code/…            code-server itself (proxy.ts, relay.ts)
//   POST /api/m/:id/bridge        a command for a VS Code window (bridge.ts)
//
// and on /ws the theme pages choose, which VS Code's windows follow; the
// agents' bridge streams (op bridge); idle code-servers released after
// --code-server-idle.
import { declarations } from './declarations.ts';
import { manifest } from '../manifest.gen.ts';
import { resolver } from '../../deps/hub/contract.ts';
import { Op } from '../../../backend/plugin-api/agentproto.ts';
import { waitForResult } from '../../../backend/plugin-api/async.ts';

import { defineHubPlugin } from '../../../backend/plugin-api/plugin.ts';
import { Fail, unknownMachine } from '../../../backend/plugin-api/errors.ts';
import { readBody } from '../../../backend/plugin-api/http.ts';
import type { Machine } from '../../../backend/plugin-api/machines.ts';
import { Artifacts, type Extension } from './artifacts.ts';
import { Bridge, type Target } from './bridge.ts';
import { loadingPage } from './loading.ts';
import { CodeServers } from './provision.ts';
import { belowCode, CodeServerProxy, portProxyPath, requestHeaders, type Inbound } from './proxy.ts';
import { Refused, relay } from './relay.ts';
import { INSTALL, Install, PATH } from './settings.ts';
import { DEFAULT_TIMING, parseDuration, type Timing } from './timing.ts';
import { Activity } from './work.ts';

export interface VSCodeOptions {
  /** The code-server release machines get (--code-server-version). */
  version?: string;
  /** Dynamic code-server version & digest pin resolver (deps resolver). */
  resolvePin?: () => {
    readonly version: string;
    readonly sha256: Readonly<Record<string, string>>;
    readonly fallbackSha256?: string;
    readonly source?: 'compiled' | 'manifest' | 'override';
  };
  /** Subscribe to dependency override / manifest updates to invalidate stale versions. */
  onDepsChange?: (fn: () => void) => () => void;
  /** Download templates (--code-server-url, --extension-url). */
  tarballURL?: string;
  extensionURL?: string;
  /** Searched before the cache (--seed-dir). */
  seedDirs?: readonly string[];
  /** Never download (--offline). */
  offline?: boolean;
  /** Earlier downloads (<user cache>/<slug>/code-server). */
  cacheDir?: string;
  /** The extensions every machine gets (Git Graph). */
  extensions?: readonly Extension[];
  /** --code-server-idle: a code-server without VS Code connections for
   * this long is released; a duration ("20m", "1h30m") or milliseconds;
   * 0: never. */
  idle?: string | number;
  /** The bridge extension (VSIX) the build carries. */
  bridgeVSIX?: () => Promise<Uint8Array | null>;
  timing?: Partial<Timing>;
  fetch?: typeof fetch;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A request's own signal and another's. */
const both = (...signals: AbortSignal[]) => AbortSignal.any(signals);

export function vscodePlugin(options: VSCodeOptions = {}) {
  return defineHubPlugin(manifest, declarations, (ctx) => {
    const o: VSCodeOptions = {
      ...ctx.host.codeServer,
      seedDirs: ctx.host.seedDirs,
      offline: ctx.host.offline,
      bridgeVSIX: ctx.host.payloads?.bridgeVSIX,
      ...options,
    };
    const deps = ctx.required(resolver);
    const timing: Timing = {
      ...DEFAULT_TIMING,
      ...(o.idle !== undefined ? { idleMs: typeof o.idle === 'number' ? o.idle : parseDuration(o.idle) } : {}),
      ...o.timing,
    };

    const artifacts = new Artifacts({
      logger: ctx.logger,
      version: o.version,
      resolvePin: o.resolvePin ?? (() => deps.resolve('code-server').pin),
      tarballURL: o.tarballURL,
      extensionURL: o.extensionURL,
      seedDirs: o.seedDirs,
      offline: o.offline,
      cacheDir: o.cacheDir,
      extensions: o.extensions,
      downloadMs: timing.downloadMs,
      fetch: o.fetch,
    });
    const cs = new CodeServers({
      artifacts,
      logger: ctx.logger,
      timing,
      bridgeVSIX: o.bridgeVSIX,
      install(machine) {
        // A hub without the settings (tests) pushes.
        const read = (key: string) => {
          try {
            return ctx.settings.string(key, machine);
          } catch {
            return '';
          }
        };
        const mode = (read(INSTALL) || Install.Push) as Install;
        return { mode, bin: mode === Install.Existing ? read(PATH) || 'auto' : '' };
      },
    });
    // Only the original sessions' release grants survive admission closing.
    ctx.dispose((_reason, deadline) => cs.releaseAll(deadline));
    const stopped = (id: string) => ctx.broadcast({ t: 'changed', kind: 'code_server', state: 'stopped' }, id);
    const activity = new Activity({
      idleMs: timing.idleMs,
      running: (id) => cs.tracks(id),
      release: (id, signal) =>
        ctx.run(async () => {
          const m = ctx.machines.get(id);
          if (!m) return;
          ctx.logger(`releasing idle code-server on ${m.label}`);
          try {
            await cs.release(m, both(signal, AbortSignal.timeout(timing.stopMs)));
          } catch (e) {
            if (!signal.aborted) ctx.logger(`stop code-server on ${m.label}: ${errorText(e)}`);
            return;
          }
          if (signal.aborted || ctx.machines.get(id) !== m) return;
          ctx.audit.log(null, 'code_server.idle_stop', { machine: id });
          stopped(id);
        }),
    });
    const stop = async (m: Machine, signal: AbortSignal) => {
      const release = activity.acquire(m.id);
      try {
        await cs.stop(m, both(signal, AbortSignal.timeout(timing.stopMs)));
        if (!signal.aborted && ctx.machines.get(m.id) === m) stopped(m.id);
      } catch (e) {
        throw new Fail('transport', 502, errorText(e));
      } finally {
        release();
      }
    };
    const proxies = new Map<string, CodeServerProxy>();
    const proxyOf = (m: Machine) => {
      let p = proxies.get(m.id);
      if (!p) proxies.set(m.id, (p = new CodeServerProxy(m, timing)));
      return p;
    };
    const bridge = new Bridge({
      broadcast: (ev) => {
        if (!ctx.signal.aborted) ctx.pages.broadcast(ev);
      },
      timing,
    });

    ctx.pages.on('theme', (_page, m) => {
      bridge.setTheme(m.kind);
    });
    ctx.agentStream(Op.Bridge, (m, conn) => bridge.serve(m.id, conn));
    const onDepsChange = o.onDepsChange ?? ((fn: () => void) => deps.onChange(fn));
    ctx.machines.onForget(async (id) => {
      cs.forget(id);
      activity.forget(id);
      const proxy = proxies.get(id);
      proxies.delete(id);
      await proxy?.close();
    });

    ctx.start(async (signal) => {
      const unsub = onDepsChange(() => {
        if (!signal.aborted) for (const id of cs.invalidateOnVersionChange()) activity.arm(id);
      });
      activity.start(signal, cs.running());
      await new Promise<void>((r) => signal.addEventListener('abort', () => r(), { once: true }));
      unsub();
      await Promise.all([...proxies.values()].map((proxy) => proxy.close()));
      proxies.clear();
    });

    const preparing = new WeakMap<Machine, Promise<void>>();
    const prepare = (m: Machine): Promise<void> => {
      const active = preparing.get(m);
      if (active) return active;
      const release = activity.acquire(m.id);
      // Preparation outlives individual HTTP requests (202 or /bridge timeout)
      // but never its original machine instance or plugin activation.
      let work: Promise<void>;
      try {
        work = ctx.machines.write(m, (retired) => cs.ensure(m, both(ctx.signal, retired)));
      } catch (e) {
        release();
        const failed = Promise.reject(e);
        failed.catch(() => {});
        return failed;
      }
      const shared = work.finally(() => {
        if (preparing.get(m) === shared) preparing.delete(m);
        release();
      });
      shared.catch(() => {});
      preparing.set(m, shared);
      return shared;
    };

    const api = ctx.http.group('/api/m/:id');
    api.get('/code/status', (c) => {
      c.header('Cache-Control', 'no-store');
      return c.json(cs.status(c.var.machine));
    });
    api.post('/code/stop', async (c) => {
      await stop(c.var.machine, c.req.raw.signal);
      return c.json({ ok: true });
    });
    api.post('/code/start', (c) => {
      const m = c.var.machine;
      cs.invalidate(m.id);
      prepare(m);
      return c.json(cs.status(m), 202);
    });

    // A command from the UI for a VS Code window of the machine; brings
    // code-server up if no VS Code pane was shown yet.
    api.post('/bridge', async (c) => {
      const m = c.var.machine;
      let body: unknown;
      try {
        body = JSON.parse(Buffer.from(await readBody(c.req.raw, 1 << 20)).toString('utf8'));
      } catch (e) {
        throw e instanceof Fail ? e : new Fail('bad_request', 400, errorText(e));
      }
      if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Fail('bad_request', 400, 'want a JSON object');
      const { folder, window, fresh, ...cmd } = body as Record<string, unknown>;
      const t: Target = {
        folder: typeof folder === 'string' ? folder : '',
        window: typeof window === 'string' ? window : '',
        fresh: fresh === true,
      };
      Object.assign(c.var.audit, { cmd: cmd.cmd, folder: t.folder });
      const own = ctx.signal;
      const signal = both(c.req.raw.signal, own, AbortSignal.timeout(timing.bridgeCommandMs));
      // A failure of the bridge says what failed (no_window, timeout,
      // command_failed); then VS Code turned off, the command's time
      // up, else code-server not there.
      const unavailable = (e: unknown) =>
        e instanceof Fail
          ? e
          : own.aborted
            ? new Fail('plugin_unavailable', 503, errorText(e))
            : e instanceof Error && e.name === 'TimeoutError'
              ? new Fail('timeout', 504, errorText(e))
              : new Fail('code_server_unavailable', 503, errorText(e));
      const releaseRef = activity.acquire(m.id);
      try {
        if (!cs.ready(m)) {
          await waitForResult(prepare(m), signal);
          signal.throwIfAborted();
          if (!cs.ready(m)) throw new Fail('code_server_unavailable', 503);
        }
        return c.json({ ok: true, window: await bridge.command(m.id, t, cmd, signal) });
      } catch (e) {
        throw unavailable(e);
      } finally {
        releaseRef();
      }
    });

    const code = ctx.http.group('/m');
    code.all('/:id/code', (c) => {
      const u = new URL(c.req.url);
      return c.redirect(`${u.pathname}/${u.search}`, 302);
    });
    code.all('/:id/code/*', async (c) => {
      const url = new URL(c.req.url);
      const below = belowCode(url.pathname) ?? '/';
      let path: string;
      try {
        path = decodeURIComponent(below);
      } catch {
        throw new Fail('bad_request', 400, 'malformed path');
      }
      // Refused before the machine is looked up, whatever code-server
      // runs there: it is started with --disable-proxy, and this keeps the
      // port proxy off for one that runs without.
      if (portProxyPath(path)) {
        ctx.audit.log(c.var.who, 'denied.port_proxy', { machine: c.req.param('id'), path: `/m/${c.req.param('id')}/code${path}` });
        throw new Fail('port_proxy_disabled', 403, 'code-server port proxy disabled');
      }
      const m = ctx.machines.get(c.req.param('id') ?? '');
      if (!m) throw unknownMachine();
      const own = ctx.signal;
      const upgrade = (c.req.header('Upgrade') ?? '').toLowerCase() === 'websocket';
      if (!cs.ready(m)) {
        prepare(m);
        if (c.req.method === 'GET' && !c.req.header('Upgrade') && below === '/') {
          ctx.audit.log(c.var.who, 'code_server.open', {
            machine: m.id,
            folder: url.searchParams.get('folder') ?? '',
            client: c.var.client,
            status: 200,
          });
          return loadingPage(m);
        }
        throw new Fail('starting', 503, 'code-server is starting');
      }
      const proxy = proxyOf(m);
      const inbound: Inbound = {
        headers: c.req.raw.headers,
        host: c.req.header('Host') ?? url.host,
        remote: c.env.remote,
        scheme: url.protocol.replace(/:$/, ''),
      };
      const failed = (e: unknown, signal: AbortSignal): never => {
        if (e instanceof Refused) throw new Fail('refused', e.status >= 400 && e.status < 600 ? e.status : 502, e.message);
        if (!signal.aborted) {
          ctx.logger(`code-server proxy ${m.label}: ${errorText(e)}`);
          if (ctx.machines.get(m.id) === m) cs.invalidate(m.id);
        }
        throw new Fail('code_server_unavailable', 502, `code-server unavailable: ${errorText(e)}`);
      };
      if (upgrade) {
        // An open WebSocket keeps the machine's code-server from being
        // released as idle.
        if (!c.env.upgrade) throw new Fail('upgrade_required', 426);
        const ended = activity.acquire(m.id);
        const dialing = both(c.req.raw.signal, own);
        try {
          const sock = await proxy.dial(dialing);
          const protocols = (c.req.header('Sec-WebSocket-Protocol') ?? '')
            .split(',')
            .map((p) => p.trim())
            .filter(Boolean);
          // relay calls ended once when it answered; not when it fails.
          return await relay({
            sock,
            path: below + url.search,
            headers: requestHeaders(inbound, { websocket: true }),
            protocols,
            compress: !m.local,
            handshakeMs: timing.handshakeMs,
            upgrade: c.env.upgrade,
            signal: own,
            ended,
          });
        } catch (e) {
          ended();
          return failed(e, dialing);
        }
      }
      const releaseRef = activity.acquire(m.id);
      const signal = both(c.req.raw.signal, own);
      try {
        return await proxy.request({ ...inbound, method: c.req.method, path: below + url.search, body: c.req.raw.body }, signal);
      } catch (e) {
        return failed(e, signal);
      } finally {
        releaseRef();
      }
    });
  });
}

// VS Code (code-server, docs/features/05-vscode-panes.md) on the hub's
// side. The feature is off by default (plugins.vscode.enabled). In the desktop
// app, each (hub, machine) VS Code pane renders in an isolated-origin
// WebContentsView (`desktop/src/vscodeHost.ts`). While it is off, its routes
// answer plugin_disabled, its work ends (work.ts), and bridge messages stop.
//
//   GET  /api/m/:id/code/status   preparing code-server: phase, progress, error
//   POST /api/m/:id/code/start    prepares (installs, starts) code-server again
//   ALL  /m/:id/code/…            code-server itself (proxy.ts, relay.ts)
//   POST /api/m/:id/bridge        a command for a VS Code window (bridge.ts)
//
// and on /ws the theme pages choose, which VS Code's windows follow; the
// agents' bridge streams (op bridge); idle code-servers released after
// --code-server-idle.
import { createMiddleware } from '../../../backend/shared/vendor/honoFactory.ts';
import type { DepsResolver } from '../../../backend/shared/artifacts/descriptors.ts';
import { Op } from '../../../backend/shared/proto/agentproto/index.ts';

import { defineFeature, type FeatureContext, type FeatureDef } from '../../../backend/kernel/feature.ts';
import { ERROR_CODES, WS_EVENTS } from '../protocol.ts';
import { Fail, failOf, unknownMachine } from '../../../backend/kernel/fail.ts';
import { readBody } from '../../../backend/kernel/http/app.ts';
import type { Env } from '../../../backend/kernel/http/env.ts';
import type { Machine } from '../../../backend/kernel/machines/machine.ts';
import { Artifacts, type Extension } from './artifacts.ts';
import { Bridge, type Target } from './bridge.ts';
import { loadingPage } from './loading.ts';
import { CodeServers } from './provision.ts';
import { belowCode, CodeServerProxy, portProxyPath, requestHeaders, type Inbound } from './proxy.ts';
import { Refused, relay } from './relay.ts';
import { INSTALL, Install, PATH, settings } from './settings.ts';
import { DEFAULT_TIMING, parseDuration, type Timing } from './timing.ts';
import { Activity, Work } from './work.ts';

export const ID = 'vscode';

export interface VSCodeOptions {
  /** The code-server release machines get (--code-server-version). */
  version?: string;
  /** Dynamic code-server version & digest pin resolver (depsFeature.effectiveCodeServer). */
  resolvePin?: () => {
    readonly version: string;
    readonly sha256: Readonly<Record<string, string>>;
    readonly fallbackSha256?: string;
    readonly source?: 'compiled' | 'manifest' | 'override';
  };
  /** Subscribe to dependency override / manifest updates to invalidate stale versions. */
  onDepsChange?: (fn: () => void) => () => void;
  /** Shared managed-dependency resolver (features/deps). */
  deps?: DepsResolver;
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

export interface VSCodeFeature extends FeatureDef {
  stop(machine: Machine, signal: AbortSignal): Promise<void>;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Records event once the handler answered: the machine, what the handler
 * put in c.var.audit, the status and, when it failed, the error's code. */
const audited = (ctx: FeatureContext, event: string) =>
  createMiddleware<Env>(async (c, next) => {
    await next();
    const fields: Record<string, unknown> = { machine: c.var.machine?.id, ...c.var.audit, status: c.res.status };
    if (c.res.status >= 400) fields.error = c.error ? failOf(c.error).code : 'failed';
    ctx.audit.log(c.var.who, event, fields);
  });

/** A request's own signal and another's. */
const both = (...signals: AbortSignal[]) => AbortSignal.any(signals);

export function vscodeFeature(o: VSCodeOptions = {}): VSCodeFeature {
  let stop: VSCodeFeature['stop'] | undefined;
  const timing: Timing = {
    ...DEFAULT_TIMING,
    ...(o.idle !== undefined ? { idleMs: typeof o.idle === 'number' ? o.idle : parseDuration(o.idle) } : {}),
    ...o.timing,
  };

  const vscode = defineFeature({
    id: ID,
    operation: 'vscode',
    defaultOff: true,
    settings,
    wsEvents: WS_EVENTS,
    errorCodes: ERROR_CODES,
    setup(ctx) {
      const artifacts = new Artifacts({
        logger: ctx.logger,
        version: o.version,
        resolvePin: o.resolvePin ?? (o.deps ? () => o.deps!.resolve('code-server').pin : undefined),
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
      const work = new Work(ctx.enabled);
      const stopped = (id: string) => ctx.broadcast({ t: 'changed', kind: 'code_server', state: 'stopped' }, id);
      const activity = new Activity({
        idleMs: timing.idleMs,
        running: (id) => cs.tracks(id),
        async release(id, signal) {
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
        },
      });
      stop = async (m, signal) => {
        const release = activity.acquire(m.id);
        try {
          await cs.stop(m, both(signal, AbortSignal.timeout(timing.stopMs)));
          if (ctx.machines.get(m.id) === m) stopped(m.id);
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
          if (ctx.enabled()) ctx.pages.broadcast(ev);
        },
        timing,
      });

      ctx.pages.on('theme', (_page, m) => {
        if (ctx.enabled()) bridge.setTheme(m.kind);
      });
      ctx.agentStream(Op.Bridge, (m, conn) => void bridge.serve(m.id, conn));
      const onDepsChange = o.onDepsChange ?? (o.deps ? (fn: () => void) => o.deps!.onChange(fn) : undefined);
      if (onDepsChange) {
        ctx.service('depsSync', async (signal) => {
          const unsub = onDepsChange(() => {
            for (const id of cs.invalidateOnVersionChange()) activity.arm(id);
          });
          await new Promise<void>((resolve) => {
            if (signal.aborted) return resolve();
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          unsub();
        });
      }
      ctx.onForget((id) => {
        cs.forget(id);
        activity.forget(id);
        proxies.get(id)?.close();
        proxies.delete(id);
      });

      ctx.onEnabledChange((enabled) => {
        if (!enabled) work.stop();
      });
      ctx.service('proxy', async (signal) => {
        if (!signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        work.stop();
        for (const p of proxies.values()) p.close();
        proxies.clear();
      });

      // A code-server without VS Code connections or requests for
      // --code-server-idle is released via a per-machine single-shot timer
      // armed only when its last active WS/HTTP ref drops to 0.
      ctx.service('idle code-servers', async (signal) => {
        activity.start(signal, cs.running());
        await new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener('abort', () => r(), { once: true })));
      });

      const prepare = (m: Machine, prep: AbortSignal) => {
        const release = activity.acquire(m.id);
        void cs.ensure(m, prep).then(release, release);
      };

      const api = ctx.route('/api/m/:id');
      api.get('/code/status', (c) => {
        c.header('Cache-Control', 'no-store');
        return c.json(cs.status(c.var.machine));
      });
      api.post('/code/start', (c) => {
        const m = c.var.machine;
        cs.invalidate(m.id);
        prepare(m, work.signal());
        return c.json(cs.status(m), 202);
      });

      // A command from the UI for a VS Code window of the machine; brings
      // code-server up if no VS Code pane was shown yet.
      api.post('/bridge', audited(ctx, 'bridge.command'), async (c) => {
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
        c.set('audit', { cmd: cmd.cmd, folder: t.folder });
        const own = work.signal();
        const signal = both(c.req.raw.signal, own, AbortSignal.timeout(timing.bridgeCommandMs));
        // A failure of the bridge says what failed (no_window, timeout,
        // command_failed); then VS Code turned off, the command's time
        // up, else code-server not there.
        const unavailable = (e: unknown) =>
          e instanceof Fail
            ? e
            : own.aborted
              ? new Fail('plugin_disabled', 503, errorText(e))
              : e instanceof Error && e.name === 'TimeoutError'
                ? new Fail('timeout', 504, errorText(e))
                : new Fail('code_server_unavailable', 503, errorText(e));
        const releaseRef = activity.acquire(m.id);
        try {
          if (!cs.ready(m)) await cs.ensure(m, signal);
          return c.json({ ok: true, window: await bridge.command(m.id, t, cmd, signal) });
        } catch (e) {
          throw unavailable(e);
        } finally {
          releaseRef();
        }
      });

      const code = ctx.route('/m', { kind: 'proxy' });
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
        const own = work.signal();
        const upgrade = (c.req.header('Upgrade') ?? '').toLowerCase() === 'websocket';
        if (!cs.ready(m)) {
          prepare(m, own);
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
    },
  });

  return Object.assign(vscode, {
    async stop(m: Machine, signal: AbortSignal) {
      if (!stop) throw new Fail('unavailable', 503);
      return stop(m, signal);
    },
  });
}

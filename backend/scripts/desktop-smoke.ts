// Packaged stdio boot using the same Rust parent endpoint as Electron.
// May run without Electron, including in a cross-compiled machine image.
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { spawnSync } from 'node:child_process';
import { detectLinuxMusl } from '../shared/native/index.ts';
import { sha256File } from '../shared/host/checksum.ts';
import { archiveMember, bareName, machineKey } from '../kernel/machines/transport/builds.ts';
import { localPlatform } from '../kernel/machines/transport/local.ts';
import { startDial } from '../shared/native/dial.ts';
import type { WorkspaceReport } from '../hosts/desktop/control.ts';
import { muxParent } from '../hosts/desktop/mux.ts';
import { bridgeRequest, channelClient, type RequestHead } from '../shared/proto/hublink/bridge.ts';
import { waitForResult } from '../shared/lib/wait.ts';
import { SLUG, env as brandEnv } from '../shared/lib/brand.ts';

export type DesktopChannel = (path: string, events: Parameters<typeof channelClient>[1]) => ReturnType<typeof channelClient>;
export type DesktopProbe = (
  home: string,
  request: (
    method: string,
    path: string,
    body?: Uint8Array | ReadableStream<Uint8Array>,
    headers?: [string, string][],
    signal?: AbortSignal,
  ) => Promise<Response>,
  signal: AbortSignal,
  channel: DesktopChannel,
  core: {
    pid: number;
    report: (details?: boolean) => Promise<WorkspaceReport>;
    nextReady: (previous: number) => Promise<void>;
    recovery?: { readonly paused?: number; restart(generation: number): void };
  },
) => Promise<void>;

export async function waitForLocal(request: Parameters<DesktopProbe>[1], signal: AbortSignal) {
  for (;;) {
    const res = await request('GET', '/api/machines');
    if (!res.ok) throw Error('machine list returned ' + res.status);
    const machines = (await res.json()) as { id: string; status: string }[];
    if (machines.some((m) => m.id === 'local' && m.status === 'ready')) return;
    await delay(100, undefined, { signal });
  }
}

export async function smokeEnvironment(executable: string, home: string, agentDir?: string) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CACHE_HOME: join(home, 'cache'),
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_STATE_HOME: join(home, 'state'),
  };
  // A test driver may have its own N-API module. A measured child must
  // always resolve the one in its own distribution.
  delete env[brandEnv('NATIVE_ADDON')];
  if (!agentDir && process.platform !== 'win32') {
    const key = machineKey({ ...localPlatform(), libc: detectLinuxMusl() ? 'musl' : 'glibc' });
    copyFileSync(executable, join(home, bareName(key)));
    writeFileSync(join(home, 'SHA256SUMS'), `${await sha256File(executable)}  ${archiveMember(key)}\n`);
  }
  return env;
}

// An offline registration must be visible to the running workspace under
// the same namespace lock, including when child stdio carries private RPC.
function checkPluginSource(core: string, home: string, env: NodeJS.ProcessEnv, stage: 'add' | 'live' | 'remove') {
  const dir = join(home, 'source-check');
  if (stage === 'add') mkdirSync(dir);
  const args = stage === 'live' ? ['sources'] : ['source', stage, dir];
  const result = spawnSync(core, ['plugin', ...args, '--instance', 'dev'], {
    env,
    cwd: home,
    encoding: 'utf8',
    timeout: 30000,
    maxBuffer: 8 << 20,
  });
  if (result.status !== 0) throw Error('plugin ' + stage + ' failed: ' + (result.error?.message ?? result.stderr));
  const { running, sources } = JSON.parse(result.stdout) as { running: boolean; sources: { location: string }[] };
  const present = sources.some((s) => basename(s.location) === basename(dir));
  if (running !== (stage === 'live') || present !== (stage !== 'remove')) throw Error('wrong plugin state during ' + stage);
}

type MachineFixture = (home: string, env: NodeJS.ProcessEnv) => void;

async function smoke(
  executable: string,
  home: string,
  agentDir?: string,
  probe?: DesktopProbe,
  attach = channelClient,
  machines?: MachineFixture,
) {
  const env = await smokeEnvironment(executable, home, agentDir);
  machines?.(home, env);
  if (!probe) checkPluginSource(executable, home, env, 'add');
  const child = startDial({ executable, args: ['desktop'], env, cwd: home, onStderr: (line) => console.error(line) });
  const exit = child.exited();
  let ready = Promise.withResolvers<void>();
  const signal = AbortSignal.timeout(probe ? 120000 : 45000);
  const stop = () => child.close();
  signal.addEventListener('abort', stop, { once: true });
  try {
    let report: PromiseWithResolvers<WorkspaceReport> | undefined;
    let paused: number | undefined;
    const parent = muxParent(child, undefined, {
      onDisconnect() {
        const error = Error('desktop disconnected');
        ready.reject(error);
        report?.reject(error);
      },
    });
    parent.onMessage((m) => {
      if (m.t === 'workspace') report?.resolve(m.report);
      if (m.t === 'workspaceBusy') report?.reject(Error('diagnostics busy'));
      if (m.t === 'workspacePaused') paused = m.generation;
      if (m.t === 'ready') {
        paused = undefined;
        ready.resolve();
      }
      if (m.t === 'failed') ready.reject(Error(m.message));
    });
    const origin = `https://${SLUG}.localhost`;
    parent.send({
      t: 'start',
      start: {
        agentDir: agentDir ?? home,
        instance: 'dev',
        nodeInstance: 'dev',
        localMachineOnly: !machines,
        verifyKey: randomBytes(32).toString('hex'),
        origin,
      },
    });
    await waitForResult(ready.promise, signal);
    const head: RequestHead = { method: 'GET', url: origin + '/api/backend/config', headers: [['host', SLUG + '.localhost']], body: false };
    const port = parent.send({ t: 'request', head }, true)!;
    const reply = await bridgeRequest(port, head, null, signal);
    if (!reply.ok) throw Error('desktop request returned ' + reply.status);
    const config = (await reply.json()) as { client?: string; device_class?: string };
    if (config.client !== 'desktop' || config.device_class !== 'desktop') throw Error('wrong transport identity');
    const request: Parameters<DesktopProbe>[1] = (method, path, body, headers = [], cancel) => {
      const request: RequestHead = {
        method,
        url: origin + path,
        headers: [['host', SLUG + '.localhost'], ['origin', origin], ...headers],
        body: body !== undefined,
      };
      const input =
        body instanceof Uint8Array
          ? new ReadableStream<Uint8Array>({
              start(c) {
                c.enqueue(body);
                c.close();
              },
            })
          : (body ?? null);
      return bridgeRequest(
        parent.send({ t: 'request', head: request }, true)!,
        request,
        input,
        cancel ? AbortSignal.any([signal, cancel]) : signal,
        { browser: !process.versions.bun },
      );
    };
    if (!probe) {
      checkPluginSource(executable, home, env, 'live');
      // A working settings route alone does not exercise the bundled
      // machine archive. Require a real connection before orderly shutdown.
      if (agentDir && process.platform !== 'win32') await waitForLocal(request, signal);
    } else
      await probe(
        home,
        request,
        signal,
        (path, events) => {
          const head = {
            url: origin + path,
            headers: [
              ['host', SLUG + '.localhost'],
              ['origin', origin],
              ['upgrade', 'websocket'],
              ['connection', 'Upgrade'],
            ] as [string, string][],
          };
          return attach(parent.send({ t: 'channel', head }, true)!, events);
        },
        {
          pid: child.pid,
          async report(details = false) {
            if (report) throw Error('concurrent diagnostics request');
            report = Promise.withResolvers<WorkspaceReport>();
            try {
              parent.send({ t: 'workspace', details });
              return await waitForResult(report.promise, signal);
            } finally {
              report = undefined;
            }
          },
          nextReady() {
            ready = Promise.withResolvers<void>();
            return waitForResult(ready.promise, signal);
          },
          recovery: {
            get paused() {
              return paused;
            },
            restart(generation) {
              parent.send({ t: 'restartWorkspace', generation });
            },
          },
        },
      );
    parent.send({ t: 'stop' });
    const status = await exit;
    if (status !== 0) throw Error('desktop exited with status ' + status);
    if (!probe) checkPluginSource(executable, home, env, 'remove');
  } finally {
    signal.removeEventListener('abort', stop);
    child.close();
    await exit;
    if (process.platform !== 'win32') {
      const result = spawnSync(executable, ['node', 'stop', '--terminal-core', '--instance', 'dev'], { env, cwd: home, timeout: 20000 });
      if (result.status !== 0) throw Error('desktop test cleanup failed');
    }
  }
}
export async function smokeDesktop(
  core: string,
  agentDir?: string,
  probe?: DesktopProbe,
  attach = channelClient,
  machines?: MachineFixture,
) {
  const home = mkdtempSync(join(tmpdir(), 'hie-stdio-'));
  try {
    await smoke(resolve(core), home, agentDir, probe, attach, machines);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
if (import.meta.main) {
  if (!process.argv[2]) throw Error('pass the packaged core path');
  await smokeDesktop(process.argv[2], process.argv[3]);
}

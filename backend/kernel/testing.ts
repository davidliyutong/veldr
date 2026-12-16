// Helpers of the kernel's and the features' tests, never used by the
// product: an agent in memory (a yamux session over a duplex pair that
// answers hello), settings that hold what a test gives them, the audit
// records, a hub over machines that do not connect, and the walk over a
// hub's routes that checks the guards of those that change state.
import { posix } from 'node:path';
import { duplexPair, type Duplex } from 'node:stream';
import { SLUG } from '#shared/lib/brand.ts';
import { discard } from '#shared/lib/log.ts';
import { waitForResult } from '#shared/lib/wait.ts';
import { Reader } from '#shared/lib/streamio.ts';
import { Op, readLine, writeLine, type Header, type Info, type Reply } from '#shared/proto/agentproto/index.ts';
import type { MuxStream, StreamMux } from '#shared/proto/mux.ts';
import { Session as Yamux } from '#shared/proto/yamux.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import type { DeviceClass } from './access/types.ts';
import type { Change, Store as Settings } from './config/settings/index.ts';
import { createHub, type Hub } from './hub.ts';
import type { FeatureDef } from './feature.ts';
import type { Peer } from './http/env.ts';
import { Guard, type GuardOptions } from './http/guard.ts';
import type { Dialer } from './machines/machine.ts';
import type { Machines } from './machines/manager.ts';
import { closeStream, Session, type AgentStream } from './machines/transport/session.ts';
import { localSpec, memoryAudit, testMachines } from './testingMachines.ts';
export { localSpec, memoryAudit, noDial, sshSpec, testMachines } from './testingMachines.ts';

// Evaluate probes serially. A slow read shares the original timeout
// budget so a pending request cannot turn into a second polling loop.
export async function waitFor(what: string, ok: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`timed out waiting for ${what}`)), timeoutMs);
  try {
    for (;;) {
      controller.signal.throwIfAborted();
      const result = ok();
      if (typeof result === 'boolean' ? result : await waitForResult(result, controller.signal)) return;
      await sleep(5);
    }
  } finally {
    clearTimeout(timer);
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Settings whose booleans are the members of values (false when absent);
 * a test changes values to switch features. Only bool is served. */
export function fakeSettings(values: Record<string, boolean> = {}, moved: [from: string, to: string][] = []): Settings {
  const subs = new Set<(changes: Change[]) => void>();
  return {
    // A machine's own values given to the machine that replaces it: recorded.
    moveMachine: (from: string, to: string) => void moved.push([from, to]),
    bool: (key: string) => values[key] ?? false,
    onChange: (fn: (changes: Change[]) => void) => {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    set: (key: string, machine: string, value: boolean) => {
      if (values[key] === value) return;
      values[key] = value;
      for (const fn of subs) fn([{ key, machine }]);
    },
  } as unknown as Settings;
}

// Local file guards resolve these paths on disk. A temporary home avoids
// macOS's automounted /home. Windows hubs use POSIX paths for remote nodes.
const testHome = process.platform === 'win32' ? '/tmp/fake-agent-home' : tempDir('fake-agent-home-');

export const TEST_INFO: Info = {
  version: 'test',
  os: 'linux',
  arch: 'amd64',
  hostname: 'box',
  home: testHome,
  user: 'u',
  data_dir: posix.join(testHome, '.local/share/x'),
  run_dir: '/run/user/1000/x',
  upload_dir: posix.join(testHome, 'Uploads'),
};

export interface FakeAgentOptions {
  info?: Info;
  lost?: () => void;
  /** The ssh session the agent reports in its hello. */
  ssh?: string;
  /** Serves a stream the hub opened, after its header; hello is answered
   * by the agent itself. Without it every other op is refused. */
  serve?: (h: Header, conn: AgentStream) => void | Promise<void>;
}

export interface FakeAgent {
  /** The hub's side: what a dial returns. */
  readonly session: Session;
  /** The headers of the streams the hub opened, in order. */
  readonly headers: Header[];
  /** Opens a stream towards the hub and writes its header, if any. */
  open(h?: Header): Promise<AgentStream>;
  /** Breaks the connection, as a lost one does. */
  kill(): void;
}

function yamuxPair() {
  const [client, peer] = duplexPair();
  return { client, server: new Yamux(peer, false), kill: () => peer.destroy() };
}

/** Both transports serve the same agent protocol. */
export function fakeAgent(
  o: FakeAgentOptions = {},
  pair: { client: Duplex | StreamMux; server: StreamMux; kill: () => void } = yamuxPair(),
): FakeAgent {
  const session = new Session(pair.client, undefined, o.lost);
  const headers: Header[] = [];
  const serve = async (st: MuxStream) => {
    const reader = new Reader(st);
    let h: Header;
    try {
      h = await readLine<Header>(reader);
    } catch {
      closeStream(st);
      return;
    }
    headers.push(h);
    if (h.op === Op.Hello) {
      await writeLine(st, { ok: true, info: o.info ?? TEST_INFO, ...(o.ssh ? { ssh: o.ssh } : {}) } satisfies Reply).catch(() => {});
    } else if (o.serve) {
      try {
        await o.serve(h, { stream: st, reader });
      } catch {
        closeStream(st);
      }
      return;
    } else {
      await writeLine(st, { ok: false, error: 'unsupported' } satisfies Reply).catch(() => {});
    }
    reader.release();
    closeStream(st);
  };
  void (async () => {
    for (;;) {
      const st = await pair.server.accept().catch(() => null);
      if (!st) return;
      void serve(st);
    }
  })();
  return {
    session,
    headers,
    async open(h) {
      const stream = await pair.server.open();
      if (h) await writeLine(stream, h);
      return { stream, reader: new Reader(stream) };
    },
    kill: pair.kill,
  };
}

/** A Dialer whose every dial reaches a new fake agent (platform
 * "test/test"); agents lists them, one per dial. */
export function agentDialer(o: FakeAgentOptions = {}): Dialer & { agents: FakeAgent[] } {
  const agents: FakeAgent[] = [];
  const dial: Dialer = async () => {
    const agent = fakeAgent(o);
    agents.push(agent);
    return { session: agent.session, platform: 'test/test' };
  };
  return Object.assign(dial, { agents });
}

/** Runs something with a run(signal) until the returned stop is awaited. */
export function running(r: { run(signal: AbortSignal): Promise<void> }): () => Promise<void> {
  const ac = new AbortController();
  const done = r.run(ac.signal);
  return async () => {
    ac.abort();
    await done;
  };
}

export interface TestHubOptions {
  features: readonly FeatureDef[];
  machines?: Machines;
  guard?: GuardOptions;
  /** Opt in to real feature stores beside an isolated settings file. */
  storage?: { hubId: string; settingsPath: string };
  /** The booleans of the settings (fakeSettings). */
  settings?: Record<string, boolean>;
}

/** The Host and Origin of a remote desktop window's requests over hublink
 * in the tests (`https://<slug>.localhost`): the origin the guard lets a
 * paired session use besides the hub's allowed ones. */
export const TEST_HOST = `${SLUG}.localhost`;
export const TEST_ORIGIN = `https://${TEST_HOST}`;

/** How a test request reaches the hub: by default as a paired device over an
 * authenticated hublink session (deviceId and address;
 * never on the hub's host), or, with desktop, as the desktop app's built-in
 * hub window (in process, on the hub's host). */
export interface RequestOptions {
  body?: string;
  origin?: string;
  /** The Host header (TEST_HOST). */
  host?: string;
  /** The peer's address (127.0.0.1; none for desktop). */
  remote?: string;
  /** Authenticated peer user (paired hublink session). */
  user?: string;
  /** The paired device of the hublink session (test-device). */
  deviceId?: string;
  /** The paired device's class (desktop). */
  deviceClass?: DeviceClass;
  desktop?: boolean;
  headers?: Record<string, string>;
  upgrade?: Peer['upgrade'];
}

/** The Peer a test request comes from (RequestOptions). */
export function testPeer(r: RequestOptions = {}): Peer {
  if (r.desktop) return { desktop: true, upgrade: r.upgrade };
  return {
    remote: r.remote ?? '127.0.0.1',
    desktop: false,
    deviceId: r.deviceId ?? 'test-device',
    user: r.user,
    ...(r.deviceClass ? { deviceClass: r.deviceClass } : {}),
    upgrade: r.upgrade,
  };
}

export interface TestHub {
  readonly hub: Hub;
  readonly settings: Record<string, boolean>;
  readonly audit: ReturnType<typeof memoryAudit>;
  /** Sends a request to the hub. */
  request(method: string, path: string, o?: RequestOptions): Promise<Response>;
}

export function testHub(o: TestHubOptions): TestHub & {
  setSetting(key: string, value: boolean): void;
  /** The machines whose own settings moved to another id, as [from, to]. */
  moved: [from: string, to: string][];
} {
  const audit = memoryAudit();
  const settings = o.settings ?? {};
  const moved: [string, string][] = [];
  const store = fakeSettings(settings, moved);
  if (o.storage) Object.assign(store, { path: o.storage.settingsPath });
  const hub = createHub({
    guard: new Guard(o.guard),
    audit: audit.audit,
    logger: discard,
    machines: o.machines ?? testMachines([localSpec()]),
    settings: store,
    hubId: o.storage?.hubId,
    features: o.features,
  });
  return {
    hub,
    settings,
    audit,
    moved,
    setSetting: (key, value) => store.set(key, '', value),
    request(method, path, r = {}) {
      const host = r.host ?? TEST_HOST;
      const headers = new Headers(r.headers);
      headers.set('Host', host);
      if (r.origin) headers.set('Origin', r.origin);
      const req = new Request(`https://${host}${path}`, { method, headers, body: r.body });
      return hub.fetch(req, testPeer(r));
    },
  };
}

/** The routes of a hub that change state, as "METHOD path": every route
 * whose method is not GET or HEAD, and the GETs writableGET names (they
 * start something, or hand out what only a client that may change things
 * needs). The guard of every request (ALL /*) is not one. */
export function mutatingRoutes(hub: Hub, writableGET: readonly string[] = []): string[] {
  const out = new Set<string>();
  for (const r of hub.http.app.routes) {
    if (r.method === 'ALL' && r.path === '/*') continue;
    const key = `${r.method} ${r.path}`;
    if ((r.method !== 'GET' && r.method !== 'HEAD') || writableGET.includes(key)) out.add(key);
  }
  return [...out];
}

/** Cross-origin requests must never reach a state-changing route. */
export async function checkGuarded(
  rw: TestHub,
  o: { machine: string; writableGET?: readonly string[] },
): Promise<{ problems: string[]; checked: string[] }> {
  const problems: string[] = [];
  const fill = (pattern: string) =>
    pattern
      .replace(/:id\b/g, o.machine)
      .replace(/:[A-Za-z_]+/g, 'x')
      .replace(/\*/g, 'x');
  const checked = mutatingRoutes(rw.hub, o.writableGET);
  for (const route of checked) {
    const [m, pattern] = route.split(' ');
    const method = m === 'ALL' ? 'POST' : m;
    const path = fill(pattern);
    const body = method === 'GET' || method === 'HEAD' ? undefined : '{}';
    for (const origin of ['https://evil.example', 'null', 'http://ide.example.com']) {
      const res = await rw.request(method, path, { origin, body });
      const text = await res.text();
      if (res.status !== 403 || !text.includes('origin not allowed')) problems.push(`${route} from ${origin}: ${res.status} ${text}`);
    }
  }
  return { problems, checked };
}

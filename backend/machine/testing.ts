// Helpers of the machine side's tests: a home of their own (short, below
// /tmp: macOS limits unix socket paths to 104 bytes), an agent on it, and
// the hub's side of a session with it (the kernel's Session, so the tests
// speak the wire as the hub does).
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { dirsOf, makeDirs, type Dirs } from '#shared/host/hostdirs.ts';
import { DATA_DIR_NAME, SLUG } from '#shared/lib/brand.ts';
import { discard, type Logger } from '#shared/lib/log.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { Session } from '#kernel/machines/transport/session.ts';
import type { Machine } from '#kernel/machines/machine.ts';
import { Agent } from './agent.ts';
import type { MachineSide } from './feature.ts';
import type { FsCalls } from './fsops.ts';
import type { WatchDir } from './dirwatch.ts';

/** A temporary home directory, removed by its remove(), or else when the
 * test run ends. */
export function tempHome(): { home: string; remove(): void } {
  const home = realpathSync(tempDir('/tmp/hm-'));
  return { home, remove: () => rmSync(home, { recursive: true, force: true, maxRetries: 5 }) };
}

// Each registration has an independent lifetime, even for the same path.
export function fakeWatch() {
  const live = new Set<{ dir: string; fire(name: string | null): void }>();
  let opened = 0;
  const watch: WatchDir = (dir, fire) => {
    opened++;
    const entry = { dir, fire };
    live.add(entry);
    return { close: () => void live.delete(entry) };
  };
  return {
    watch,
    fire(dir: string, name: string | null) {
      for (const entry of [...live]) if (entry.dir === dir) entry.fire(name);
    },
    watching: (dir?: string) => (dir === undefined ? live.size : [...live].filter((entry) => entry.dir === dir).length),
    get opened() {
      return opened;
    },
  };
}

/** Runs f with $HOME set to a temporary home, restored after. */
export async function withHome<T>(f: (home: string) => Promise<T>): Promise<T> {
  const h = tempHome();
  const was = process.env.HOME;
  process.env.HOME = h.home;
  try {
    return await f(h.home);
  } finally {
    process.env.HOME = was;
    h.remove();
  }
}

export interface Rig {
  home: string;
  dirs: Dirs;
  agent: Agent;
  /** The hub's side of a session with the agent. */
  session: Session;
  /** Another session of the same agent (a second hub). */
  connect(client?: string): Session;
  close(): Promise<void>;
}

/** An agent for the default instance on a new home, with a session. */
export async function rig(
  o: {
    features?: MachineSide[];
    logger?: Logger;
    client?: string;
    sshConn?: string;
    fs?: Partial<FsCalls>;
    peerCred?: (c: import('node:net').Socket) => { pid: number; uid: number };
    carryHC?: () => { gz: Buffer; digest: string } | null;
  } = {},
): Promise<Rig> {
  const h = tempHome();
  const dirs = dirsOf(`${h.home}/${DATA_DIR_NAME}`);
  makeDirs(dirs);
  const agent = new Agent({
    instance: '',
    dirs,
    logger: o.logger ?? discard,
    features: o.features ?? [],
    socketWatchMs: 50,
    fs: o.fs,
    peerCred: o.peerCred,
    carryHC: o.carryHC,
  });
  const sessions: Session[] = [];
  const connect = (client = o.client ?? 'hub-1', sshConn = o.sshConn ?? '') => {
    const [a, b] = duplexPair();
    void agent.serve(a, client, sshConn);
    const s = new Session(b, () => b.destroy());
    sessions.push(s);
    return s;
  };
  const session = connect();
  return {
    home: h.home,
    dirs,
    agent,
    session,
    connect,
    async close() {
      try {
        for (const s of sessions) s.close();
        await agent.close();
      } finally {
        h.remove();
      }
    },
  };
}

// Integration tests opt in with HC_TEST_BIN. Both commands must use the
// same isolated home and socket, even if startup only partially succeeded.
export async function herdrRig(bin: string, feature: MachineSide): Promise<Rig> {
  const r = await rig({ features: [feature] });
  const env = {
    HOME: r.home,
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HC_SESSION: `${SLUG}-it`,
    HC_SOCKET: r.agent.hc.socket,
    XDG_STATE_HOME: join(r.home, 's'),
    XDG_CONFIG_HOME: join(r.home, 'c'),
  };
  const server = (action: 'start' | 'stop') => execFileSync(bin, ['server', action, '--json'], { env, stdio: 'pipe', timeout: 45_000 });
  const close = async () => {
    try {
      server('stop');
    } finally {
      await r.close();
    }
  };
  try {
    for (const dir of [env.XDG_STATE_HOME, env.XDG_CONFIG_HOME]) mkdirSync(dir, { mode: 0o700 });
    server('start');
    return { ...r, close };
  } catch (error) {
    await close().catch((cleanup) => {
      throw new AggregateError([error, cleanup], 'test core startup and cleanup failed');
    });
    throw error;
  }
}

/** Waits until cond holds, at most ms. */
export async function until(cond: () => boolean | Promise<boolean>, what = 'the condition', ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A machine of the kernel whose agent is reached through s: the hub's
 * own call and open (#kernel/agent.ts) run a feature's actions through the
 * wire, its params and results checked by the protocol's schemas as the
 * hub checks them. */
export const machineOf = (s: Session): Machine =>
  ({ open: (h: never, o: never) => s.open(h, o), request: (h: never, o: never) => s.request(h, o) }) as unknown as Machine;

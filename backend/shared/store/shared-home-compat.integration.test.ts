// Shared-$HOME compatibility between current host-id-named hub files and a
// real pre-host-id build (commit 7230bbf0, immediately before f8dc7c6b
// switched hub/host files from `<hostname>-<hash>` to stable `<host-id>` with
// legacy adoption and dual hub.lock locking).
//
// Runs real `serve --parent-stdio` hubs and real `node` daemons from a
// temporary detached `git worktree` of 7230bbf0 alongside the current working
// tree on the same isolated temporary `$HOME`. Gated by `INTEGRATION_TESTS=1`
// (or `EXTENDED_TESTS=1`) so standard `make test` skips it cleanly.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { dirsOf } from '#shared/host/hostdirs.ts';
import * as hostid from '#shared/host/hostid.ts';
import { dataDir, SLUG } from '#shared/lib/brand.ts';
import { REPO_ROOT } from '#shared/lib/repo.ts';
import { Reader } from '#shared/lib/streamio.ts';
import { NodeOp, Op, readLine, VERSION, writeLine, type NodeHello, type Reply } from '#shared/proto/agentproto/index.ts';
import { pairDuplex } from '#shared/proto/yamux.ts';
import { Session } from '#kernel/machines/transport/session.ts';

/** Last commit before f8dc7c6b introduced stable host-id hub file naming. */
const OLD_COMMIT = '7230bbf0';
const HEAD_MAIN = join(REPO_ROOT, 'backend', 'hosts', 'bun', 'main.ts');
const ENV_PREFIX = SLUG.toUpperCase().replaceAll('-', '_') + '_';

interface ReadyLine {
  event: string;
  socket: string;
  hubId: string;
  pubkey: string;
}

interface RunningHub {
  proc: ChildProcess;
  ready: ReadyLine;
  stderr: () => string;
  stop: () => Promise<number | null>;
}

interface RunningNode {
  proc: ChildProcess;
  sock: string;
  stderr: () => string;
  stop: () => Promise<void>;
}

/** Builds a clean isolated environment for a child hub or node so nothing
 * ever touches the user's real instance, sockets or terminals. */
function isolatedEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith(ENV_PREFIX) || k === 'XDG_RUNTIME_DIR' || k === 'SSH_CONNECTION' || k === 'HC_TERMINAL_SOCKET') {
      delete env[k];
    }
  }
  env.HOME = home;
  env.XDG_STATE_HOME = join(home, '.local', 'state');
  env.XDG_CONFIG_HOME = join(home, '.config');
  env.XDG_DATA_HOME = join(home, '.local', 'share');
  return env;
}

function waitExit(p: ChildProcess, timeoutMs = 15_000): Promise<number | null> {
  if (p.exitCode !== null || p.signalCode !== null) return Promise.resolve(p.exitCode);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        p.kill('SIGKILL');
      } catch {
        // already dead
      }
      resolve(p.exitCode);
    }, timeoutMs);
    p.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

async function waitForFile(path: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await Bun.sleep(50);
  }
  throw new Error(`timed out waiting for ${path}`);
}

/** Starts a real `serve --parent-stdio` hub process and waits for its JSON ready line. */
async function startHub(mainTs: string, home: string, instance: string): Promise<RunningHub> {
  const proc = spawn(process.execPath, [mainTs, 'serve', '--parent-stdio', '--instance', instance, '--machine', 'none'], {
    env: isolatedEnv(home),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let err = '';
  proc.stderr!.setEncoding('utf8').on('data', (c: string) => {
    err = (err + c).slice(-8192);
  });
  let out = '';
  const ready = await new Promise<ReadyLine>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`hub ready timeout (${mainTs})\nstderr:\n${err}`)), 25_000);
    proc.stdout!.setEncoding('utf8').on('data', (c: string) => {
      out += c;
      const nl = out.indexOf('\n');
      if (nl < 0) return;
      const line = out.slice(0, nl).trim();
      try {
        const parsed = JSON.parse(line) as ReadyLine;
        if (parsed.event === 'ready') {
          clearTimeout(timer);
          resolve(parsed);
        }
      } catch {
        // keep reading until JSON ready line
      }
    });
    proc.once('exit', (code, sig) => {
      clearTimeout(timer);
      reject(new Error(`hub exited early (code=${code}, sig=${sig})\nstderr:\n${err}`));
    });
  });
  let stopped = false;
  return {
    proc,
    ready,
    stderr: () => err,
    stop: async () => {
      if (stopped) return proc.exitCode;
      stopped = true;
      proc.stdin!.end();
      const code = await waitExit(proc, 10_000);
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill('SIGTERM');
        return waitExit(proc, 5_000);
      }
      return code;
    },
  };
}

interface HubFailure {
  code: number | null;
  stderr: string;
}

interface ConnectedNode {
  session: Session;
  nodeVersion: string;
}

/** Spawns a hub expected to fail on startup (e.g. HubLocked) and returns exit code + stderr. */
async function expectHubFail(mainTs: string, home: string, instance: string): Promise<HubFailure> {
  const proc = spawn(process.execPath, [mainTs, 'serve', '--parent-stdio', '--instance', instance, '--machine', 'none'], {
    env: isolatedEnv(home),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let err = '';
  proc.stderr!.setEncoding('utf8').on('data', (c: string) => {
    err = (err + c).slice(-8192);
  });
  const code = await waitExit(proc, 15_000);
  if (proc.exitCode === null && proc.signalCode === null) {
    proc.stdin!.end();
    proc.kill('SIGKILL');
    await waitExit(proc, 5_000);
  }
  return { code, stderr: err };
}

/** Starts a real `node --instance <inst>` daemon and waits for its unix socket. */
async function startNode(mainTs: string, home: string, instance: string): Promise<RunningNode> {
  const base = join(home, dataDir(instance));
  const sock = join(dirsOf(base).run, 'node.sock');
  const proc = spawn(process.execPath, [mainTs, 'node', '--instance', instance], {
    env: isolatedEnv(home),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = '';
  proc.stderr!.setEncoding('utf8').on('data', (c: string) => {
    err = (err + c).slice(-8192);
  });
  let earlyExit: string | null = null;
  proc.once('exit', (code, sig) => {
    earlyExit = `node exited early (code=${code}, sig=${sig})\nstderr:\n${err}`;
  });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (earlyExit) throw new Error(earlyExit);
    if (existsSync(sock)) break;
    await Bun.sleep(50);
  }
  if (!existsSync(sock)) {
    proc.kill('SIGKILL');
    await waitExit(proc, 5_000);
    throw new Error(`node did not bind ${sock}\nstderr:\n${err}`);
  }
  let stopped = false;
  return {
    proc,
    sock,
    stderr: () => err,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      try {
        execFileSync(process.execPath, [mainTs, 'node', 'stop', '--instance', instance], {
          env: isolatedEnv(home),
          stdio: 'pipe',
          timeout: 10_000,
        });
      } catch {
        // fall back to signal below
      }
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill('SIGTERM');
        await waitExit(proc, 8_000);
      } else {
        await waitExit(proc, 2_000);
      }
    },
  };
}

/** Connects a real yamux agent Session to a running node's unix socket. */
async function connectNodeSession(sock: string): Promise<ConnectedNode> {
  const hello: NodeHello = {
    op: NodeOp.Serve,
    node: { build: 'compat-client', version: VERSION, exe_time: 0, pid: process.pid },
    client: `compat-${randomBytes(4).toString('hex')}`,
  };
  const { conn, nodeVersion } = await new Promise<{ conn: Socket; nodeVersion: string }>((resolve, reject) => {
    const c = connect(sock);
    const timer = setTimeout(() => c.destroy(new Error('node hello timed out')), 10_000);
    c.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    c.once('connect', async () => {
      try {
        await writeLine(c, hello);
        const r = new Reader(c);
        const rep = await readLine<Reply>(r);
        clearTimeout(timer);
        if (!rep.ok) {
          c.destroy();
          return reject(new Error(`node rejected hello: ${rep.error ?? ''}`));
        }
        const rest = r.release();
        c.removeAllListeners('error');
        resolve({ conn: rest === c ? c : (pairDuplex(rest, c) as Socket), nodeVersion: rep.node?.version ?? '' });
      } catch (e) {
        clearTimeout(timer);
        c.destroy();
        reject(e);
      }
    });
  });
  return { session: new Session(conn, () => conn.destroy()), nodeVersion };
}

/** Seeds a minimal Claude usage log so the node's usage scan opens and writes
 * to its per-host `machine-<host>.db` SQLite database. */
function seedUsageSample(home: string): void {
  const dir = join(home, '.claude', 'projects', '-work');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'sample.jsonl'),
    JSON.stringify({
      type: 'assistant',
      timestamp: new Date().toISOString(),
      cwd: '/work',
      message: { role: 'assistant', id: 'msg_compat', model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 20 } },
    }) + '\n',
  );
}

/** Triggers a real `usage.cost` action on the connected node so it opens and
 * persists into `machine-<host>.db`. */
async function triggerMachineDbWrite(session: Session): Promise<void> {
  const rep = await session.request(
    { op: Op.Plugin, plugin: 'usage', action: 'cost', params: { since: 0, providers: ['claude'] } },
    { timeoutMs: 15_000 },
  );
  expect(rep.ok).toBe(true);
}

function hasCommit(rev: string): boolean {
  try {
    execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', '--verify', '--quiet', `${rev}^{commit}`], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(process.platform === 'win32' || (!process.env.INTEGRATION_TESTS && !process.env.EXTENDED_TESTS))(
  'shared $HOME host-id hub files and old-version node compatibility',
  () => {
    let wtParent = '';
    let oldWorktree = '';
    let oldMain = '';
    let commitPresent = false;
    const tempHomes: string[] = [];

    const makeHome = () => {
      const h = mkdtempSync(join('/tmp', 'shc-h-'));
      tempHomes.push(h);
      return h;
    };

    const uniqueInstance = () => `compat-${randomBytes(3).toString('hex')}`;

    beforeAll(() => {
      commitPresent = hasCommit(OLD_COMMIT);
      if (!commitPresent) return;
      wtParent = mkdtempSync(join('/tmp', 'shc-wt-'));
      oldWorktree = join(wtParent, 'old');
      execFileSync('git', ['-C', REPO_ROOT, 'worktree', 'add', '--detach', oldWorktree, OLD_COMMIT], { stdio: 'pipe' });
      const backendNM = join(REPO_ROOT, 'backend', 'node_modules');
      if (existsSync(backendNM)) symlinkSync(backendNM, join(oldWorktree, 'backend', 'node_modules'));
      const rootNM = join(REPO_ROOT, 'node_modules');
      if (existsSync(rootNM)) symlinkSync(rootNM, join(oldWorktree, 'node_modules'));
      oldMain = join(oldWorktree, 'backend', 'hosts', 'bun', 'main.ts');
    }, 60_000);

    afterAll(() => {
      for (const h of tempHomes) rmSync(h, { recursive: true, force: true });
      if (oldWorktree) {
        try {
          execFileSync('git', ['-C', REPO_ROOT, 'worktree', 'remove', '--force', oldWorktree], { stdio: 'pipe' });
        } catch {
          // pruned below
        }
      }
      if (wtParent) rmSync(wtParent, { recursive: true, force: true });
      try {
        execFileSync('git', ['-C', REPO_ROOT, 'worktree', 'prune'], { stdio: 'pipe' });
      } catch {
        // best effort
      }
    }, 30_000);

    test('old-version node started first coexists cleanly with current-build hub on shared $HOME', async () => {
      if (!commitPresent) return;
      const home = makeHome();
      const instance = uniqueInstance();
      const base = join(home, dataDir(instance));
      let oldNode: RunningNode | undefined;
      let hub: RunningHub | undefined;
      let session: Session | undefined;
      try {
        seedUsageSample(home);
        oldNode = await startNode(oldMain, home, instance);
        const connected = await connectNodeSession(oldNode.sock);
        session = connected.session;
        const hello1 = await session.request({ op: Op.Hello }, { timeoutMs: 10_000 });
        expect(hello1.ok).toBe(true);
        await triggerMachineDbWrite(session);

        // Old node creates legacy hostname-key host dir and machine DB.
        const oldHostDir = join(base, 'hosts', hostid.key());
        const oldMachineDb = join(base, `machine-${hostid.key()}.db`);
        await waitForFile(oldMachineDb, 10_000);
        expect(existsSync(oldHostDir)).toBe(true);
        expect(existsSync(oldMachineDb)).toBe(true);

        // Start current-build hub sharing the exact same $HOME and instance.
        hub = await startHub(HEAD_MAIN, home, instance);
        expect(hub.ready.hubId).toBeTruthy();
        expect(hub.ready.socket).toBeTruthy();
        expect(lstatSync(hub.ready.socket).isSocket()).toBe(true);
        expect(lstatSync(oldNode.sock).isSocket()).toBe(true);

        // Current hub creates host-id-named hub DB while old node's legacy
        // machine DB and socket continue serving without conflict.
        const newHubDb = join(base, `hub-${hostid.fileKey()}.db`);
        expect(existsSync(newHubDb)).toBe(true);
        expect(existsSync(oldMachineDb)).toBe(true);
        const hello2 = await session.request({ op: Op.Hello }, { timeoutMs: 10_000 });
        expect(hello2.ok).toBe(true);
        expect(hub.proc.exitCode).toBeNull();
        expect(oldNode.proc.exitCode).toBeNull();
      } finally {
        session?.close();
        if (hub) expect(await hub.stop()).toBe(0);
        if (oldNode) await oldNode.stop();
      }
    }, 60_000);

    test('current-build hub started first coexists cleanly with old-version node and keeps identity across restart', async () => {
      if (!commitPresent) return;
      const home = makeHome();
      const instance = uniqueInstance();
      const base = join(home, dataDir(instance));
      let hub1: RunningHub | undefined;
      let hub2: RunningHub | undefined;
      let oldNode: RunningNode | undefined;
      let session: Session | undefined;
      try {
        hub1 = await startHub(HEAD_MAIN, home, instance);
        const firstHubId = hub1.ready.hubId;
        const firstPubkey = hub1.ready.pubkey;
        const newHubDb = join(base, `hub-${hostid.fileKey()}.db`);
        expect(existsSync(newHubDb)).toBe(true);

        // Start old-version node alongside the running current-build hub.
        seedUsageSample(home);
        oldNode = await startNode(oldMain, home, instance);
        const connected = await connectNodeSession(oldNode.sock);
        session = connected.session;
        expect((await session.request({ op: Op.Hello }, { timeoutMs: 10_000 })).ok).toBe(true);
        await triggerMachineDbWrite(session);

        const oldMachineDb = join(base, `machine-${hostid.key()}.db`);
        await waitForFile(oldMachineDb, 10_000);
        expect(lstatSync(hub1.ready.socket).isSocket()).toBe(true);
        expect(lstatSync(oldNode.sock).isSocket()).toBe(true);
        expect(hub1.proc.exitCode).toBeNull();

        // Restart current-build hub while old-version node stays live:
        // hub identity and host-id DB are preserved with zero conflict.
        expect(await hub1.stop()).toBe(0);
        hub1 = undefined;
        hub2 = await startHub(HEAD_MAIN, home, instance);
        expect(hub2.ready.hubId).toBe(firstHubId);
        expect(hub2.ready.pubkey).toBe(firstPubkey);
        // Verify same identity persisted in host-id hub DB.
        const hubFiles = readdirSync(base).filter((n) => n.startsWith('hub-') && n.endsWith('.db'));
        expect(hubFiles).toEqual([`hub-${hostid.fileKey()}.db`]);
        expect((await session.request({ op: Op.Hello }, { timeoutMs: 10_000 })).ok).toBe(true);
      } finally {
        session?.close();
        if (hub1) await hub1.stop();
        if (hub2) expect(await hub2.stop()).toBe(0);
        if (oldNode) await oldNode.stop();
      }
    }, 60_000);

    test('hub lock prevents concurrent old and new hubs in both start orders, and new hub adopts legacy hub DB after handoff', async () => {
      if (!commitPresent) return;

      // Order A: current-build hub first -> old-version hub must be refused (HubLocked).
      {
        const home = makeHome();
        const instance = uniqueInstance();
        let newHub: RunningHub | undefined;
        try {
          newHub = await startHub(HEAD_MAIN, home, instance);
          const oldAttempt = await expectHubFail(oldMain, home, instance);
          expect(oldAttempt.code).not.toBe(0);
          expect(oldAttempt.stderr).toContain('another hub of this namespace runs on this host');
        } finally {
          if (newHub) expect(await newHub.stop()).toBe(0);
        }
      }

      // Order B: old-version hub first -> current-build hub must be refused (HubLocked);
      // once old hub stops, current-build hub adopts legacy hub-<hostname>-<hash>.db and keeps hubId/pubkey.
      {
        const home = makeHome();
        const instance = uniqueInstance();
        const base = join(home, dataDir(instance));
        let oldHub: RunningHub | undefined;
        let adoptedHub: RunningHub | undefined;
        try {
          oldHub = await startHub(oldMain, home, instance);
          const oldHubId = oldHub.ready.hubId;
          const oldPubkey = oldHub.ready.pubkey;
          const legacyHubDb = `hub-${hostid.key()}.db`;
          expect(existsSync(join(base, legacyHubDb))).toBe(true);

          const newAttempt = await expectHubFail(HEAD_MAIN, home, instance);
          expect(newAttempt.code).not.toBe(0);
          expect(newAttempt.stderr).toContain('another hub of this namespace runs on this host');

          expect(await oldHub.stop()).toBe(0);
          oldHub = undefined;

          adoptedHub = await startHub(HEAD_MAIN, home, instance);
          expect(adoptedHub.ready.hubId).toBe(oldHubId);
          expect(adoptedHub.ready.pubkey).toBe(oldPubkey);
          // Adopted in place: no duplicate hub-<id>.db created beside legacy DB.
          const hubDbs = readdirSync(base).filter((n) => n.startsWith('hub-') && n.endsWith('.db'));
          expect(hubDbs).toEqual([legacyHubDb]);
        } finally {
          if (oldHub) await oldHub.stop();
          if (adoptedHub) expect(await adoptedHub.stop()).toBe(0);
        }
      }
    }, 60_000);
  },
);

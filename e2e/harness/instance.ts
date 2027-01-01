import { settingHeaders } from './settings.ts';
import { isDeepStrictEqual } from 'node:util';
// One isolated headless Hub backend instance for a test, listening ONLY on its
// `client.sock` (no TCP listener, no `--listen`, no `--local-only`): a home of
// its own (home.ts: instance name, settings, environment, nothing of the
// user's) and `--parent-stdio`.
//
// The harness pairs an ephemeral X25519 control identity directly via
// `client.sock` (`socket-owner`) and speaks authenticated Noise IK hublink for
// `api()`, `fetch()`, and `openChannel()` (including `TermClient`).
//
// The hub stops when its stdin closes, also when the test runner dies. The
// local machine's node and terminal core outlive it, so stop() stops them:
// the terminal core first through the instance's own API, then the home's
// remove() (the node with `node stop --instance <name>`, and failing the API
// the terminal core with the instance's own herdr-core executable on the
// instance's own socket).
//
// One hub of a namespace runs on a host (the hub's lock): hubs that share
// a machine's node are other hosts' (docs/architecture.md#product-model).
// A peer (peer()) is such a hub: the namespace's name, a home of its own
// with the first home's ssh setup for its SSH machines (harness/sshd.ts)
// and a copy of its machines file, so both reach those machines' nodes.

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { BASE_SETTINGS, TestHome } from './home';
import {
  generateX25519KeyPair,
  HublinkClient,
  listDevicesOnSocket,
  pairOnSocket,
  revokeDeviceOnSocket,
  type ChannelClient,
  type PairedDeviceInfo,
  type X25519KeyPair,
} from './hublink';
import { paths } from './paths';
import { restartRequest, type PluginsDocument } from '../../packages/hub-contract/src/plugins';
import { waitFor } from './wait';

export interface Machine {
  id: string;
  status: string;
  /** What the machine's node reported in its last hello. */
  info?: { version: string };
  /** Its terminal core, once one answered: which kind. */
  hc?: { state: string; kind?: 'internal' | 'herdr-core'; version?: string };
}

/** The command lines of the instance's node processes. */
export function nodeProcesses(name: string): string[] {
  return execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })
    .split('\n')
    .filter((l) => l.includes(`node --instance ${name}`) && !l.includes(' node dial '));
}

export class Instance {
  /** Shared node namespace (`--node-instance`, where `serve.ts` binds `client.sock`). */
  readonly name: string;
  /** Per-hub `--instance` identifier (differs from `name` for `peer()` hubs). */
  readonly instance: string;
  readonly home: string;
  /** A directory for the test's files (the workspace the tests open). */
  readonly work: string;
  /** First in the hub's PATH: the ssh of SSH machines (harness/sshd.ts). */
  readonly bin: string;
  /** Path to this Hub's Unix domain `client.sock`. */
  socketPath = '';
  /** Backend Hub's persistent DNS-label hubId. */
  hubId = '';
  /** Backend Hub's 64-char hex static X25519 public key. */
  pubkey = '';
  /** Device id of the harness's internal hublink session. */
  harnessDeviceId = '';
  /** The WSS endpoint of a hub started with `--wss-listen` (its ready line). */
  wss?: { url: string; spkiPin: string };
  private readonly h: TestHome;
  private stopped?: Promise<void>;
  private proc?: ChildProcess;
  private client?: HublinkClient;
  private readonly codeServerSeed?: string;
  private log: string[] = [];
  private exited?: Promise<void>;

  /** A hub started again in the instance's home (again()) leaves its
   * node, terminal core and home to the instance. */
  private readonly shares: boolean;
  /** The SSH machines a peer connects (their ids); empty for the others. */
  private readonly only: readonly string[];
  /** More flags of `serve` (`--wss-listen …`). */
  private readonly args: readonly string[];
  /** Explicit `--agent-dir` override (`''` omits `--agent-dir` so hub uses its own executable). */
  private readonly agentDir?: string;
  /** Whether to eagerly start the local terminal core during `Instance.start()`. */
  private readonly startTerminalCore: boolean;
  private startingTc?: Promise<void>;

  private constructor(
    of?: Instance,
    options: {
      settings?: Record<string, unknown>;
      codeServerSeed?: string;
      home?: TestHome;
      only?: readonly string[];
      args?: readonly string[];
      terminalCore?: boolean;
      preseed?: boolean;
      executable?: string;
      agentDir?: string;
    } = {},
  ) {
    this.shares = !!of;
    this.only = options.only ?? [];
    this.args = options.args ?? [];
    this.agentDir = options.agentDir ?? of?.agentDir;
    this.startTerminalCore = options.terminalCore ?? false;
    this.h =
      options.home ?? of?.h ?? new TestHome(options.settings, undefined, { preseed: options.preseed, executable: options.executable });
    this.codeServerSeed = options.codeServerSeed ?? of?.codeServerSeed;
    this.name = this.h.name;
    this.instance = this.h.instance;
    this.home = this.h.dir;
    this.work = this.h.work;
    this.bin = this.h.bin;
  }

  /** Starts a hub of this instance's namespace on another host (a home
   * of its own, its own --instance) that connects the SSH machines this
   * hub added, as stored here, and nothing else: it shares their nodes
   * with this hub. exe is the hub's executable (a newer build's). Its
   * stop() stops it and removes its home. */
  async peer(exe = paths.hub, settings?: Record<string, unknown>): Promise<Instance> {
    const home = new TestHome({ ...this.h.settings, ...settings }, this.name, { executable: exe });
    const data = (h: string) => join(h, `.${paths.slug}-${this.name}`);
    const stored = JSON.parse(readFileSync(join(data(this.home), 'machines.json'), 'utf8')) as { machines: { id: string; kind: string }[] };
    copyFileSync(join(data(this.home), 'machines.json'), join(data(home.dir), 'machines.json'));
    // The first home's ssh setup, its paths made the peer's.
    const ssh = join(this.home, '.ssh');
    mkdirSync(join(home.dir, '.ssh'), { recursive: true, mode: 0o700 });
    for (const f of readdirSync(ssh))
      writeFileSync(join(home.dir, '.ssh', f), readFileSync(join(ssh, f), 'utf8').replaceAll(this.home, home.dir), { mode: 0o600 });
    writeFileSync(join(home.bin, 'ssh'), readFileSync(join(this.bin, 'ssh'), 'utf8').replaceAll(this.home, home.dir), { mode: 0o755 });
    const only = stored.machines.filter((m) => m.kind === 'ssh').map((m) => m.id);
    if (!only.length) throw new Error('a peer reaches the SSH machines of its hub: add one first');
    const inst = new Instance(undefined, { home, only, codeServerSeed: this.codeServerSeed });
    try {
      await inst.launch(exe);
      await waitFor(async () => (await inst.machines()).every((m) => m.status === 'ready'), {
        what: "the peer's machines to connect",
        timeout: 60_000,
      });
    } catch (e) {
      await inst.stop();
      throw e;
    }
    return inst;
  }

  /** Starts a hub again in this instance's home (its namespace on this
   * host): it does not start while this instance's hub runs. Its stop()
   * stops that hub only. */
  async again(): Promise<Instance> {
    const inst = new Instance(this);
    try {
      await inst.launch();
      await waitFor(async () => (await inst.machine()).status === 'ready', { what: 'the local machine to connect', timeout: 20_000 });
    } catch (e) {
      await inst.stop();
      throw e;
    }
    return inst;
  }

  /** Starts a headless hub on a new instance and waits until the local
   * machine is ready (starting the local terminal core lazily on demand unless
   * `terminalCore: true` is passed). */
  static async start(
    options: {
      settings?: Record<string, unknown>;
      codeServerSeed?: string;
      args?: readonly string[];
      prepare?: (instance: Instance) => void;
      executable?: string;
      terminalCore?: boolean;
      preseed?: boolean;
      agentDir?: string;
    } = {},
  ): Promise<Instance> {
    const inst = new Instance(undefined, options);
    try {
      options.prepare?.(inst);
      await inst.launch(options.executable);
      await inst.ready();
    } catch (e) {
      await inst.stop();
      throw e;
    }
    return inst;
  }

  private async launch(exe = paths.hub) {
    // Headless Hub listens strictly on `client.sock` (no TCP listener, no
    // `--listen`, no `--local-only`). `--agent-dir` holds the Linux machine
    // builds that SSH machines receive (scripts/e2e.sh).
    const args = ['--instance', this.h.instance, '--node-instance', this.name, '--parent-stdio'];
    const agentDir = this.agentDir !== undefined ? this.agentDir : paths.agentsOf(exe);
    if (agentDir) args.push('--agent-dir', agentDir);
    if (this.codeServerSeed) args.push('--seed-dir', this.codeServerSeed);
    for (const id of this.only) args.push('--machine', id);
    args.push(...this.args);
    const proc = spawn(exe, args, {
      cwd: this.home,
      env: this.h.env(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc = proc;
    this.exited = new Promise((resolve) => proc.once('exit', () => resolve()));
    createInterface({ input: proc.stderr! }).on('line', (l) => this.log.push(l));
    type Ready = { socket?: string; hubId?: string; pubkey?: string; wss?: { url: string; spkiPin: string } };
    const ready = await new Promise<Ready>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the hub did not get ready:\n' + this.logs())), 20_000);
      createInterface({ input: proc.stdout! }).on('line', (l) => {
        try {
          const m = JSON.parse(l) as Ready & { event?: string };
          if (m.event === 'ready') {
            clearTimeout(timer);
            resolve(m);
          }
        } catch {
          this.log.push(l);
        }
      });
      proc.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`the hub exited (${code}):\n${this.logs()}`));
      });
    });

    // `serve.ts` binds `client.sock` under `nodeInstance` (`this.name`), even for
    // `peer()` hubs whose `--instance` (`this.instance`) differs from `this.name`.
    if (!ready.socket) throw new Error('Hub did not publish a client socket');
    this.socketPath = ready.socket;
    if (ready.hubId) this.hubId = ready.hubId;
    if (ready.pubkey) this.pubkey = ready.pubkey;
    if (ready.wss) this.wss = ready.wss;

    const kp = generateX25519KeyPair();
    const pubHex = Buffer.from(kp.publicKey).toString('hex');
    const paired = await pairOnSocket(this.socketPath, {
      pubkey: pubHex,
      name: 'e2e-harness',
      deviceClass: 'desktop',
    });
    this.hubId = paired.hubId;
    this.pubkey = paired.pubkey;
    this.harnessDeviceId = paired.device.id;
    this.client = await HublinkClient.connect(this.socketPath, {
      keyPair: kp,
      serverPubkeyHex: paired.pubkey,
    });
  }

  private async ready() {
    // The instance's settings were read (home.ts): the keychain stays shut.
    const owners = await Promise.all(
      ['ui', 'backend'].map((owner) => this.api<{ values: Record<string, { value?: unknown }> }>('GET', '/api/' + owner + '/settings')),
    );

    let plugins: PluginsDocument | undefined;
    for (const [k, v] of Object.entries(this.h.settings)) {
      const owner = owners.find(({ values }) => Object.hasOwn(values, k));
      if (!owner && Object.hasOwn(BASE_SETTINGS, k)) {
        // A release build can omit Usage. Still require the keychain safeguards
        // whenever that plugin is installed.
        plugins ??= await this.api<PluginsDocument>('GET', '/api/plugins');
        if (!plugins.plugins.some((p) => p.id === 'usage')) continue;
      }
      const got = owner?.values[k]?.value;
      if (!isDeepStrictEqual(got, v)) throw new Error(`setting ${k} is ${JSON.stringify(got)}, not ${JSON.stringify(v)}`);
    }
    await waitFor(async () => (await this.machine()).status === 'ready', { what: 'the local machine to connect', timeout: 20_000 });
    if (this.startTerminalCore) {
      await this.ensureTerminalCore();
    }
  }

  /** Idempotently starts the local terminal core and waits until it is running. */
  async ensureTerminalCore(): Promise<void> {
    if ((await this.api<{ running: boolean }>('GET', '/api/m/local/hc')).running) return;
    this.startingTc ??= (async () => {
      await this.api('POST', '/api/m/local/hc/start');
      await waitFor(async () => (await this.api<{ running: boolean }>('GET', '/api/m/local/hc')).running, {
        what: 'the terminal core to run',
        timeout: 30_000,
      });
    })().finally(() => {
      this.startingTc = undefined;
    });
    await this.startingTc;
  }

  logs(): string {
    return this.log.slice(-60).join('\n');
  }

  private requireClient(): HublinkClient {
    if (!this.client) throw new Error('hublink client is not connected');
    return this.client;
  }

  async machine(): Promise<Machine> {
    const list = await this.api<Machine[]>('GET', '/api/machines');
    const m = list.find((x) => x.id === 'local');
    if (!m) throw new Error('no local machine');
    return m;
  }

  /** Restart one generation over the same hublink session. */
  async restartPlugins() {
    const plugins = () => this.api<PluginsDocument>('GET', '/api/plugins');
    const before = await plugins();
    const { restart } = await this.api<{ restart: string }>('POST', '/api/plugins/restart', restartRequest(before));
    const after = await waitFor(
      async () => {
        const doc = await plugins();
        return doc.restart?.phase === 'finished' && doc.restart.id === restart ? doc : undefined;
      },
      { what: 'plugins to restart', timeout: 25_000 },
    );
    if (after.bootId !== before.bootId || after.generation !== before.generation + 1 || after.hubRestartRequired)
      throw Error('unexpected plugin restart result: ' + JSON.stringify(after));
    return after;
  }

  /** A request to the hub's API over hublink, its JSON answer; throws on an error status. */
  async api<T = unknown>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<T> {
    return this.requireClient().api<T>(method, path, body, { ...(await settingHeaders(this, method, path)), ...headers });
  }

  /** A request to the hub's API over hublink, its response as it came. */
  async fetch(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Response> {
    return this.requireClient().fetch(method, path, body, { ...(await settingHeaders(this, method, path)), ...headers });
  }

  /** Opens a WebSocket channel over this instance's hublink session (e.g. `/api/v1/term`). */
  openChannel(
    path: string,
    on: { open?(): void; message(data: string | Uint8Array): void; close?(code: number, reason: string): void },
  ): ChannelClient {
    return this.requireClient().openChannel(path, on);
  }

  /** Pairs a device pubkey directly via this Hub's `client.sock` (`socket-owner`). */
  pairDevice(
    pubkeyHex: string,
    name: string,
    opts?: { deviceClass?: 'desktop' | 'mobile' },
  ): Promise<{ hubId: string; pubkey: string; device: PairedDeviceInfo }> {
    return pairOnSocket(this.socketPath, { pubkey: pubkeyHex, name, ...opts });
  }

  /** Lists paired devices via this Hub's `client.sock` (`socket-owner`). */
  listDevices(): Promise<{ hubId: string; pubkey: string; devices: PairedDeviceInfo[] }> {
    return listDevicesOnSocket(this.socketPath);
  }

  /** Revokes a paired device via this Hub's `client.sock` (`socket-owner`). */
  revokeDevice(id: string): Promise<{ revoked: string; disconnected: number }> {
    return revokeDeviceOnSocket(this.socketPath, id);
  }

  /** Opens a new Noise IK hublink client session to this Hub's `client.sock` using `keyPair`. */
  openHublinkClient(keyPair: X25519KeyPair, build = 'e2e'): Promise<HublinkClient> {
    return HublinkClient.connect(this.socketPath, { keyPair, serverPubkeyHex: this.pubkey, build });
  }

  /** The machines of the hub, as GET /api/machines lists them. */
  async machines(): Promise<(Machine & Record<string, unknown>)[]> {
    return this.api('GET', '/api/machines');
  }

  /** Stops the local terminal core, then the hub and the node, and
   * removes the home directory; once, however often it is called. */
  stop(): Promise<void> {
    this.stopped ??= this.stopOnce();
    return this.stopped;
  }

  private async stopOnce() {
    if (this.shares) {
      await this.stopHub(false);
      return;
    }
    await this.stopHub();
    await this.h.remove();
  }

  /** Stops the local terminal core (unless terminalCore is false) and the
   * hub, keeping the home directory (what a test checks after the hub is
   * gone). */
  async stopHub(terminalCore = true) {
    // A peer has no local machine: its terminal core is the first hub's.
    if (terminalCore && !this.only.length && this.client && !this.client.closed && this.proc?.exitCode === null) {
      try {
        await this.api('POST', '/api/m/local/hc/stop');
      } catch {
        // stopped below with its own executable
      }
    }
    if (this.client) {
      this.client.close('stopHub');
      this.client = undefined;
    }
    if (this.proc && this.proc.exitCode === null) {
      this.proc.stdin?.end();
      const killed = await Promise.race([this.exited!.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 10_000))]);
      if (!killed) {
        this.proc.kill('SIGKILL');
        await this.exited;
      }
    }
  }
}

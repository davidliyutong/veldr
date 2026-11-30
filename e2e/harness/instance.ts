// One isolated instance of the hub for a test, run from the command
// line: a home of its own (home.ts: instance name, settings, environment,
// nothing of the user's), a free loopback port and --local-only.
//
// The hub runs with --parent-stdio: it stops when its stdin closes, also
// when the test runner dies. The local machine's node and terminal core
// outlive it, so stop() stops them: the terminal core first through the
// instance's own API, then the home's remove() (the node with `node stop
// --instance <name>`, and failing the API the terminal core with the
// instance's own herdr-core executable on the instance's own socket).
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
import { TestHome } from './home';
import { paths } from './paths';
import { waitFor } from './wait';

export interface Machine {
  id: string;
  status: string;
  /** What the machine's node reported in its last hello. */
  info?: { version: string };
}

/** The command lines of the instance's node processes. */
export function nodeProcesses(name: string): string[] {
  return execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })
    .split('\n')
    .filter((l) => l.includes(`node --instance ${name}`) && !l.includes(' node dial '));
}

export class Instance {
  readonly name: string;
  readonly home: string;
  /** A directory for the test's files (the workspace the tests open). */
  readonly work: string;
  /** First in the hub's PATH: the ssh of SSH machines (harness/sshd.ts). */
  readonly bin: string;
  private readonly h: TestHome;
  private stopped?: Promise<void>;
  baseURL = '';
  private proc?: ChildProcess;
  private readonly codeServerSeed?: string;
  private log: string[] = [];
  private exited?: Promise<void>;

  /** A hub started again in the instance's home (again()) leaves its
   * node, terminal core and home to the instance. */
  private readonly shares: boolean;
  /** The SSH machines a peer connects (their ids); empty for the others. */
  private readonly only: readonly string[];

  private constructor(
    of?: Instance,
    options: { settings?: Record<string, unknown>; codeServerSeed?: string; home?: TestHome; only?: readonly string[] } = {},
  ) {
    this.shares = !!of;
    this.only = options.only ?? [];
    this.h = options.home ?? of?.h ?? new TestHome(options.settings);
    this.codeServerSeed = options.codeServerSeed ?? of?.codeServerSeed;
    this.name = this.h.name;
    this.home = this.h.dir;
    this.work = this.h.work;
    this.bin = this.h.bin;
  }

  /** Starts a hub of this instance's namespace on another host (a home
   * of its own, its own --instance) that connects the SSH machines this
   * hub added, as stored here, and nothing else: it shares their nodes
   * with this hub. exe is the hub's executable (a newer build's). Its
   * stop() stops it and removes its home. */
  async peer(exe = paths.hub): Promise<Instance> {
    const home = new TestHome(this.h.settings, this.name);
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
      await inst.launch(true, exe);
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

  /** Starts a hub on a new instance and waits until its terminal core runs. */
  static async start(options: { settings?: Record<string, unknown>; codeServerSeed?: string } = {}): Promise<Instance> {
    const inst = new Instance(undefined, options);
    try {
      await inst.launch();
      await inst.ready();
    } catch (e) {
      await inst.stop();
      throw e;
    }
    return inst;
  }

  private async launch(stored = false, exe = paths.hub) {
    // --local-only leaves out stored machines only: the SSH machines a
    // test adds while the hub runs connect. --agent-dir holds the Linux
    // machine build they get (scripts/e2e.sh).
    const args = ['--instance', this.h.instance, '--node-instance', this.name, '--listen', '127.0.0.1:0', '--parent-stdio'];
    args.push('--agent-dir', paths.agentsOf(exe));
    if (this.codeServerSeed) args.push('--seed-dir', this.codeServerSeed);
    if (!stored) args.push('--local-only');
    for (const id of this.only) args.push('--machine', id);
    const proc = spawn(exe, args, {
      cwd: this.home,
      env: this.h.env(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc = proc;
    this.exited = new Promise((resolve) => proc.once('exit', () => resolve()));
    createInterface({ input: proc.stderr! }).on('line', (l) => this.log.push(l));
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the hub did not get ready:\n' + this.logs())), 20_000);
      createInterface({ input: proc.stdout! }).on('line', (l) => {
        try {
          const m = JSON.parse(l) as { event?: string; url?: string };
          if (m.event === 'ready' && m.url) {
            clearTimeout(timer);
            resolve(m.url);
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
    this.baseURL = url;
  }

  private async ready() {
    // The instance's settings were read (home.ts): the keychain stays shut.
    const st = await this.api<{ values?: Record<string, { value?: unknown }> }>('GET', '/api/settings');
    for (const [k, v] of Object.entries(this.h.settings)) {
      const got = st.values?.[k]?.value;
      if (got !== v) throw new Error(`setting ${k} is ${JSON.stringify(got)}, not ${JSON.stringify(v)}`);
    }
    await waitFor(async () => (await this.machine()).status === 'ready', { what: 'the local machine to connect', timeout: 20_000 });
    await this.api('POST', '/api/m/local/hc/start');
    await waitFor(async () => (await this.api<{ running: boolean }>('GET', '/api/m/local/hc')).running, {
      what: 'the terminal core to run',
      timeout: 30_000,
    });
  }

  logs(): string {
    return this.log.slice(-60).join('\n');
  }

  async machine(): Promise<Machine> {
    const list = await this.api<Machine[]>('GET', '/api/machines');
    const m = list.find((x) => x.id === 'local');
    if (!m) throw new Error('no local machine');
    return m;
  }

  /** A request to the hub's API, its JSON answer; throws on an error status. */
  async api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetch(method, path, body);
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /** A request to the hub's API, its response as it came. */
  fetch(method: string, path: string, body?: unknown): Promise<Response> {
    return fetch(this.baseURL + path, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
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
    if (terminalCore && !this.only.length && this.baseURL && this.proc?.exitCode === null) {
      try {
        await this.api('POST', '/api/m/local/hc/stop');
      } catch {
        // stopped below with its own executable
      }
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

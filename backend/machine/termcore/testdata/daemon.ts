// Foreground Zig fixture for protocol and holder tests. Production ownership
// and upgrades run through the packaged node in e2e/native.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import type { Dirs } from '#shared/host/hostdirs.ts';
import { Conn } from '#shared/proto/hc/index.ts';
import { termcoreDbPath } from '../store.ts';

interface Options {
  dirs: Pick<Dirs, 'home' | 'base' | 'run'>;
  session: string;
  holderBin: string;
  coreBin: string;
  dbPath?: string;
  daemonArgs?: string[];
}

export class TestDaemon {
  private readonly options: Options;
  readonly dir: string;
  readonly dbPath: string;
  readonly sock: string;
  readonly ptyDir: string;
  readonly execDir: string;
  private readonly conns: Conn[] = [];
  private child?: ChildProcess;
  exited!: Promise<unknown[]>;

  constructor(options: Options) {
    this.options = options;
    const { dirs } = options;
    this.dir = dirs.home;
    this.dbPath = options.dbPath ?? termcoreDbPath(dirs.base);
    this.sock = join(dirs.run, 'hc.sock');
    this.ptyDir = join(dirs.run, 'pty');
    this.execDir = join(dirs.run, 'pty-exec');
  }

  private get dirArgs() {
    return ['--pty-dir', this.ptyDir, '--exec-dir', this.execDir];
  }

  launch() {
    const { dirs, coreBin, holderBin, session, daemonArgs = [] } = this.options;
    mkdirSync(dirs.run, { recursive: true, mode: 0o700 });
    const args = [
      '--sock',
      this.sock,
      '--db',
      this.dbPath,
      '--holder-bin',
      holderBin,
      '--session',
      session,
      '--home',
      this.dir,
      '--version',
      'internal-test',
    ];
    this.child = spawn(coreBin, [...args, ...this.dirArgs, ...daemonArgs], { stdio: 'ignore' });
    this.exited = once(this.child, 'exit');
  }

  get running() {
    return this.child?.exitCode === null && this.child.signalCode === null;
  }

  async start() {
    this.launch();
    (await this.dial()).close();
  }

  async dial(): Promise<Conn> {
    for (const until = Date.now() + 10_000; ; await Bun.sleep(20)) {
      const s = connect(this.sock);
      try {
        await once(s, 'connect');
        const { conn } = await Conn.dial(s, AbortSignal.timeout(5000));
        this.conns.push(conn);
        return conn;
      } catch (e) {
        s.destroy();
        if (Date.now() > until || !this.running) throw e;
      }
    }
  }

  async detach() {
    for (const conn of this.conns.splice(0)) conn.close();
    if (this.running) this.child!.kill('SIGTERM');
    await this.exited;
  }

  async stop() {
    if (this.running) {
      try {
        await (await this.dial()).call('core.stop', {}, { signal: AbortSignal.timeout(5_000) });
        await this.exited;
      } finally {
        await this.detach();
      }
    }
    if (!existsSync(this.sock)) {
      const { code, stderr } = await this.stopAll();
      if (code !== 0) throw Error(stderr);
    }
  }

  async stopAll() {
    const p = spawn(this.options.coreBin, ['--stop-all', ...this.dirArgs], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    p.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    const [code] = await once(p, 'close');
    return { code, stderr };
  }
}

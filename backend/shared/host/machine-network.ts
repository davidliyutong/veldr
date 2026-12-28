import type { ViewerEvent, ViewerAction, ViewerGrant } from './viewer.ts';
import { Duplex } from 'node:stream';
import type { NativeSpliceHandoff, StreamMux, TransportKind } from '../proto/mux.ts';
import { network } from './network.ts';

export interface TransferProgress {
  onProgress?(sent: number): void;
  onSent?(): void;
}
export type MachineEvent =
  | ViewerEvent
  | { op: 'loopback'; listener: number; ticket: number | null; connections: number; idleMs: number }
  | { op: 'listenerFailed'; listener: number }
  | { op: 'progress'; channel: number; sent: number; done: boolean }
  | ({ machine: number } & ({ op: 'diagnostic'; text: string } | { op: 'machineClosed'; status: number; tail: string }));
type DialParams = { addr: string; peerSpkiSha256: string; token: string; timeoutMs: number };
export type DialOptions = {
  identity: string;
  executable: string;
  args: readonly string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  onStderr?: (line: string) => void;
};
export type TryAdoptResult = { status: 'adopted'; machine: number; kind: 'yamux' | 'quic' } | { status: 'none' | 'ambiguous' };
export type MachineCommand =
  | { op: 'attachView'; session: number; stream: number; viewer: number; channel: number; grant: ViewerGrant }
  | { op: 'controlView'; view: number; action: ViewerAction }
  | { op: 'tryAdopt'; identity: string }
  | ({ machine: number } & (
      | { op: 'start'; identity: string; executable: string; args: readonly string[]; env: Record<string, string>; cwd?: string }
      | { op: 'identity' | 'close' | 'open' | 'accept' | 'drain' }
      | ({ op: 'dial'; identity: string } & DialParams)
      | { op: 'ping'; timeoutMs: number }
    ))
  | ({ channel: number } & (
      | { op: 'line'; max: number }
      | { op: 'read'; exact?: number }
      | { op: 'write' | 'finish' | 'reset' }
      | { op: 'upload'; session: number; stream: number; limit: number; declared?: number; leased: boolean }
      | { op: 'download'; session: number; stream: number; length?: number }
      | { op: 'copy'; destination: number; length: number; limit: number }
      | { op: 'forward'; session: number; stream: number }
    ));
export type MachineResponse = number | string | { sent: number; received: number } | TryAdoptResult | null;

type Host = NonNullable<typeof network>;

// There is no pump on an unclaimed channel. Even if a header and its body
// arrive together, the initial RPC reads through the newline only.
export class MachineChannel extends Duplex {
  private readonly owner: Host;
  private readonly channel: number;
  private phase: 'pending' | 'reading' | 'taken' = 'pending';
  private readonly machine: number;
  constructor(owner: Host, channel: number, machine: number) {
    super({ allowHalfOpen: true });
    this.owner = owner;
    this.channel = channel;
    this.machine = machine;
  }
  get serviceChannel() {
    return this.phase !== 'taken' && !this.destroyed ? { id: this.channel, machine: this.machine } : undefined;
  }
  async readControlLine(max: number) {
    const answer = await this.owner.machine({ op: 'line', channel: this.channel, max });
    return Buffer.from(answer.bytes ?? []).toString('utf8');
  }
  _read() {
    if (this.phase === 'taken' || this.destroyed) return;
    this.phase = 'reading';
    void this.owner.machine({ op: 'read', channel: this.channel }).then(
      ({ bytes }) => {
        if (!this.destroyed) this.push(bytes?.length ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null);
      },
      (error) => this.destroy(error),
    );
  }
  _write(data: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
    if (this.phase === 'taken') return done(Error('machine stream already handed off'));
    const write = async () => {
      for (let i = 0; i < data.length; i += 256 << 10)
        await this.owner.machine({ op: 'write', channel: this.channel }, data.subarray(i, i + (256 << 10)));
    };
    void write().then(() => done(), done);
  }
  _final(done: (error?: Error | null) => void) {
    if (this.phase === 'taken') return done();
    void this.owner.machine({ op: 'finish', channel: this.channel }).then(() => done(), done);
  }
  _destroy(err: Error | null, done: (error?: Error | null) => void) {
    if (this.phase !== 'taken') this.owner.releaseChannel(this.channel);
    done(err);
  }
  async copyTo(destination: MachineChannel, length: number, limit: number, opts: TransferProgress & { signal?: AbortSignal }) {
    const src = await this.takeNativeSpliceHandle();
    let dst: NativeSpliceHandoff | undefined;
    try {
      dst = await destination.takeNativeSpliceHandle();
      const { bytes } = await this.owner.copy(src.handle, dst.handle, length, limit, opts);
      return Buffer.from(bytes ?? []).toString('utf8');
    } catch (error) {
      src.abort?.();
      dst?.abort?.();
      destination.destroy();
      throw error;
    }
  }
  async takeNativeSpliceHandle(): Promise<NativeSpliceHandoff> {
    if (this.phase !== 'pending' || this.destroyed || this.writableLength) throw Error('machine stream is busy');
    this.phase = 'taken';
    this.destroy();
    return { owner: 'service', handle: this.channel, abort: () => this.owner.releaseChannel(this.channel) };
  }
}

type AdoptedMachine = {
  machine: number;
  kind: 'yamux' | 'quic';
  identity: string;
  onStderr?: (line: string) => void;
};

export class ServiceMachine implements StreamMux {
  private readonly owner: Host;
  private readonly machine: number;
  private readonly started: Promise<{ spkiSha256: string }>;
  private readonly closedGate = Promise.withResolvers<number>();
  private readonly listeners = new Set<() => void>();
  private tail = '';
  closed = false;
  readonly kind: TransportKind;
  readonly ping?: (timeoutMs?: number) => Promise<number>;

  readonly identity: string;
  static adopted(owner: Host, adopted: AdoptedMachine): ServiceMachine {
    return new ServiceMachine(owner, undefined, adopted.identity, adopted);
  }
  constructor(owner: Host, options?: DialOptions, identity = '', adopted?: AdoptedMachine) {
    this.identity = adopted?.identity ?? options?.identity ?? identity;
    this.owner = owner;
    this.kind = adopted?.kind ?? (options ? 'yamux' : 'quic');
    const onStderr = adopted?.onStderr ?? options?.onStderr;
    this.machine = owner.registerMachine((event) => {
      if (event.op === 'diagnostic') onStderr?.(event.text);
      else {
        this.tail = event.tail;
        this.finish(event.status);
      }
    }, adopted?.machine);
    if (this.kind === 'yamux') {
      this.ping = async (timeoutMs = 30000) => {
        await this.started;
        return (await owner.machine({ op: 'ping', machine: this.machine, timeoutMs })).value as number;
      };
    }
    this.started = adopted ? Promise.resolve({ spkiSha256: '' }) : this.prepare(options);
    void this.started.catch((error) => {
      this.tail = String(error);
      this.finish(-1);
    });
  }
  private async prepare(options?: DialOptions) {
    const machine = this.machine;
    if (!options) {
      const result = await this.owner.machine({ op: 'identity', machine });
      return { spkiSha256: result.value as string };
    }
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(options.env ?? process.env)) if (value !== undefined) env[key] = value;
    await this.owner.machine({
      op: 'start',
      machine,
      identity: this.identity,
      executable: options.executable,
      args: options.args,
      cwd: options.cwd,
      env,
    });
    return { spkiSha256: '' };
  }
  start() {
    return this.started;
  }
  async dial(options: DialParams) {
    await this.started;
    if (this.closed) throw Error('machine closed');
    await this.owner.machine({ op: 'dial', machine: this.machine, identity: this.identity, ...options });
  }
  private async channel(op: 'open' | 'accept') {
    await this.started;
    if (this.closed) throw Error('machine closed');
    const id = (await this.owner.machine({ op, machine: this.machine })).value as number;
    if (this.closed) {
      this.owner.releaseChannel(id);
      throw Error('machine closed');
    }
    return new MachineChannel(this.owner, id, this.machine);
  }
  open() {
    return this.channel('open');
  }
  accept() {
    return this.channel('accept');
  }
  stderrTail() {
    return this.tail;
  }
  exited() {
    return this.closedGate.promise;
  }
  private finish(code: number) {
    this.owner.forgetMachine(this.machine);
    this.closedGate.resolve(code);
    if (this.closed) return;
    this.closed = true;
    for (const fn of this.listeners) fn();
    this.listeners.clear();
  }
  onClose(fn: () => void) {
    if (this.closed) queueMicrotask(fn);
    else this.listeners.add(fn);
  }
  markDraining() {
    if (this.closed) return;
    this.owner.drainMachine(this.machine);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.listeners.clear();
    void this.owner
      .machine({ op: 'close', machine: this.machine })
      .then(() => {
        if (this.kind === 'quic') this.finish(0);
      })
      .catch(() => this.finish(-1));
  }
}

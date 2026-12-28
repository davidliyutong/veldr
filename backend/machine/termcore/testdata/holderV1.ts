// Minimal test-only `native/veldr-holder/protocol.h` v1 wire helper used to
// verify Zig `veldr-holder` wire compatibility and rollback safety (an older
// Generation-2 TS node speaking protocol.h v1 can adopt or stop Zig veldr-holder).
import { spawn } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import { lstatSync, mkdirSync } from 'node:fs';
import { readFile, rm, unlink } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';
import { posix } from 'node:path';
import { peerCred, socketFd } from '../../sys/proc.ts';

export const PTY_HOLDER_PROTO_VERSION = 1;
export const PTY_HOLDER_MAX_PAYLOAD = 1 << 20;

export const PtyMsgKind = {
  Input: 0x01,
  Resize: 0x02,
  Signal: 0x03,
  Replay: 0x04,
  Status: 0x05,
  Stop: 0x06,
  Display: 0x07,
  Hello: 0x81,
  Data: 0x82,
  Exited: 0x83,
  ReplayEnd: 0x84,
  Checkpoint: 0x85,
  Grid: 0x86,
} as const;

export interface PtyHolderInfo {
  v: number;
  snapshot?: boolean;
  pid: number;
  pgid: number;
  cols: number;
  rows: number;
  exited: boolean;
  exit_code: number;
  signal: number;
  ring_start_seq: bigint;
  ring_end_seq: bigint;
}

export interface PtyExit {
  exit_code: number;
  signal: number;
}

export class PtyHolderStartupError extends Error {
  readonly stage: string;
  readonly errno?: string;
  readonly errnum?: number;
  readonly code?: string;
  constructor(stage: string, msg: string, errno?: string, errnum?: number) {
    super(stage ? `veldr-holder (${stage}): ${msg}` : `veldr-holder: ${msg}`);
    this.stage = stage;
    this.errno = errno;
    this.errnum = errnum;
    this.code = errno;
  }
}

export function encodeFrame(kind: number, payload?: Buffer | Uint8Array): Buffer {
  const len = payload ? payload.byteLength : 0;
  const buf = Buffer.allocUnsafe(5 + len);
  buf[0] = kind;
  buf.writeUInt32BE(len, 1);
  if (payload && len > 0) Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(buf, 5);
  return buf;
}

export function exitRecordPath(sockPath: string): string {
  return (sockPath.endsWith('.sock') ? sockPath.slice(0, -5) : sockPath) + '.exit';
}

export function exitReservationPath(sockPath: string): string {
  return (sockPath.endsWith('.sock') ? sockPath.slice(0, -5) : sockPath) + '.exitres';
}

export async function readExitRecord(sockPath: string): Promise<{ exit_code: number; signal: number; pid: number } | null> {
  try {
    const text = (await readFile(exitRecordPath(sockPath), 'utf8')).trim();
    const parts = text.split(/\s+/);
    if (parts.length !== 3) return null;
    const exit_code = Number(parts[0]);
    const signal = Number(parts[1]);
    const pid = Number(parts[2]);
    if (!Number.isInteger(exit_code) || !Number.isInteger(signal) || !Number.isInteger(pid) || pid <= 0) return null;
    return { exit_code, signal, pid };
  } catch {
    return null;
  }
}

function parseHello(payload: Buffer): PtyHolderInfo {
  const raw = JSON.parse(payload.toString('utf8')) as Record<string, unknown>;
  if (raw.v !== PTY_HOLDER_PROTO_VERSION) throw new Error(`veldr-holder: unsupported protocol version ${raw.v}`);
  return {
    v: Number(raw.v),
    snapshot: Boolean(raw.snapshot),
    pid: Number(raw.pid),
    pgid: Number(raw.pgid),
    cols: Number(raw.cols),
    rows: Number(raw.rows),
    exited: Boolean(raw.exited),
    exit_code: Number(raw.exit_code),
    signal: Number(raw.signal),
    ring_start_seq: BigInt(String(raw.ring_start_seq ?? 0)),
    ring_end_seq: BigInt(String(raw.ring_end_seq ?? 0)),
  };
}

export class HolderV1Client {
  readonly sockPath: string;
  readonly holderPid?: number;
  info: PtyHolderInfo;
  private readonly socket: Socket;
  private buf: Buffer;
  private _closed = false;
  private dataCbs: Array<(chunk: Uint8Array, seq: bigint) => void> = [];
  private exitCbs: Array<(exit: PtyExit) => void> = [];
  private closeCbs: Array<() => void> = [];
  private statusWaiters: Array<(info: PtyHolderInfo) => void> = [];
  private replayWaiters: Array<(seq: bigint) => void> = [];

  constructor(sockPath: string, socket: Socket, info: PtyHolderInfo, rest: Buffer, holderPid?: number) {
    this.sockPath = sockPath;
    this.socket = socket;
    this.info = info;
    this.buf = rest;
    this.holderPid = holderPid;
    socket.on('data', (chunk: Buffer) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
      this.drain();
    });
    socket.on('close', () => {
      this._closed = true;
      for (const cb of this.closeCbs.splice(0)) cb();
    });
    socket.on('error', () => {});
    if (this.buf.length) this.drain();
  }

  get closed(): boolean {
    return this._closed;
  }

  onData(cb: (chunk: Uint8Array, seq: bigint) => void): void {
    this.dataCbs.push(cb);
  }
  onExit(cb: (exit: PtyExit) => void): void {
    this.exitCbs.push(cb);
  }
  onClose(cb: () => void): void {
    if (this._closed) cb();
    else this.closeCbs.push(cb);
  }

  private drain(): void {
    while (this.buf.length >= 5) {
      const kind = this.buf[0]!;
      const len = this.buf.readUInt32BE(1);
      if (this.buf.length < 5 + len) break;
      const payload = this.buf.subarray(5, 5 + len);
      this.buf = this.buf.subarray(5 + len);
      if (kind === PtyMsgKind.Hello) {
        this.info = parseHello(payload);
        this.statusWaiters.shift()?.(this.info);
      } else if (kind === PtyMsgKind.Data && payload.length >= 8) {
        const seq = payload.readBigUInt64BE(0);
        const bytes = payload.subarray(8);
        for (const cb of this.dataCbs) cb(bytes, seq);
      } else if (kind === PtyMsgKind.Exited) {
        const ex = JSON.parse(payload.toString('utf8')) as PtyExit;
        this.info.exited = true;
        this.info.exit_code = ex.exit_code;
        this.info.signal = ex.signal;
        for (const cb of this.exitCbs) cb(ex);
      } else if (kind === PtyMsgKind.ReplayEnd && payload.length === 8) {
        const end = payload.readBigUInt64BE(0);
        this.replayWaiters.shift()?.(end);
      }
    }
  }

  async write(data: string | Uint8Array): Promise<void> {
    const raw = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
    await new Promise<void>((res, rej) => this.socket.write(encodeFrame(PtyMsgKind.Input, raw), (e) => (e ? rej(e) : res())));
  }

  async resize(cols: number, rows: number): Promise<void> {
    const p = Buffer.allocUnsafe(4);
    p.writeUInt16BE(cols, 0);
    p.writeUInt16BE(rows, 2);
    await new Promise<void>((res, rej) => this.socket.write(encodeFrame(PtyMsgKind.Resize, p), (e) => (e ? rej(e) : res())));
  }

  async signal(sig: keyof typeof osConstants.signals): Promise<void> {
    const num = osConstants.signals[sig];
    const p = Buffer.allocUnsafe(4);
    p.writeUInt32BE(num, 0);
    await new Promise<void>((res, rej) => this.socket.write(encodeFrame(PtyMsgKind.Signal, p), (e) => (e ? rej(e) : res())));
  }

  async status(): Promise<PtyHolderInfo> {
    const p = new Promise<PtyHolderInfo>((res) => this.statusWaiters.push(res));
    this.socket.write(encodeFrame(PtyMsgKind.Status));
    return p;
  }

  async replay(fromSeq = 0n): Promise<bigint> {
    const payload = Buffer.allocUnsafe(8);
    payload.writeBigUInt64BE(fromSeq, 0);
    const p = new Promise<bigint>((res) => this.replayWaiters.push(res));
    this.socket.write(encodeFrame(PtyMsgKind.Replay, payload));
    return p;
  }

  async stop(): Promise<void> {
    if (this._closed) return;
    const closed = new Promise<void>((res) => this.onClose(res));
    this.socket.write(encodeFrame(PtyMsgKind.Stop));
    await Promise.race([closed, new Promise((r) => setTimeout(r, 3000))]);
    this.disconnect();
  }

  disconnect(): void {
    this._closed = true;
    this.socket.destroy();
  }
}

export function attachHolderV1(sockPath: string, opts: { timeoutMs?: number; holderPid?: number } = {}): Promise<HolderV1Client> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  return new Promise((resolve, reject) => {
    const socket = connect(sockPath);
    let buf: Buffer = Buffer.alloc(0);
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      socket.destroy();
      reject(new Error(`veldr-holder: timed out waiting for HELLO on ${sockPath}`));
    }, timeoutMs);
    timer.unref?.();
    const fail = (err: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    };
    socket.once('error', fail);
    socket.once('close', () => fail(new Error(`veldr-holder: socket closed before HELLO (${sockPath})`)));
    socket.once('connect', () => {
      if (opts.holderPid !== undefined) {
        try {
          const cred = peerCred(socketFd(socket));
          if (cred.pid !== opts.holderPid) return fail(new Error('veldr-holder: listener changed'));
        } catch {
          return fail(new Error('veldr-holder: listener changed'));
        }
      }
    });
    const onData = (chunk: Buffer) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      if (buf.length < 5) return;
      const kind = buf[0]!;
      const len = buf.readUInt32BE(1);
      if (buf.length < 5 + len) return;
      socket.off('data', onData);
      if (kind !== PtyMsgKind.Hello) return fail(new Error(`veldr-holder: expected HELLO, got 0x${kind.toString(16)}`));
      try {
        const info = parseHello(buf.subarray(5, 5 + len));
        const rest = buf.subarray(5 + len);
        done = true;
        clearTimeout(timer);
        socket.removeAllListeners('error');
        socket.removeAllListeners('close');
        resolve(new HolderV1Client(sockPath, socket, info, rest, opts.holderPid));
      } catch (e) {
        fail(e as Error);
      }
    };
    socket.on('data', onData);
  });
}

export async function spawnHolderV1(
  bin: string,
  opts: {
    sockPath: string;
    argv: string[];
    cols?: number;
    rows?: number;
    cwd?: string;
    terminal?: boolean;
    ringBytes?: number;
    exitGraceMs?: number;
    env?: Record<string, string>;
  },
): Promise<HolderV1Client> {
  mkdirSync(posix.dirname(opts.sockPath), { recursive: true, mode: 0o700 });
  if (lstatSync(opts.sockPath, { throwIfNoEntry: false })) {
    throw new Error('veldr-holder: socket path occupied');
  }
  const args = ['--detach', '--sock', opts.sockPath, '--cols', String(opts.cols ?? 80), '--rows', String(opts.rows ?? 24)];
  if (opts.terminal) args.push('--terminal');
  if (opts.cwd) args.push('--cwd', opts.cwd);
  if (opts.ringBytes !== undefined) args.push('--ring-bytes', String(opts.ringBytes));
  if (opts.exitGraceMs !== undefined) args.push('--exit-grace-ms', String(opts.exitGraceMs));
  args.push('--', ...opts.argv);

  const out = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env: opts.env ?? process.env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
  const trimmed = out.stdout.trim();
  type SpawnReply = { ok?: boolean; holder_pid?: number; stage?: string; errno?: string; errnum?: number; error?: string };
  let parsed: SpawnReply | null = null;
  if (trimmed.startsWith('{')) {
    try {
      parsed = JSON.parse(trimmed) as SpawnReply;
    } catch {
      // handled below
    }
  }
  if (out.code !== 0 || !parsed?.ok) {
    if (parsed && parsed.ok === false) {
      throw new PtyHolderStartupError(parsed.stage ?? '', parsed.error ?? trimmed, parsed.errno, parsed.errnum);
    }
    throw new Error(`veldr-holder: startup failed (${out.stderr.trim() || trimmed})`);
  }
  return attachHolderV1(opts.sockPath, { holderPid: parsed.holder_pid });
}

export async function stopHolderV1At(sockPath: string, timeoutMs = 2000): Promise<'stopped' | 'stale' | 'failed'> {
  return new Promise((resolve) => {
    const s = connect(sockPath);
    s.resume();
    let done = false;
    const finish = (r: 'stopped' | 'stale' | 'failed') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      s.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => finish('failed'), timeoutMs);
    timer.unref?.();
    s.once('error', (e: NodeJS.ErrnoException) => {
      if (e.code === 'ECONNREFUSED' || e.code === 'ENOENT') {
        void unlink(sockPath)
          .catch(() => {})
          .finally(() => finish('stale'));
      } else {
        finish('failed');
      }
    });
    s.once('connect', () => {
      s.write(encodeFrame(PtyMsgKind.Stop));
    });
    s.once('close', () => finish('stopped'));
  });
}

export async function removeExitFile(sockPath: string): Promise<void> {
  await rm(exitRecordPath(sockPath), { force: true });
}

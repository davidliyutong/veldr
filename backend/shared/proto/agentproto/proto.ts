// The stream protocol between the hub and a machine's agent over a yamux
// session.
//
// Every yamux stream starts with one JSON header line written by the
// opener, answered by one JSON reply line. After a successful reply the
// stream carries op-specific raw bytes (a socket pipe, file contents…).
import type { Readable, Writable } from 'node:stream';
import { EOFError, Reader, write, writeLine } from '#shared/lib/streamio.ts';
import type { OpenProbe } from './open.ts';
import type { VaultProcess } from './vault.ts';

/** Defined by the build (backend/scripts/build.ts: bun build --define). */
declare const BUILD_VERSION: string | undefined;

/** The build's version: git describe's, or "dev" (replaced at build time). */
export let VERSION = typeof BUILD_VERSION === 'string' ? BUILD_VERSION : 'dev';
export function setVersion(v: string): void {
  VERSION = v;
}

/** A build's version as the build names it (git describe: the tag, "v" and
 * three numbers, then "-<n>-g<hash>" commits after it, and "-dirty", which
 * scripts/version.sh follows with ".<unix time>"); null for any other (a
 * development build). */
export function parseVersion(v: string): [number, number, number, number] | null {
  v = v.replace(/^v/, '');
  const dirty = v.indexOf('-dirty');
  if (dirty >= 0) v = v.slice(0, dirty);
  const dash = v.indexOf('-');
  const base = dash >= 0 ? v.slice(0, dash) : v;
  const after = dash >= 0 ? v.slice(dash + 1) : null;
  const parts = base.split('.');
  if (parts.length !== 3) return null;
  const n: [number, number, number, number] = [0, 0, 0, 0];
  for (let i = 0; i < 3; i++) {
    if (!/^\+?\d+$/.test(parts[i])) return null;
    n[i] = Number(parts[i]);
  }
  if (after !== null) {
    const g = after.indexOf('-g');
    if (g < 0) return null;
    const commits = after.slice(0, g);
    if (!/^\+?\d+$/.test(commits) || after.slice(g + 2) === '') return null;
    n[3] = Number(commits);
  }
  return n;
}

/** Ordering tie-breaker for builds at the same commit: -1 for a clean build,
 * 0 for plain "-dirty", or the build timestamp after "-dirty." / "-dirty-"
 * (scripts/version.sh appends ".<unix seconds>" so local rebuilds replace
 * older running nodes and chat hosts). */
function dirtyOrder(v: string): number {
  const dirty = v.indexOf('-dirty');
  if (dirty < 0) return -1;
  const rest = v.slice(dirty + '-dirty'.length);
  const m = /^[.-](\d+)$/.exec(rest);
  if (!m) return 0;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

/** Whether build version a is older than b: both are known and a comes first
 * (with dirty builds at the same commit ordered by their build time). */
export function olderVersion(a: string, b: string): boolean {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return false;
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] < y[i];
  return dirtyOrder(a) < dirtyOrder(b);
}

export const Op = {
  /** Info about the agent host. */
  Hello: 'hello',
  FsStat: 'fs.stat',
  FsList: 'fs.list',
  /** Streams length bytes from offset after the reply. */
  FsRead: 'fs.read',
  /** Raw bytes until the opener closes its write side, written atomically, then a second reply. */
  FsWrite: 'fs.write',
  /** Paths as one zip after the reply (ChunkWriter chunks with chunked). */
  FsArchive: 'fs.archive',
  /** Dials a unix socket below the agent's run directory. */
  DialUnix: 'dial-unix',
  CodeServer: 'code-server',
  /** Opened by the agent towards the hub for each VS Code bridge connection. */
  Bridge: 'bridge',
  GUI: 'gui',
  /** The agent's own herdr-core: status, ensure, install, start, restart, stop. */
  HC: 'hc',
  /** Pipes raw bytes to the terminal core's socket; starts nothing. */
  HCAPI: 'hc-api',
  /** DetectEvent lines after the reply until either side closes. */
  Detect: 'detect',
  Privacy: 'privacy',
  /** Runs action of the agent's side of plugin with params. */
  Plugin: 'plugin',
  /** Opened by the agent towards the hub for each vault MCP connection. */
  Vault: 'vault',
  /** Stages or drops a one-time environment for a new terminal. */
  TermEnv: 'term.env',
  /** Opened by a node towards each hub once another node took its socket. */
  NodeDrain: 'node.drain',
  /** Opened by the agent towards a hub for one MCP request of an agent's
   * collaboration session it relays: the hub takes the node's identity from
   * the connection (plugins/collab/hub/index.ts). */
  CollabMcp: 'collab.mcp',
  /** Opened by the agent towards a hub for `<slug> open` in a terminal:
   * probe, then open in the window that typed into it last (open.ts). */
  TermOpen: 'term.open',
  /** Negotiates an alternate multiplexed transport (e.g. QUIC) over an existing session. */
  TransportUpgrade: 'transport.upgrade',
  /** Reads the redacted tail of an allowlisted machine log file (capped at 64 KiB). */
  Logs: 'logs',
} as const;
export type Op = (typeof Op)[keyof typeof Op];

/** One line of an OpDetect stream. */
export interface DetectEvent {
  terminal: string;
  agent: string;
  status: string;
  session?: string;
  session_source?: string;
  /** Why an event of an agent names no session (SessionStatus): several
   * sessions or peer terminals compete in the directory and nothing tells
   * them apart (ambiguous: the page offers the candidates to choose from),
   * or the user said none of them is the terminal's (declined). */
  session_status?: SessionStatus;
}

/** DetectEvent's session_status. */
export const SessionStatus = { Ambiguous: 'ambiguous', Declined: 'declined' } as const;
export type SessionStatus = (typeof SessionStatus)[keyof typeof SessionStatus];

/** How a DetectEvent's session was found: from the agent's own process
 * (argv, pid, fd, hook: exact), by the time the process started (start:
 * the only session of its directory made since), as the most recently
 * active of the sessions the process holds open (recent), chosen by the
 * user (user), or the newest of several (guess, which no page shows). */
export const SessionFrom = {
  Argv: 'argv',
  PID: 'pid',
  FD: 'fd',
  Start: 'start',
  Hook: 'hook',
  Guess: 'guess',
  Ambiguous: 'ambiguous',
  Recent: 'recent',
  User: 'user',
} as const;

/** The sources that come from the agent's own process, which a choice of
 * the user's never overrides and which need no confirmation. */
export const EXACT_SESSION_SOURCES: ReadonlySet<string> = new Set([SessionFrom.Argv, SessionFrom.PID, SessionFrom.FD, SessionFrom.Hook]);

/** The first line a client writes on a node's socket. */
export interface NodeHello {
  op: string;
  node?: NodeInfo;
  ssh_connection?: string;
  client?: string;
}

export const NodeOp = { Serve: 'serve', Stop: 'stop', Takeover: 'takeover' } as const;

/** A node's build, or the build of a client of one. */
export interface NodeInfo {
  build: string;
  version: string;
  exe_time: number;
  pid?: number;
}

/** Whether build n is newer than o: by version when both are known and
 * ordered, else by when their executables were written. */
export function newer(n: NodeInfo, o: NodeInfo): boolean {
  if (n.build === o.build) return false;
  if (parseVersion(n.version) && parseVersion(o.version)) {
    if (olderVersion(o.version, n.version)) return true;
    if (olderVersion(n.version, o.version)) return false;
  }
  return n.exe_time > o.exe_time;
}

/** The first line of every stream. */
export interface Header {
  op: Op;
  // fs
  path?: string;
  offset?: number;
  /** fs.read / fs.write: hash the open file's first offset bytes before replying. */
  verify_prefix?: boolean;
  length?: number;
  /** fs.read: refuse with code 'too_large' when the file exceeds this many bytes. */
  max_size?: number;
  mkdirs?: boolean;
  unique?: boolean;
  paths?: string[];
  chunked?: boolean;
  /** fs.write: hub listens concurrently for an early error reply while sending chunks. */
  early_reply?: boolean;
  /** fs.write: resumable leased upload token, declared total bytes, source fingerprint, conflict mode, and mtime. */
  upload_id?: string;
  total_bytes?: number;
  source_fingerprint?: string;
  upload_mode?: 'overwrite' | 'rename' | 'skip' | 'fail';
  mtime_ms?: number;
  // code-server, gui, hc
  action?: string;
  version?: string;
  args?: string[];
  bin?: string;
  url?: string;
  digest?: string;
  /** hc ensure: restart a core even when its build is already installed. */
  restart?: boolean;
  /** hc ensure, start: the terminal core the hub's setting asks for when
   * none runs (terminals.core); a core that already answers is adopted
   * whatever it is. Absent (older hubs): auto. */
  core?: CoreChoice;
  /** Opt-in read-only inventory for hc status. */
  hc_inventory?: boolean;
  // plugin
  plugin?: string;
  params?: unknown;
  params_length?: number;
  /** Opaque, optional task diagnostic correlation. */
  task_trace?: string;
  // vault
  process?: VaultProcess[];
  // detect
  sessions?: boolean;
  // transport.upgrade
  transport_upgrade?: TransportUpgradeRequest;
  // logs
  log?: string;
  max_bytes?: number;
}

/** The first line written back by the acceptor. */
export interface Reply {
  prefix_sha256?: string;
  ok: boolean;
  error?: string;
  code?: string;
  /** A refusal's detail: what a program outside the agent said about it
   * (shared/lib/fail.ts Fail.detail). */
  detail?: string;
  info?: Info;
  node?: NodeInfo;
  ssh?: string;
  stat?: Stat;
  entries?: Stat[];
  exec?: ExecResult;
  cs?: CSStatus;
  bridge?: BridgeInfo;
  gui?: import('./gui.ts').GUIStatus;
  hc?: HCStatus;
  /** hc ensure: interim reply, asking the hub for a chunked executable. */
  hc_upload?: boolean;
  hc_installed?: boolean;
  hc_action?: 'start' | 'restart';
  privacy?: PrivacyStatus;
  termenv?: TermEnvStaged;
  /** term.open probe: when a client of the hub typed into the terminal. */
  open?: OpenProbe;
  plugin?: unknown;
  plugin_length?: number;
  entries_length?: number;
  transport_upgrade?: TransportUpgradeReply;
  logs?: LogsReply;
  /** fs.write / upload lease handshake or query reply. */
  upload?: UploadLeaseReply;
}

export interface UploadLeaseReply {
  upload_id: string;
  offset: number;
  total_bytes: number;
  lease_expires_at: number;
}

export interface LogsReply {
  /** Allowlisted log names on this machine (e.g. 'node.log', 'chat-host.log', 'code-server.log'). */
  sources: string[];
  /** Selected log source name. */
  name: string;
  /** Machine-side redacted UTF-8 tail (at most 64 KiB). */
  text: string;
  /** True when only the trailing bytes of a larger file were returned. */
  truncated: boolean;
}

export interface TransportUpgradeRequest {
  protocol: 'quic';
  client_spki_sha256: string;
  token: string;
  accept_timeout_ms?: number;
}

export interface TransportUpgradeReply {
  protocol: 'quic';
  udp_port: number;
  server_spki_sha256: string;
  host_hint?: string;
}

export interface TermEnvStageParams {
  env: Record<string, string>;
  argv?: string[];
  line?: string;
}

export interface TermEnvStaged {
  token: string;
  launch: string[];
}

export const Access = { Granted: 'granted', Denied: 'denied', Unknown: 'unknown' } as const;

export interface PrivacyStatus {
  files: string;
  terminals: string;
  /** The program the terminals' Full Disk Access is granted to: the
   * pty-holder of the node's own core, or herdr-core's executable. */
  hc: string;
  /** The core it belongs to; absent from nodes of earlier releases
   * (herdr-core). */
  kind?: CoreKind;
}

export interface Info {
  version: string;
  os: string;
  arch: string;
  /** 'musl' when the node runs on musl (its machine build is a `-musl`
   * one): the video encoder it takes is musl's. Glibc's and nodes of
   * earlier releases leave it out. */
  libc?: 'musl';
  hostname: string;
  home: string;
  user: string;
  data_dir: string;
  run_dir: string;
  upload_dir: string;
  /** The program a terminal of the core runs when it is given none, as the
   * core chooses it (herdr-core's config.toml shell, else $SHELL, a login
   * shell on macOS); the hub starts it itself (isolatedRun of the hc
   * protocol). Nodes of earlier releases leave it out. */
  shell?: string[];
  /** The directory of the product's command (`<slug>`, which opens files
   * in the window that shows its terminal): the hub puts it first in PATH
   * for the terminals it starts. Nodes of earlier releases, and nodes run
   * from the sources, which link no command, leave it out. */
  cli_dir?: string;
  /** The fingerprints (SHA256:…) of the machine's ssh host keys, which the
   * hub knows the machine by when its target may lead elsewhere; machines
   * without sshd keys, and nodes of earlier releases, leave it out. */
  host_keys?: string[];
}

export interface Stat {
  name: string;
  path?: string;
  size: number;
  mode: number;
  /** Unix milliseconds. */
  mtime: number;
  /** Optional identity and change time stamp for single-file reads. */
  stamp?: string;
  /** File inode for strong HTTP ETag validation (absent from earlier releases). */
  ino?: number;
  is_dir: boolean;
  is_link?: boolean;
}

export interface ExecResult {
  exit_code: number;
  stdout: string;
  stderr: string;
  truncated?: boolean;
}

export interface CSStatus {
  installed: boolean;
  version?: string;
  running: boolean;
  socket?: string;
  error?: string;
  bin?: string;
  digest?: string;
}

/** The terminal cores a node runs: its own (one pty-holder per terminal,
 * the node serving the hc protocol) or herdr-core, kept as a fallback. */
export type CoreKind = 'internal' | 'herdr-core';
/** What the hub asks for when no core runs (terminals.core). */
export type CoreChoice = 'auto' | CoreKind;

/** Chat host activity as observed during a read-only core inventory check. */
export type CoreChatActivity = 'busy' | 'idle' | 'unknown';

/** Why a read-only core inventory observation could not establish occupancy. */
export type CoreInventoryUnknownReason = 'offline' | 'stopped' | 'unreachable' | 'incomplete' | 'changed';

/** A point-in-time observation. Even an empty list cannot authorize a switch. */
export type CoreInventory =
  | {
      instance: string;
      host: string;
      state: 'unknown';
      reason?: CoreInventoryUnknownReason;
    }
  | {
      instance: string;
      host: string;
      state: 'internal';
      live: number;
      chatHosts: number;
      chatActivity?: CoreChatActivity;
      layoutVersion: number;
    }
  | {
      instance: string;
      host: string;
      state: 'legacy-empty';
      live: 0;
      chatHosts: 0;
      layoutVersion: number;
    }
  | {
      instance: string;
      host: string;
      state: 'legacy-occupied';
      live: number;
      chatHosts: number;
      chatActivity?: CoreChatActivity;
      layoutVersion: number;
    };
export interface HCStatus {
  inventory?: CoreInventory;
  /** The node can install and start or restart under one lock. */
  atomic_ensure?: boolean;
  /** herdr-core's executable, installed: set only when the core that runs,
   * or would start, is herdr-core, so that a hub of an earlier release,
   * which knows herdr-core alone, checks it only then. */
  digest?: string;
  /** The SHA-256 of the herdr-core the machine build carries, which action
   * install-embedded installs; absent when it carries none and the hub
   * uploads one (install). Set like digest. */
  embedded?: string;
  running: boolean;
  version?: string;
  session: string;
  socket: string;
  /** The core that runs, else the one a start would run; absent from nodes
   * of earlier releases (herdr-core). */
  kind?: CoreKind;
  /** The node's pty-holder (internal core): installed and carried. */
  pty_holder?: { digest?: string; embedded?: string };
  /** herdr-core's executable whatever runs: installed and carried. */
  herdr_core?: { digest?: string; embedded?: string };
}

/** Codes of failed OpHC actions. */
export const HCCode = {
  InstallFailed: 'install_failed',
  NotInstalled: 'not_installed',
  BadDigest: 'bad_digest',
  StartFailed: 'start_failed',
  StopFailed: 'stop_failed',
} as const;

export interface BridgeInfo {
  conn_id: string;
}

/** Bounds header and reply lines. */
export const MAX_HEADER_LINE = 1 << 20;
/** The largest JSON a plugin header or reply carries in its line; larger
 * follows the line as a body of at most MAX_BODY bytes. */
export const MAX_INLINE = 32 << 10;
export const MAX_BODY = 64 << 20;

export { writeLine };

/** Reads one JSON line, leaving the bytes after it in the stream. */
export async function readLine<T>(r: Reader): Promise<T> {
  const line = await r.line(MAX_HEADER_LINE).catch((e) => {
    if (e instanceof Error && e.message === 'line too long') throw new Error('agentproto: line too long');
    throw e;
  });
  try {
    return JSON.parse(line) as T;
  } catch (e) {
    const shown = line.length > 120 ? line.slice(0, 120) + '...' : line;
    throw new Error(`agentproto: bad line ${JSON.stringify(shown)}: ${(e as Error).message}`);
  }
}

/** Reads the n bytes of JSON that follow a line (params_length, plugin_length). */
export async function readBody(r: Reader, n: number): Promise<unknown> {
  if (n < 0 || n > MAX_BODY) throw new Error(`agentproto: body of ${n} bytes`);
  let b: Buffer;
  try {
    b = await r.exactly(n);
  } catch (e) {
    throw new Error(`agentproto: body: ${(e as Error).message}`);
  }
  return JSON.parse(b.toString('utf8'));
}

/** Writes a failed reply. */
export function fail(w: Writable, err: Error | string): Promise<void> {
  return writeLine(w, { ok: false, error: typeof err === 'string' ? err : err.message } satisfies Reply);
}

/** Frames a byte stream as [u32 big-endian length][data] chunks ended by a
 * zero-length chunk, so an upload can end its data and still read a reply. */
export class ChunkWriter {
  readonly w: Writable;

  constructor(w: Writable) {
    this.w = w;
  }

  async write(p: Uint8Array): Promise<void> {
    for (let off = 0; off < p.length;) {
      const n = Math.min(p.length - off, 1 << 20);
      const hdr = Buffer.allocUnsafe(4);
      hdr.writeUInt32BE(n);
      await write(this.w, hdr);
      await write(this.w, p.subarray(off, off + n));
      off += n;
    }
  }

  /** Writes the terminating zero-length chunk. */
  finish(): Promise<void> {
    return write(this.w, Buffer.alloc(4));
  }
}

/** Reads a ChunkWriter stream: chunks of data, then null at its end. */
export class ChunkReader {
  private left = 0;
  private done = false;

  readonly r: Reader;

  constructor(r: Reader) {
    this.r = r;
  }

  async read(): Promise<Buffer | null> {
    if (this.done) return null;
    if (this.left === 0) {
      let hdr: Buffer;
      try {
        hdr = await this.r.exactly(4);
      } catch {
        throw new EOFError(true);
      }
      this.left = hdr.readUInt32BE(0);
      if (this.left === 0) {
        this.done = true;
        return null;
      }
    }
    const b = await this.r.chunk(this.left);
    if (b === null) throw new EOFError(true);
    this.left -= b.length;
    return b;
  }

  /** The rest of the data as a stream of chunks. */
  async *[Symbol.asyncIterator](): AsyncGenerator<Buffer> {
    for (let b = await this.read(); b !== null; b = await this.read()) yield b;
  }
}

/** A Reader over a stream, for the functions above. */
export const reader = (s: Readable): Reader => new Reader(s);

// Remote machines: ssh probes the platform, uploads the matching machine
// build when it is missing and reaches the machine's node of that build over
// stdio (`node dial`, which starts the node when none answers). A machine
// that has an older build is reached through it at once while this one is
// installed behind it (upgrade), and moves to it once it is in place. ssh is
// the system's own, with a ControlMaster per instance (controldir.ts).
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { Duplex, PassThrough, Readable } from 'node:stream';
import { execa } from 'execa';
import { AGENT_DIR, HUB_BIN, NAME } from '#shared/lib/brand.ts';
import type { Logger } from '#shared/lib/log.ts';
import { UNSET_FOREIGN_RUNTIME_VARS } from '#shared/lib/bunenv.ts';
import { ServiceMachine } from '#shared/host/machine-network.ts';
import { network } from '#shared/host/network.ts';
import { dialMachine } from './dial.ts';
import { Op } from '#shared/proto/agentproto/index.ts';
import {
  archiveMember,
  buildVersion,
  type BuildDigests,
  type BuildPayload,
  type BuildSource,
  type MachineBuild,
  type MachineTarget,
} from './builds.ts';
import { MAX_ARCHIVE, MAX_EXECUTABLE } from './release.ts';
import type { OpenStream } from './tunnel.ts';
import { DeployCode, Unsupported, deployCode } from './errors.ts';
import { CLIENT_ID, Session } from './session.ts';
import type { Deploy } from '../spec.ts';

/** ssh could not authenticate without the user. */
export class AuthRequiredError extends Error {
  constructor(detail: string) {
    super(`ssh authentication required: ${detail}`);
  }
}

/** ssh timed out trying to reach the machine. */
export class SSHTimeoutError extends Error {
  /** True when the ssh child process itself hung past our deadline (a dead
   * ControlMaster); false when ssh exited on its own with a timeout error. */
  readonly timedOut: boolean;
  constructor(detail: string, timedOut = false) {
    super(detail);
    this.timedOut = timedOut;
  }
}

export interface SSHOptions {
  machineKey?: string;
  transport?: string;
  target: string;
  controlDir: string;
  /** The options every ssh of the hub takes first: its own configuration
   * (hubssh.ts HubSSH.spawnConfig); none in tests. */
  config?: readonly string[];
  /** Working directory for ssh when `config` uses a relative `-F ssh_config`
   * (paths with spaces or ProxyJump-unsafe characters). */
  configCwd?: string;
  builds: BuildSource;
  logger: Logger;
  /** Selects the agent's state directory (brand.dataDir). */
  instance: string;
  /** false: the machine does not download its build from the release
   * itself (the setting machines.download); the hub uploads it. */
  machineDownload?: boolean;
  /** The machines whose own download failed lately (shared by a hub's
   * connections): the hub uploads to them at once. */
  downloadFailures?: DownloadFailures;
  /** What the dial is doing (State.deploy). */
  progress?: (d: Deploy) => void;
  /** The installs under way behind a machine's older build (shared by a
   * hub's connections): a machine dialed again meanwhile waits for the
   * same one rather than starting another. */
  installs?: Installs;
}

/** The installs of builds under way in the background, by target and
 * version. */
export type Installs = Map<string, Promise<string>>;

/** The machines (by target) whose own download of a build failed (no curl
 * or wget, no route to the release, a timeout, not the build), for a while:
 * their next deployments go straight to the hub's upload rather than
 * waiting for the download to fail again; after ttlMs, or once one
 * succeeds, they download again. Kept in the hub's memory, not in the
 * machines file. */
export class DownloadFailures {
  private readonly failed = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly now: () => number;
  constructor(ttlMs = 24 * 60 * 60_000, now: () => number = Date.now) {
    this.ttlMs = ttlMs;
    this.now = now;
  }
  /** Whether target's download failed within ttlMs. */
  recent(target: string): boolean {
    const t = this.failed.get(target);
    if (t === undefined) return false;
    if (this.now() - t < this.ttlMs) return true;
    this.failed.delete(target);
    return false;
  }
  failure(target: string): void {
    this.failed.set(target, this.now());
  }
  success(target: string): void {
    this.failed.delete(target);
  }
}

/** The remote OS/arch reported by uname, and $HOME. */
export interface Platform {
  os: string;
  arch: string;
  home: string;
}

/** What the probe found on a machine besides its platform: Linux's C
 * library, whether musl's has the C++ runtime the Bun runtime needs, and
 * whether an x86-64 processor has SSE4.2, which the Bun runtime needs. */
export interface Probe extends Platform {
  libc?: 'glibc' | 'musl';
  libs?: boolean;
  sse42?: boolean;
}

/** The probe: tagged lines (a login shell may print before them). */
export const PROBE_SCRIPT = [
  'echo "@os=$(uname -s)"; echo "@arch=$(uname -m)"; echo "@home=$HOME"',
  'if [ "$(uname -s)" = Linux ]; then',
  '  echo "@gnulibc=$(getconf GNU_LIBC_VERSION 2>/dev/null)"; echo "@ldd=$(ldd --version 2>&1 | head -n 1)"',
  '  if ls /lib/ld-musl-* >/dev/null 2>&1; then echo @muslloader=yes; else echo @muslloader=no; fi',
  '  libs=yes; for f in libstdc++.so.6 libgcc_s.so.1; do found=; for d in /lib /usr/lib /lib64 /usr/lib64 /usr/local/lib; do [ -e "$d/$f" ] && found=1; done; [ -n "$found" ] || libs=no; done; echo "@libs=$libs"',
  '  if grep -qw sse4_2 /proc/cpuinfo 2>/dev/null; then echo @sse42=yes; else echo @sse42=no; fi',
  'fi',
].join('\n');

/** Linux's C library from the probe's facts: glibc's getconf
 * GNU_LIBC_VERSION and ldd --version say glibc whatever else is there (a
 * glibc system with musl's package has musl's loader in /lib too); musl's
 * ldd says musl; musl's loader alone, musl. */
export function libcOf(gnulibc: string, ldd: string, muslLoader: boolean): 'glibc' | 'musl' {
  if (/glibc/i.test(gnulibc) || /gnu libc|glibc/i.test(ldd)) return 'glibc';
  if (/musl/i.test(ldd) || muslLoader) return 'musl';
  return 'glibc';
}

/** The probe's answer. */
export function parseProbe(out: string): Probe {
  const v = new Map<string, string>();
  for (const line of out.split('\n')) {
    const m = /^@([a-z0-9]+)=(.*)$/.exec(line.trim());
    if (m) v.set(m[1], m[2].trim());
  }
  if (!v.has('os') || !v.has('arch') || !v.has('home')) throw new Error(`unexpected probe output ${JSON.stringify(out)}`);
  const p: Probe = { os: v.get('os')!.toLowerCase(), arch: normArch(v.get('arch')!), home: v.get('home')! };
  if (v.has('gnulibc') || v.has('ldd') || v.has('muslloader'))
    p.libc = libcOf(v.get('gnulibc') ?? '', v.get('ldd') ?? '', v.get('muslloader') === 'yes');
  if (v.has('libs')) p.libs = v.get('libs') === 'yes';
  if (v.has('sse42')) p.sse42 = v.get('sse42') === 'yes';
  return p;
}

export { Unsupported } from './errors.ts';

/** Refuses a machine the build's runtime (Bun) does not run on. */
export function checkRuntimeRuns(p: Probe): void {
  if (p.os !== 'linux') return;
  if (p.arch === 'amd64' && p.sse42 === false)
    throw new Unsupported(DeployCode.CPUUnsupported, 'the processor lacks SSE4.2, which the Bun runtime of the machine build needs');
  if (p.libc === 'musl' && p.libs === false)
    throw new Unsupported(DeployCode.LibsMissing, "musl's machine build needs libstdc++ and libgcc (Alpine: apk add libstdc++ libgcc)");
}

/** The options of every ssh invocation for a target. The ControlMaster lets
 * an interactive authentication (authCommand) be reused by the BatchMode
 * connections that follow; without a controlDir (Windows) every connection
 * authenticates on its own. */
export function sshArgs(controlDir: string, batch: boolean, config: readonly string[] = []): string[] {
  const args: string[] = [...config];
  if (controlDir) args.push('-o', 'ControlMaster=auto', '-o', `ControlPath=${join(controlDir, '%C')}`, '-o', 'ControlPersist=600');
  args.push('-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4', '-o', 'ConnectTimeout=5');
  if (batch) args.push('-o', 'BatchMode=yes', '-o', 'NumberOfPasswordPrompts=0');
  else args.push('-o', 'BatchMode=no');
  return args;
}

/** Run in an interactive terminal to authenticate a target. */
export function authCommand(controlDir: string, target: string, config: readonly string[] = []): string[] {
  return ['ssh', ...sshArgs(controlDir, false, config), '-t', '--', target, `echo ${NAME}: authenticated; sleep 1`];
}

/** ssh's arguments: options, then "--", so that ssh reads no option after
 * it, then the target and the remote command. ssh would otherwise also
 * parse options given after the target. */
function sshCommand(opts: string[], target: string, ...command: string[]): string[] {
  return [...opts, '--', target, ...command];
}

export const shQuote = (s: string): string => `'${s.replaceAll("'", `'"'"'`)}'`;

/** Wraps a POSIX script so it runs under /bin/sh whatever the login shell is. */
export const remoteSh = (script: string): string => `exec /bin/sh -c ${shQuote(script)}`;

/** ssh's arguments for running a script on the target. */
export const runArgs = (o: Pick<SSHOptions, 'controlDir' | 'target' | 'config'>, script: string): string[] =>
  sshCommand(['-T', ...sshArgs(o.controlDir, true, o.config)], o.target, remoteSh(script));

/** ssh's arguments for stopping the target's control master. */
export const stopArgs = (o: Pick<SSHOptions, 'controlDir' | 'target' | 'config'>): string[] =>
  sshCommand([...(o.config ?? []), '-o', `ControlPath=${join(o.controlDir, '%C')}`, '-O', 'stop'], o.target);

const lastLines = (s: string, n: number) => s.trim().split('\n').slice(-n).join('\n');

export function classifySSHError(stderr: string, err?: Error): Error {
  const s = stderr.toLowerCase();
  for (const m of [
    'permission denied',
    'host key verification failed',
    'authenticity of host',
    'remote host identification has changed',
    'too many authentication failures',
    'keyboard-interactive',
    'password:',
    'passphrase',
  ])
    if (s.includes(m)) return new AuthRequiredError(lastLines(stderr, 3).trim());
  const msg = lastLines(stderr, 3).trim();
  const text = msg === '' && err ? err.message : msg;
  if (s.includes('timed out')) return new SSHTimeoutError(text);
  return new Error(text);
}

export function normArch(m: string): string {
  switch (m.trim()) {
    case 'x86_64':
    case 'amd64':
      return 'amd64';
    case 'aarch64':
    case 'arm64':
    case 'armv8l':
      return 'arm64';
  }
  return m.trim();
}

/** ssh, without a console window of its own on Windows (the desktop
 * app's hub has none, and Windows would give each ssh one). */
const SSH_OPTIONS = { windowsHide: true, reject: false, stripFinalNewline: false } as const;

/** Runs a script on the target; its standard output. */
export async function run(
  o: SSHOptions,
  script: string,
  opts: { stdin?: Buffer; onSent?: (sent: number) => void; timeoutMs: number; signal?: AbortSignal },
): Promise<string> {
  const r = await execa('ssh', runArgs(o, script), {
    ...SSH_OPTIONS,
    ...(o.configCwd ? { cwd: o.configCwd } : {}),
    input: opts.stdin && opts.onSent ? counted(opts.stdin, opts.onSent) : (opts.stdin ?? ''),
    timeout: opts.timeoutMs,
    cancelSignal: opts.signal,
  });
  if (r.isCanceled) throw opts.signal?.reason ?? new Error('ssh: cancelled');
  if (r.timedOut) {
    // The control master may hold a connection that died without a word;
    // the next attempt should not wait for it again.
    if (!opts.signal?.aborted) await stopMaster(o);
    throw new SSHTimeoutError('ssh: timed out', true);
  }
  if (r.exitCode === 0) return r.stdout;
  if (r.exitCode === 255) return Promise.reject(classifySSHError(r.stderr, new Error(`exit status ${r.exitCode}`)));
  if (r.exitCode === undefined) throw new Error(`ssh: ${r.shortMessage}`);
  throw new Error(`remote command failed: exit status ${r.exitCode}: ${r.stderr.trim()}`);
}

/** bytes as a stream of chunks, reporting how many ssh has read (the
 * pipe's backpressure paces it): after each chunk is taken, and all of
 * them once the last one was. */
export function counted(bytes: Buffer, onSent: (sent: number) => void, chunk = 64 << 10): Readable {
  return Readable.from(
    (function* () {
      for (let i = 0; i < bytes.length; i += chunk) {
        yield bytes.subarray(i, i + chunk);
        onSent(Math.min(i + chunk, bytes.length));
      }
    })(),
    { objectMode: false },
  );
}

/** Tells the target's control master to take no new sessions (`ssh -O
 * stop`): it removes its socket, so the next connection starts a new master
 * instead of hanging on one whose connection died silently (the network
 * changed, the computer slept) until its ServerAlive checks give up.
 * Sessions already open through it keep running. */
export async function stopMaster(o: SSHOptions): Promise<void> {
  if (!o.controlDir) return;
  let args: string[];
  try {
    args = stopArgs(o);
  } catch (e) {
    // The hub's ssh configuration is refused (hubssh.ts): no ssh runs.
    o.logger(`ssh ${o.target}: stopping the control master: ${(e as Error).message}`);
    return;
  }
  const r = await execa('ssh', args, {
    ...SSH_OPTIONS,
    ...(o.configCwd ? { cwd: o.configCwd } : {}),
    all: true,
    timeout: 5000,
  });
  if (r.exitCode !== 0)
    o.logger(
      `ssh ${o.target}: stopping the control master: ${r.exitCode === undefined ? r.shortMessage : `exit status ${r.exitCode}`}: ${(r.all ?? '').trim()}`,
    );
}

/** How long ssh may take to exit after the session it carried ended on its
 * own before its control master is considered stuck. */
export let lostGraceMs = 2000;

/** The hook for a session that ended on its own. When the agent or the
 * connection ended, ssh exits too (exited resolves); when it keeps running
 * for grace, yamux's keepalive got no answer through it, so the control
 * master's connection is likely dead and stop runs. */
export function stopMasterIfStuck(exited: Promise<void>, graceMs: number, stop: () => void): () => Promise<void> {
  return async () => {
    const stuck = await Promise.race([exited.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), graceMs))]);
    if (stuck) stop();
  };
}

/** How long a machine's own download may take in all, in seconds, and how
 * many bytes of the archive it writes at most. */
export let machineDownloadLimitS = 300;
let machineDownloadCap = MAX_ARCHIVE;
/** Tests: other limits. */
export function setMachineDownloadLimit(s: number, cap = MAX_ARCHIVE): void {
  machineDownloadLimitS = s;
  machineDownloadCap = cap;
}

/** Maximum idle time without forward byte progress during SSH build upload. */
export let uploadStallTimeoutMs = 60_000;
/** Hard wall-clock ceiling for a single SSH build upload attempt (4 hours). */
export let uploadMaxTotalMs = 4 * 60 * 60_000;
/** Backoff delays (ms) when another installer holds the remote .partial lock. */
export let uploadLockRetryMs: readonly number[] = [500, 1500, 3000, 5000];
/** Tests: override upload stall watchdog and lock retry backoff. */
export function setUploadTimeouts(
  stallMs: number,
  maxTotalMs = 4 * 60 * 60_000,
  lockRetryMs: readonly number[] = [500, 1500, 3000, 5000],
): void {
  uploadStallTimeoutMs = stallMs;
  uploadMaxTotalMs = maxTotalMs;
  uploadLockRetryMs = lockRetryMs;
}

/** Dedicated install script exit codes:
 * 3 = corrupt/oversized archive or download failure (recorded in DownloadFailures)
 * 4 = no curl or wget on remote machine (recorded in DownloadFailures)
 * 5 = remote disk full / write failure (DeployCode.NoSpace; never in DownloadFailures)
 * 6 = .partial.<sha256>.lock held by another active installer (backoff retry; never in DownloadFailures) */
export const INSTALL_EXIT_NO_SPACE = 5;
export const INSTALL_EXIT_LOCK_BUSY = 6;

const SHA256_RE = /^[a-f0-9]{64}$/;

/** The shell function sum FILE: its SHA-256 by whichever tool the machine
 * has. */
const SUM = `sum() { { sha256sum "$1" 2>/dev/null || shasum -a 256 "$1" 2>/dev/null || openssl dgst -sha256 -r "$1"; } | cut -d' ' -f1; }`;

/** Checks a captured stderr message for disk-full / quota / write failures. */
const CHECK_ERR_NO_SPACE = (errVar: string) =>
  `case "${errVar}" in *[Nn]o\\ space*|*[Dd]isk\\ full*|*[Qq]uota*|*[Ww]rite\\ error*|*[Ff]ile\\ too\\ large*) exit ${INSTALL_EXIT_NO_SPACE} ;; esac`;

/** Shell helpers for atomic mkdir-based locking of .partial.<sha256> and
 * reclaiming stale locks (dead holder PID, abandoned lock without PID > 1 min,
 * or unverifiable non-live holder > 30 min) without racing concurrent reclaimers
 * or evicting a live holder. */
export const LOCK_HELPERS = [
  `lk=; rlk=; locked=; reclaiming=`,
  `release_lock() {`,
  `  if [ -n "$reclaiming" ] && [ -n "$rlk" ]; then rm -rf "$rlk" 2>/dev/null; reclaiming=; fi`,
  `  if [ -n "$locked" ] && [ -n "$lk" ] && [ -d "$lk" ] && [ "$(cat "$lk/pid" 2>/dev/null)" = "$$" ]; then rm -rf "$lk" 2>/dev/null; fi`,
  `}`,
  `lock_is_stale() {`,
  `  stale=; alive=`,
  `  if [ -f "$lk/pid" ]; then`,
  `    lpid=$(cat "$lk/pid" 2>/dev/null | tr -dc '0-9')`,
  `    if [ -n "$lpid" ]; then`,
  `      if kerr=$(kill -0 "$lpid" 2>&1); then`,
  `        alive=1`,
  `      else`,
  `        case "$kerr" in *[Pp]ermission*|*[Pp]ermitted*) ;; *) stale=1 ;; esac`,
  `      fi`,
  `    elif [ -n "$(find "$lk" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then`,
  `      stale=1`,
  `    fi`,
  `  elif [ -n "$(find "$lk" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then`,
  `    stale=1`,
  `  fi`,
  `  if [ -z "$stale" ] && [ -z "$alive" ] && [ -n "$(find "$lk" -maxdepth 0 -mmin +30 2>/dev/null)" ]; then`,
  `    stale=1`,
  `  fi`,
  `  [ -n "$stale" ]`,
  `}`,
  `write_lock_pid() {`,
  `  printf '%s\\n' "$$" > "$lk/pid.tmp.$$" && mv -f "$lk/pid.tmp.$$" "$lk/pid"`,
  `}`,
  `acquire_lock() {`,
  `  lk="$1.lock"; rlk="$1.lock.reclaim"`,
  `  lmerr=$(mkdir "$lk" 2>&1) && { write_lock_pid || { rm -rf "$lk" 2>/dev/null; exit ${INSTALL_EXIT_NO_SPACE}; }; locked=1; return 0; }`,
  `  ${CHECK_ERR_NO_SPACE('$lmerr')}`,
  `  if lock_is_stale; then`,
  `    rmerr=$(mkdir "$rlk" 2>&1)`,
  `    if [ $? -ne 0 ]; then`,
  `      ${CHECK_ERR_NO_SPACE('$rmerr')}`,
  `      if [ -n "$(find "$rlk" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then rm -rf "$rlk" 2>/dev/null; fi`,
  `      rmerr=$(mkdir "$rlk" 2>&1) || { ${CHECK_ERR_NO_SPACE('$rmerr')}; echo "install lock busy: $lk" >&2; exit ${INSTALL_EXIT_LOCK_BUSY}; }`,
  `    fi`,
  `    reclaiming=1`,
  `    if lock_is_stale; then`,
  `      [ -d "$lk" ] && rm -rf "$lk" 2>/dev/null`,
  `      lmerr=$(mkdir "$lk" 2>&1) && { write_lock_pid || { rm -rf "$lk" "$rlk" 2>/dev/null; reclaiming=; exit ${INSTALL_EXIT_NO_SPACE}; }; locked=1; rm -rf "$rlk" 2>/dev/null; reclaiming=; return 0; }`,
  `      rm -rf "$rlk" 2>/dev/null; reclaiming=`,
  `      ${CHECK_ERR_NO_SPACE('$lmerr')}`,
  `    else`,
  `      rm -rf "$rlk" 2>/dev/null; reclaiming=`,
  `    fi`,
  `  fi`,
  `  echo "install lock busy: $lk" >&2; exit ${INSTALL_EXIT_LOCK_BUSY}`,
  `}`,
].join('\n');

/** Removes temporary scratch files (never incomplete .partial.<sha256>),
 * stops any watchdog, and releases our own lock on exit. */
const cleanup = (files: string, extra = '') =>
  `trap 'rm -f ${files}; [ -z "$w" ] || kill $w 2>/dev/null; release_lock${extra}' EXIT; trap 'exit 1' HUP INT TERM PIPE`;

/** Wait for the child in $bp. The watchdog and its sleep child must not keep SSH pipes open after cleanup. */
const waitBounded = (limitS: number, what: string): string[] => [
  `( i=0; while [ $i -lt ${limitS} ]; do sleep 1 2>/dev/null || break; kill -0 $bp 2>/dev/null || exit 0; i=$((i+1)); done; echo "${what} took more than ${limitS} s" >&2; kill $bp 2>/dev/null ) >/dev/null 3>&- & w=$!`,
  `wait $bp; br=$?; kill $w 2>/dev/null; w=`,
];

/** Bounds extraction, capturing stderr so disk-full / write errors map to exit 5. */
const bounded = (pipeline: string, limitS: number, what: string): string[] => [
  `{ ${pipeline}; } 2>"$t.err" & bp=$!`,
  ...waitBounded(limitS, what),
  `if [ -s "$t.err" ]; then berr=$(cat "$t.err"); echo "$berr" >&2; ${CHECK_ERR_NO_SPACE('$berr')}; fi`,
];

/** Downloads url into "$p" (.partial.<sha256>) with curl (-C offset) or wget,
 * bounded to cap bytes and limitS seconds, without reading user configs.
 * Distinguishes disk-full (exit 5), missing curl/wget (exit 4), oversized
 * response (deletes "$p" and exits 3), and partial/failed download (preserves
 * valid partial bytes when possible and exits 3). */
function fetchInto(url: string, cap: number, limitS: number): string[] {
  const scheme = new URL(url).protocol.replace(/:$/, '');
  if (scheme !== 'https' && scheme !== 'http') throw new Error(`not a download URL: ${url}`);
  return [
    `if [ -L "$p" ] || [ -d "$p" ]; then rm -rf "$p" 2>/dev/null; fi`,
    `off=0; if [ -f "$p" ]; then off=$(wc -c < "$p" | tr -d ' '); fi`,
    `case "$off" in ''|*[!0-9]*) off=0 ;; esac`,
    `if [ "$off" -gt ${cap} ]; then rm -f "$p"; off=0; fi`,
    `rem=$((${cap} - off + 1))`,
    // Watch the downloader itself. Killing an enclosing shell leaves a writer
    // running after cleanup. FD 3 returns its status separately from head's.
    `download() {`,
    `  "$@" ${shQuote(url)} 3>&- & bp=$!`,
    ...waitBounded(limitS, 'the download'),
    `  echo "$br" >&3`,
    `}`,
    `fetch() {`,
    `  if [ "$off" -eq 0 ]; then : > "$p" || exit ${INSTALL_EXIT_NO_SPACE}; fi`,
    `  dr=$({ download "$@" | head -c "$rem" >> "$p"; } 3>&1 2>"$t.err"); br=$?`,
    `  n=$(wc -c < "$p" 2>/dev/null | tr -d ' '); case "$n" in ''|*[!0-9]*) n=0 ;; esac`,
    `  if [ "$n" -gt ${cap} ]; then rm -f "$p"; echo "the download is larger than ${cap} bytes" >&2; exit 3; fi`,
    `  if [ -s "$t.err" ]; then berr=$(cat "$t.err"); echo "$berr" >&2; ${CHECK_ERR_NO_SPACE('$berr')}; fi`,
    `  [ -n "$dr" ] && [ "$br" -eq 0 ] || exit 3`,
    `}`,
    `if command -v curl >/dev/null 2>&1; then`,
    `  set -- curl -q -fsSL --proto =${scheme} --proto-redir =${scheme} --max-filesize ${cap} --max-redirs 5 --connect-timeout 10 --max-time ${limitS}`,
    `  if [ "$off" -gt 0 ]; then fetch "$@" -C "$off"; else fetch "$@"; fi`,
    // A rejected range or HTTP 416 can mean the saved prefix is unusable.
    `  if [ "$off" -gt 0 ] && { [ "$dr" = 33 ] || [ "$dr" = 22 ]; }; then`,
    `    off=0; rem=$((${cap} + 1)); fetch "$@"`,
    `  fi`,
    `  if [ "$dr" = 23 ]; then exit ${INSTALL_EXIT_NO_SPACE}; fi`,
    `elif command -v wget >/dev/null 2>&1; then`,
    `  set -- wget -q -T 10; if wget --version 2>/dev/null | grep -q 'GNU Wget'; then set -- "$@" -t 1 --max-redirect=5; LC_ALL=C wget --help 2>&1 | grep -q -- --no-config && set -- "$@" --no-config; fi`,
    `  : > "$t.rc"; off=0; rem=$((${cap} + 1))`,
    `  WGETRC="$t.rc" fetch "$@" -O -`,
    `  if [ "$dr" = 3 ]; then exit ${INSTALL_EXIT_NO_SPACE}; fi`,
    `else echo "no curl or wget" >&2; exit 4; fi`,
    `if [ "$dr" -ne 0 ]; then [ "$n" -gt 0 ] || rm -f "$p"; exit 3; fi`,
  ];
}

/** The script's first lines: 077 umask, scratch paths, lock helpers, trap, sum,
 * and build directory creation (mapping ENOSPC to exit 5). */
const prelude = (dir: string, withTempIn: boolean) =>
  [
    `umask 077; d="${dir}"; t="$d/.upload.$$"; w=`,
    LOCK_HELPERS,
    cleanup(withTempIn ? '"$t.sum" "$t" "$t.in" "$t.rc" "$t.err"' : '"$t.sum" "$t" "$t.rc" "$t.err"'),
    SUM,
    `[ ! -L "$d" ] || { echo "build dir is a symlink" >&2; exit 3; }`,
    `merr=$(mkdir -p "$d" 2>&1) || { echo "$merr" >&2; ${CHECK_ERR_NO_SPACE('$merr')}; exit 3; }`,
  ].join('\n');

/** How long unpacking may take. */
const UNPACK_LIMIT_S = 120;

/** The script that installs a machine build as dir/name from the release's
 * archive (archive: its SHA-256 and the executable's path in it) or the
 * executable gzip-compressed.
 *
 * When `resume` ({ sha256, size }) is given (SSH uploads) or `url` + `archive`
 * is given (machine self-downloads), bytes are staged in a content-addressed
 * `$d/.partial.<sha256>` (mode 0600) protected by an atomic `mkdir` lock
 * `$d/.partial.<sha256>.lock`:
 * - Short EOF preserves `.partial.<sha256>` so the next attempt resumes from
 *   the offset printed on `@offset=<n>` inside the same SSH session;
 * - Reaching full size with a SHA-256 mismatch deletes `.partial.<sha256>` and
 *   exits 3 so the next attempt self-heals from byte 0;
 * - Disk-full / write errors exit 5 (`DeployCode.NoSpace`);
 * - Contention on an active lock exits 6 (caller backs off without deleting
 *   `.partial.<sha256>`).
 *
 * Without `resume` or `url` (local.ts installing from the hub's own binary),
 * stdin streams directly into a per-PID `$t.in` removed on exit. */
export function installScript(o: {
  dir: string;
  name: string;
  exe: string;
  archive?: { digest: string; member: string };
  url?: string;
  limitS?: number;
  /** Content-addressed resumable upload metadata (SSH upload path). */
  resume?: { sha256: string; size: number };
}): string {
  const resumableSha = o.resume?.sha256 ?? (o.url ? o.archive?.digest : undefined);
  if (resumableSha && !SHA256_RE.test(resumableSha)) throw new Error(`invalid payload sha256: ${resumableSha}`);
  const lines = [
    prelude(o.dir, !resumableSha),
    `for dst in "$d/${o.name}" "$d/.sha256"; do
  [ ! -L "$dst" ] && { [ ! -e "$dst" ] || { [ -f "$dst" ] && [ "$(find "$dst" -prune -user "$(id -u)" -links 1 -print)" = "$dst" ]; }; } ||
    { echo 'unsafe machine build destination' >&2; exit 3; }
done`,
  ];
  if (o.url) {
    if (resumableSha) {
      lines.push(
        `p="$d/.partial.${resumableSha}"`,
        `acquire_lock "$p"`,
        // If a prior run already fetched the complete verified archive before dying, skip HTTP fetch (avoids 416 loop).
        `psize=; if [ -f "$p" ] && [ ! -L "$p" ]; then psize=$(wc -c < "$p" 2>/dev/null | tr -d ' '); fi`,
        `case "$psize" in ''|*[!0-9]*) psize= ;; esac`,
        `if [ -n "$psize" ] && [ "$psize" -gt 0 ] && [ "$psize" -le ${machineDownloadCap} ] && [ "$(sum "$p")" = "${resumableSha}" ]; then`,
        `  :`,
        `else`,
        ...fetchInto(o.url, machineDownloadCap, o.limitS ?? machineDownloadLimitS).map((l) => `  ${l}`),
        `fi`,
      );
    } else {
      lines.push(`p="$t.in"`, ...fetchInto(o.url, machineDownloadCap, o.limitS ?? machineDownloadLimitS));
    }
  } else if (o.resume) {
    const { sha256, size } = o.resume;
    if (!Number.isInteger(size) || size <= 0 || size > MAX_ARCHIVE) throw new Error(`invalid payload size: ${size}`);
    lines.push(
      `p="$d/.partial.${sha256}"`,
      `acquire_lock "$p"`,
      `if [ -L "$p" ] || [ -d "$p" ]; then rm -rf "$p" 2>/dev/null; fi`,
      `off=0; if [ -f "$p" ]; then off=$(wc -c < "$p" | tr -d ' '); fi`,
      `case "$off" in ''|*[!0-9]*) off=0 ;; esac`,
      `if [ "$off" -gt ${size} ]; then rm -f "$p"; off=0; fi`,
      `echo "@offset=$off"`,
      `if [ "$off" -lt ${size} ]; then`,
      `  : > "$t.err"`,
      `  cat >> "$p" 2>"$t.err"`,
      `  cr=$?`,
      `  if [ "$cr" -ne 0 ]; then`,
      `    cerr=$(cat "$t.err" 2>/dev/null)`,
      `    [ -z "$cerr" ] || echo "$cerr" >&2`,
      `    ${CHECK_ERR_NO_SPACE('$cerr')}`,
      `    exit 1`,
      `  fi`,
      `fi`,
      `n=$(wc -c < "$p" 2>/dev/null | tr -d ' '); case "$n" in ''|*[!0-9]*) n=0 ;; esac`,
      `if [ "$n" -lt ${size} ]; then echo "short upload: got $n of ${size} bytes" >&2; exit 1; fi`,
      `if [ "$n" -gt ${size} ]; then rm -f "$p"; echo "more than ${size} bytes ($n)" >&2; exit 3; fi`,
      `s=$(sum "$p"); if [ "$s" != "${sha256}" ]; then rm -f "$p"; echo "the payload's sha256 $s is not ${sha256}" >&2; exit 3; fi`,
    );
  } else {
    lines.push(
      `p="$t.in"`,
      `: > "$t.err"`,
      `head -c ${MAX_ARCHIVE + 1} > "$p" 2>"$t.err"`,
      `hr=$?; if [ -s "$t.err" ]; then herr=$(cat "$t.err"); echo "$herr" >&2; ${CHECK_ERR_NO_SPACE('$herr')}; fi`,
      `if [ "$hr" -ne 0 ]; then exit 3; fi`,
      `n=$(wc -c < "$p" | tr -d ' '); [ "$n" -le ${MAX_ARCHIVE} ] || { echo "more than ${MAX_ARCHIVE} bytes" >&2; exit 3; }`,
    );
  }
  if (o.archive) {
    // Upload resume already checked payload sha256 when archive.digest matches;
    // always verify archive digest here for download and legacy paths.
    if (!o.resume || o.resume.sha256 !== o.archive.digest) {
      lines.push(
        `s=$(sum "$p"); [ "$s" = "${o.archive.digest}" ] || { rm -f "$p"; echo "the archive's sha256 $s is not the release's ${o.archive.digest}" >&2; exit 3; }`,
      );
    }
    lines.push(
      ...bounded(
        `gunzip -c "$p" | tar -xf - -O ${shQuote(o.archive.member)} | head -c ${MAX_EXECUTABLE + 1} > "$t"`,
        UNPACK_LIMIT_S,
        'unpacking',
      ),
    );
  } else {
    lines.push(...bounded(`gunzip -c "$p" | head -c ${MAX_EXECUTABLE + 1} > "$t"`, UNPACK_LIMIT_S, 'unpacking'));
  }
  lines.push(
    `s=$(sum "$t"); [ "$s" = "${o.exe}" ] || { rm -f "$p"; echo "sha256 \${s:-unknown}, expected ${o.exe}" >&2; exit 3; }`,
    `chmod 700 "$t" && [ "$("$t" verify-host </dev/null)" = host-ok ] || { echo 'machine host probe failed' >&2; exit 3; }`,
    `[ ! -d "$d/${o.name}" ] && [ ! -d "$d/.sha256" ] && echo "$s" > "$t.sum" && mv -f "$t" "$d/${o.name}" && mv -f "$t.sum" "$d/.sha256" && rm -f "$p" && echo "@sha256=$s" || exit 3`,
  );
  return lines.join('\n');
}

class LockBusyError extends Error {
  constructor(message: string) {
    super(message);
  }
}

/** Runs a resumable build upload in a single SSH session: waits for the remote
 * script to acquire `.partial.<sha256>.lock` and print `@offset=<n>`, then
 * streams `bytes.subarray(offset)` paced by pipe backpressure under a resetting
 * stall watchdog (`uploadStallTimeoutMs`, hard cap `uploadMaxTotalMs`). */
export async function runResumableUpload(
  o: SSHOptions,
  script: string,
  bytes: Buffer,
  opts: {
    onProgress?: (sent: number, total: number) => void;
    onInstall?: () => void;
    signal?: AbortSignal;
    /** Tests: override the spawned command + args (defaults to `ssh` + `runArgs`). */
    spawnCmd?: { file: string; args: string[] };
  } = {},
): Promise<{ stdout: string; offset: number }> {
  const file = opts.spawnCmd?.file ?? 'ssh';
  const args = opts.spawnCmd?.args ?? runArgs(o, script);
  const child = spawn(file, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    ...(o.configCwd ? { cwd: o.configCwd } : {}),
  });

  let stdout = '';
  let stdoutBuf = '';
  let stderr = '';
  let offset = 0;
  let startedUpload = false;
  let timedOut = false;
  let stream: Readable | null = null;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  let totalTimer: ReturnType<typeof setTimeout> | undefined;

  const killChild = () => {
    try {
      stream?.destroy();
    } catch {
      // ignore
    }
    try {
      child.stdin?.destroy();
    } catch {
      // ignore
    }
    try {
      child.kill();
    } catch {
      // ignore
    }
  };

  const armStall = (ms = uploadStallTimeoutMs) => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, ms);
  };

  armStall(uploadStallTimeoutMs);
  totalTimer = setTimeout(() => {
    timedOut = true;
    killChild();
  }, uploadMaxTotalMs);

  const onAbort = () => killChild();
  if (opts.signal?.aborted) killChild();
  else opts.signal?.addEventListener('abort', onAbort, { once: true });

  child.stdin!.on('error', () => {
    // Expected if remote exits early (ENOSPC, lock busy, disconnect).
  });

  const startStreamingFrom = (off: number) => {
    if (startedUpload) return;
    startedUpload = true;
    offset = off;
    if (off < 0 || off > bytes.length) {
      stderr += `\ninvalid remote offset ${off} for ${bytes.length} bytes`;
      killChild();
      return;
    }
    armStall(uploadStallTimeoutMs);
    opts.onProgress?.(off, bytes.length);
    if (off >= bytes.length) {
      armStall((UNPACK_LIMIT_S + 30) * 1000);
      opts.onInstall?.();
      child.stdin!.end();
      return;
    }
    const remaining = bytes.subarray(off);
    stream = counted(remaining, (delta) => {
      armStall(uploadStallTimeoutMs);
      const sent = off + delta;
      if (sent < bytes.length) opts.onProgress?.(sent, bytes.length);
      else {
        armStall((UNPACK_LIMIT_S + 30) * 1000);
        opts.onInstall?.();
      }
    });
    stream.on('error', () => {});
    stream.pipe(child.stdin!);
  };

  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
    if (startedUpload) return;
    stdoutBuf += chunk;
    for (let nl = stdoutBuf.indexOf('\n'); nl >= 0; nl = stdoutBuf.indexOf('\n')) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      const m = /^@offset=(\d+)$/.exec(line);
      if (m) {
        startStreamingFrom(Number(m[1]));
        break;
      }
    }
  });

  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-8192);
  });

  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (c) => resolve(c));
  }).finally(() => {
    clearTimeout(stallTimer);
    clearTimeout(totalTimer);
    opts.signal?.removeEventListener('abort', onAbort);
    stream?.destroy();
  });

  if (opts.signal?.aborted) throw opts.signal.reason ?? new Error('ssh: cancelled');
  if (timedOut) {
    if (!opts.spawnCmd) await stopMaster(o);
    throw new SSHTimeoutError('ssh: timed out', true);
  }
  if (code === 0) return { stdout, offset };
  if (code === INSTALL_EXIT_NO_SPACE) {
    throw new Unsupported(DeployCode.NoSpace, stderr.trim() || 'no space left on remote machine');
  }
  if (code === INSTALL_EXIT_LOCK_BUSY) {
    throw new LockBusyError(stderr.trim() || 'install lock busy');
  }
  if (code === 255) throw classifySSHError(stderr, new Error('exit status 255'));
  throw Object.assign(new Error(`remote command failed: exit status ${code}: ${stderr.trim()}`), { exitCode: code, offset });
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('ssh: cancelled'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('ssh: cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** A stream to host:port through the target (`ssh -W`, over the control
 * master when there is one; a hub without one, on Windows, opens a
 * connection of its own, non-interactively): for the hub's HTTPS through
 * the machine (tunnel.ts). It fails with ssh's words when the machine's
 * sshd forbids forwarding (AllowTcpForwarding no). */
export function sshTunnel(o: Pick<SSHOptions, 'controlDir' | 'target' | 'config' | 'configCwd'>): OpenStream {
  return async (host, port) => {
    const p = spawn('ssh', [...sshArgs(o.controlDir, true, o.config), '-W', `${host}:${port}`, '--', o.target], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(o.configCwd ? { cwd: o.configCwd } : {}),
    });
    let err = '';
    p.stderr!.setEncoding('utf8').on('data', (c: string) => (err = (err + c).slice(-2000)));
    // The stream ends once ssh did, with ssh's words when it failed (its
    // output may end before its status is known).
    const out = new PassThrough();
    p.stdout!.pipe(out, { end: false });
    // Node's Duplex.from takes a pair of streams (its types name web streams only).
    const d = Duplex.from({ readable: out, writable: p.stdin! } as unknown as Parameters<typeof Duplex.from>[0]);
    p.once('error', (e) => d.destroy(e));
    p.once('close', (code) => {
      if (code) d.destroy(new Error(`ssh -W ${host}:${port}: ${err.trim() || `exit status ${code}`}`));
      else out.end();
    });
    d.once('close', () => p.kill());
    return d;
  };
}

/** Builds used by other hubs are kept until unused for 14 days (running
 * nodes touch their directories). */
const PRUNE = `find "$HOME/${AGENT_DIR}" -mindepth 1 -maxdepth 1 -type d -mtime +14 -exec rm -rf {} + 2>/dev/null; true`;

/** The builds a machine has, newest first by the time their directory last
 * changed (an install, a running node's housekeeping): the names of the
 * directories of AGENT_DIR with an executable. */
export const BUILDS_SCRIPT = `cd "$HOME/${AGENT_DIR}" 2>/dev/null && ls -t | while IFS= read -r v; do
  [ ! -L "$v" ] && [ ! -L "$v/${HUB_BIN}" ] && [ -f "$v/${HUB_BIN}" ] && [ -x "$v/${HUB_BIN}" ] || continue
  [ ! -L "$v/.sha256" ] && [ -f "$v/.sha256" ] || continue
  s=$(head -c 64 "$v/.sha256") || continue
  if [ "$s" = "$wanted" ]; then
    [ "$(sum "$v/${HUB_BIN}")" = "$wanted" ] || continue
  fi
  echo "@build=$v $s"
done; true`;

/** The installation receipt binds the short directory name to the verified
 * digest. At launch the machine hashes the file again before running it. */
export function parseBuilds(out: string): string[] {
  const builds: string[] = [];
  for (const line of out.split('\n')) {
    const m = /^@build=([a-f0-9]{16}) ([a-f0-9]{64})$/.exec(line.trim());
    if (m && buildVersion(m[2]) === m[1]) builds.push(m[2]);
  }
  return builds;
}

/** Where a machine build stands on a machine: its digests (which the
 * hub verified), its directory, whether it is there, and the newest other
 * build there, which the machine can be reached through meanwhile. */
interface Placement {
  d: BuildDigests;
  version: string;
  there: boolean;
  older?: string;
}

/** The path of a build's executable on a machine. */
const buildExe = (version: string) => `$HOME/${AGENT_DIR}/${version}/${HUB_BIN}`;

export async function placeBuild(o: SSHOptions, b: MachineBuild, signal?: AbortSignal): Promise<Placement> {
  const allowed = o.machineDownload !== false;
  const d = await b.digests({ ...(signal ? { signal } : {}), ...(allowed ? { tunnel: sshTunnel(o) } : {}) });
  const version = buildVersion(d.exe);
  if (!SHA256_RE.test(d.exe)) throw Error('invalid machine build digest');
  const builds = parseBuilds(await run(o, `${SUM}\nwanted=${d.exe}\n${BUILDS_SCRIPT}`, { timeoutMs: 30_000, signal }));
  const older = builds.find((digest) => buildVersion(digest) !== version);
  return { d, version, there: builds.includes(d.exe), ...(older ? { older } : {}) };
}

/** What a machine build's install does when the machine lacks it: the
 * digests from the release's manifest, which the hub verified itself
 * (release.ts; through the machine with its own TLS when the release is
 * unreachable from the hub); the machine downloads the release's archive
 * itself when it may (machineDownload) and the build has a release; else,
 * or when that fails, the hub uploads the archive or its own executable
 * (release.ts). A machine whose download failed within the last day gets
 * the upload first, and is asked to download again only when the hub has
 * nothing to upload. Each is checked on the machine before it is put in
 * place (installScript). */
export async function installRemote(
  o: SSHOptions,
  b: MachineBuild,
  platform: Platform,
  placed: Placement,
  signal?: AbortSignal,
): Promise<string> {
  const { d, version } = placed;
  const allowed = o.machineDownload !== false;
  const dir = `$HOME/${AGENT_DIR}/${version}`;
  const confirmed = (out: string) => out.split('\n').includes(`@sha256=${d.exe}`);
  const archive = d.archive ? { digest: d.archive, member: archiveMember(b.key) } : undefined;
  const canDownload = !!(b.url && archive && allowed);
  /** The machine's own download; whether it put the build in place. */
  const download = async (): Promise<boolean> => {
    o.progress?.({ step: 'download' });
    o.logger(`ssh ${o.target}: the machine downloads its build ${version} (${platform.os}/${platform.arch}) from ${b.url}`);
    let out: string;
    for (let lockAttempt = 0; ; lockAttempt++) {
      try {
        out = await run(o, `${installScript({ dir, name: HUB_BIN, exe: d.exe, archive: archive!, url: b.url! })}\n${PRUNE}`, {
          timeoutMs: (machineDownloadLimitS + UNPACK_LIMIT_S + 60) * 1000,
          signal,
        });
        break;
      } catch (e) {
        if (signal?.aborted || e instanceof SSHTimeoutError) throw e;
        const msg = (e as Error).message;
        // Remote disk full (exit 5): stop immediately without polluting
        // downloadFailures and without falling back to a doomed 55 MB upload.
        if (new RegExp(`exit status ${INSTALL_EXIT_NO_SPACE}\\b`).test(msg)) {
          throw new Unsupported(DeployCode.NoSpace, `install the machine build ${version}: ${msg.trim()}`);
        }
        // Another installer holds .partial.<sha>.lock (exit 6): backoff and retry;
        // never record in downloadFailures.
        if (new RegExp(`exit status ${INSTALL_EXIT_LOCK_BUSY}\\b`).test(msg)) {
          const waitMs = uploadLockRetryMs[lockAttempt];
          if (waitMs !== undefined) {
            o.logger(`ssh ${o.target}: build install lock busy, retrying in ${waitMs}ms`);
            await waitAbortable(waitMs, signal);
            continue;
          }
          o.logger(`ssh ${o.target}: build install lock still busy (${msg.trim()})`);
          return false;
        }
        // Only the download's own failures (the script's status 3 and 4) are
        // remembered, not the connection's, no_space, or lock contention.
        if (/exit status [34]\b/.test(msg)) o.downloadFailures?.failure(o.target);
        o.logger(`ssh ${o.target}: the machine could not download its build (${msg.trim()})`);
        return false;
      }
    }
    // The hub checks what the machine computed, too.
    if (confirmed(out)) {
      o.downloadFailures?.success(o.target);
      return true;
    }
    o.downloadFailures?.failure(o.target);
    o.logger(`ssh ${o.target}: the machine did not confirm its build's sha256`);
    return false;
  };
  const remembered = canDownload && !!o.downloadFailures?.recent(o.target);
  if (canDownload && !remembered && (await download())) return `${dir}/${HUB_BIN}`;
  if (remembered) o.logger(`ssh ${o.target}: the machine's own download failed within the last day; the hub uploads its build`);
  let p: BuildPayload;
  try {
    p = await b.load(d, signal);
  } catch (e) {
    // Nothing to upload: the machine is asked again after all.
    if (remembered && deployCode(e) === DeployCode.BuildUnavailable && (await download())) return `${dir}/${HUB_BIN}`;
    throw e;
  }
  const total = p.bytes.length;
  const payloadSha256 = p.kind === 'archive' && archive ? archive.digest : createHash('sha256').update(p.bytes).digest('hex');
  o.logger(
    `ssh ${o.target}: uploading the machine build ${version} (${platform.os}/${platform.arch}, ${p.kind === 'archive' ? 'the release archive' : 'the executable'}, ${total} bytes)`,
  );
  o.progress?.({ step: 'upload', sent: 0, total });
  const uploadScript = `${installScript({
    dir,
    name: HUB_BIN,
    exe: d.exe,
    ...(p.kind === 'archive' && archive ? { archive } : {}),
    resume: { sha256: payloadSha256, size: total },
  })}\n${PRUNE}`;
  let out = '';
  let healed = false;
  for (let lockAttempt = 0; ;) {
    try {
      const res = await runResumableUpload(o, uploadScript, p.bytes, {
        onProgress: (sent, tot) => o.progress?.({ step: 'upload', sent, total: tot }),
        onInstall: () => o.progress?.({ step: 'install' }),
        signal,
      });
      out = res.stdout;
      break;
    } catch (e) {
      if (e instanceof LockBusyError) {
        const waitMs = uploadLockRetryMs[lockAttempt++];
        if (waitMs !== undefined) {
          o.logger(`ssh ${o.target}: upload lock busy for ${version}, retrying in ${waitMs}ms`);
          await waitAbortable(waitMs, signal);
          continue;
        }
        throw new Error(`upload the machine build ${version}: ${e.message}`);
      }
      // If a pre-existing corrupt .partial.<sha> caused digest mismatch (exit 3)
      // when resuming from offset > 0, the remote script deleted it: retry once from 0.
      const errWithMeta = e as Error & { exitCode?: number; offset?: number };
      if (!healed && errWithMeta.exitCode === 3 && (errWithMeta.offset ?? 0) > 0) {
        healed = true;
        o.logger(`ssh ${o.target}: corrupt partial build cleared on remote; retrying upload from byte 0`);
        continue;
      }
      if (e instanceof Unsupported) {
        throw new Unsupported(e.code, `upload the machine build ${version}: ${e.message}`);
      }
      const msg = `upload the machine build ${version}: ${(e as Error).message}`;
      throw e instanceof SSHTimeoutError ? new SSHTimeoutError(msg, e.timedOut) : new Error(msg);
    }
  }
  if (!confirmed(out)) throw new Error(`upload the machine build ${version}: the machine did not confirm its sha256`);
  return `${dir}/${HUB_BIN}`;
}

/** The machine's node through the executable at remotePath, over ssh
 * stdio (`node dial`). */
async function nodeDial(o: SSHOptions, remotePath: string, digest: string, signal?: AbortSignal): Promise<Session> {
  if (!SHA256_RE.test(digest)) throw new Error('invalid machine build digest');
  const identity = JSON.stringify(['ssh', o.machineKey, o.target, o.instance, o.transport, o.config, o.configCwd, digest]);
  const command = `${UNSET_FOREIGN_RUNTIME_VARS}
${SUM}
f="${remotePath}"
[ ! -L "\${f%/*}" ] && [ ! -L "$f" ] && [ -f "$f" ] && [ -x "$f" ] &&
  [ "$(find "$f" -prune -user "$(id -u)" -perm 0700 -print)" = "$f" ] && [ "$(sum "$f")" = "${digest}" ] ||
  { echo 'invalid machine build' >&2; exit 3; }
exec "$f" node dial --instance '${o.instance}'`;
  const adopted = network ? await network.tryAdopt(identity).catch(() => ({ status: 'none' as const })) : { status: 'none' as const };
  if (adopted.status === 'adopted') {
    const candidate = adoptNode(o, network!, { ...adopted, identity });
    if (signal?.aborted) {
      candidate.close();
      signal.throwIfAborted();
    }
    try {
      // Alias, configuration path and even home can stay the same when a
      // target moves. Compare a fresh authenticated probe with the listener
      // behind the surviving connection before any business request.
      const [output, reply] = await Promise.all([
        run(o, command + ' --probe', { signal, timeoutMs: 10_000 }),
        candidate.request({ op: Op.NodeProbe }, { signal, timeoutMs: 10_000 }),
      ]);
      const matches = [...output.matchAll(/^@node=([0-9a-f]{32})$/gm)];
      if (matches.length === 1 && matches[0]![1] === reply.node_generation) return candidate;
    } catch {
      // Missing proof requires normal SSH admission, including host checks.
    }
    candidate.close();
    signal?.throwIfAborted();
  }
  return openNode(o, identity, command);
}

function adoptNode(
  o: SSHOptions,
  host: NonNullable<typeof network>,
  adopted: { machine: number; kind: 'yamux' | 'quic'; identity: string },
): Session {
  if (adopted.kind === 'quic') {
    // An adopted QUIC transport has no SSH child process or ControlMaster.
    const transport = ServiceMachine.adopted(host, adopted);
    return new Session(transport, () => transport.close());
  }
  const transport = ServiceMachine.adopted(host, {
    ...adopted,
    onStderr: (line) => o.logger(`ssh ${o.target}: ${line}`),
  });
  return wrapSSHNode(o, transport, transport);
}

function wrapSSHNode(
  o: SSHOptions,
  p: { exited(): Promise<number>; stderrTail(): string },
  conn: import('#shared/proto/mux.ts').StreamMux,
): Session {
  const exited = p.exited();
  let session!: Session;
  const closer = () => {
    // When Op.Hello times out over SSH, the control master may be dead; stop it
    // so the next attempt starts fresh instead of hanging on the same master.
    if (session?.err instanceof SSHTimeoutError) void stopMaster(o);
  };
  const lost = stopMasterIfStuck(
    exited.then(() => {}),
    lostGraceMs,
    () => {
      o.logger(`ssh ${o.target}: no answer from the agent; the control master takes no new sessions`);
      void stopMaster(o);
    },
  );
  session = new Session(conn, closer, lost);
  void exited.then((code) => session.finish(classifySSHError(p.stderrTail(), new Error(`exit status ${code}`))));
  return session;
}

function openNode(o: SSHOptions, identity: string, command: string): Session {
  const { process: p, mux: conn } = dialMachine({
    identity,
    executable: 'ssh',
    args: runArgs(o, `${command} --client ${CLIENT_ID}`),
    cwd: o.configCwd,
    onStderr: (line) => o.logger(`ssh ${o.target}: ${line}`),
  });
  return wrapSSHNode(o, p, conn);
}

/** How long the node an older build reaches may take to answer. */
const OLDER_HELLO_MS = 30_000;

/** Probes the remote platform, uploads the matching machine build if
 * missing and reaches the machine's node of that build over ssh stdio. A
 * machine that has another build is reached through the newest of them at
 * once, when its node answers: the build is installed behind that session,
 * and upgraded resolves once it is in place, for the machine to move to it
 * (Machine.serve), its node taking over from the one serving; it never
 * resolves when the install fails, and the machine stays on the build it
 * has until it is dialed again. */
export async function dialSSH(
  o: SSHOptions,
  signal?: AbortSignal,
): Promise<{ session: Session; platform: Platform; upgraded?: Promise<void> }> {
  o.progress?.({ step: 'probe' });
  const out = await run(o, PROBE_SCRIPT, { timeoutMs: 10_000, signal });
  const probe = parseProbe(out);
  const platform: Platform = { os: probe.os, arch: probe.arch, home: probe.home };
  const target: MachineTarget = { os: probe.os, arch: probe.arch, ...(probe.libc ? { libc: probe.libc } : {}) };
  let build: MachineBuild;
  try {
    build = await o.builds(target, signal);
    checkRuntimeRuns(probe);
  } catch (e) {
    // The failure's code stays with it (State.failure).
    const code = deployCode(e);
    throw Object.assign(new Error(`no agent for ${platform.os}/${platform.arch}: ${(e as Error).message}`), {
      platform,
      ...(code ? { code } : {}),
    });
  }
  const placed = await placeBuild(o, build, signal);
  const key = `${o.target}\n${placed.version}`;
  if (!placed.there && placed.older) {
    o.progress?.({ step: 'start' });
    const session = await nodeDial(o, buildExe(buildVersion(placed.older)), placed.older, signal);
    try {
      await session.request({ op: Op.Hello }, { ...(signal ? { signal } : {}), timeoutMs: OLDER_HELLO_MS });
      return { session, platform, upgraded: upgrade(o, build, platform, placed, key, signal) };
    } catch (e) {
      session.close();
      if (signal?.aborted) throw e;
      o.logger(`ssh ${o.target}: its build ${placed.older} did not answer (${(e as Error).message}); installing ${placed.version} first`);
    }
  }
  const remotePath = placed.there
    ? buildExe(placed.version)
    : await (o.installs?.get(key) ?? installRemote(o, build, platform, placed, signal));
  o.progress?.({ step: 'start' });
  return { session: await nodeDial(o, remotePath, placed.d.exe, signal), platform };
}

/** Installs a build behind the session of the older one a machine has, once
 * per target and version at a time (installs), without progress: the
 * machine is ready meanwhile. Resolves once it is in place, never when the
 * install fails. */
function upgrade(o: SSHOptions, b: MachineBuild, platform: Platform, placed: Placement, key: string, signal?: AbortSignal): Promise<void> {
  let running = o.installs?.get(key);
  if (!running) {
    o.logger(`ssh ${o.target}: reached through its build ${placed.older}; installing ${placed.version} behind it`);
    running = installRemote({ ...o, progress: undefined }, b, platform, placed, signal);
    const installs = o.installs;
    if (installs) {
      installs.set(key, running);
      const forget = () => void (installs.get(key) === running && installs.delete(key));
      running.then(forget, forget);
    }
  }
  return new Promise((resolve) =>
    running.then(
      () => {
        o.logger(`ssh ${o.target}: its build ${placed.version} is in place; the machine moves to it`);
        resolve();
      },
      (e) => {
        if (!signal?.aborted)
          o.logger(
            `ssh ${o.target}: installing ${placed.version} behind ${placed.older} failed (${(e as Error).message}); it stays on ${placed.older} until it connects again`,
          );
      },
    ),
  );
}

// L0 SSH transport: spawns system `ssh` executing `<slug> dial [--instance X]`
// over stdio, reusing the SSH ControlMaster and option conventions of
// backend/kernel/machines/transport/ssh.ts without importing kernel modules.
import { startDial } from '../../native/dial';
import { nativeTransport } from '../hublink-transports/native';
import { join } from 'node:path';
import { HUB_BIN, validInstance } from '../../lib/brand';
import { UNSET_FOREIGN_RUNTIME_VARS } from '../../lib/bunenv';
import { MIN_MAX_MESSAGE, type Transport } from './transport';

export interface SshDialOptions {
  /** SSH destination (e.g. `host`, `user@host`, or an ~/.ssh/config alias). */
  target: string;
  /** Remote Hub instance name; omitted or empty selects the default instance. */
  instance?: string;
  /** Optional directory for OpenSSH ControlMaster sockets (empty/omitted disables ControlMaster). */
  controlDir?: string;
  /** Disable interactive password prompts (BatchMode=yes). Default: true. */
  batch?: boolean;
  /** ConnectTimeout in seconds. Default: 5. */
  connectTimeoutSec?: number;
  /** Remote executable name or path. Defaults to HUB_BIN (<slug>). */
  bin?: string;
  /** Additional ssh options placed before `--`. */
  extraArgs?: readonly string[];
}

export interface SshTransportOptions extends SshDialOptions {
  /** Local ssh binary to spawn (override for tests). Default: 'ssh'. */
  sshBin?: string;
  /** Maximum transport message size in bytes (at least 65536). */
  maxMessage?: number;
  /** Grace window before SIGKILL after close() sends SIGINT. Default: 3000ms. */
  killGraceMs?: number;
  /** Optional callback receiving each stderr line from ssh or remote dial. */
  onStderr?: (line: string) => void;
  /** Optional environment override for spawning ssh. */
  env?: NodeJS.ProcessEnv;
}

export interface SshTransport extends Transport {
  /** Trailing stderr output collected from ssh/remote dial (capped to 4 KiB). */
  stderrTail(): string;
}

/** Single-quotes s for POSIX /bin/sh. */
export function shQuote(s: string): string {
  return `'${s.replaceAll("'", `'"'"'`)}'`;
}

/** Wraps a POSIX script so it runs under /bin/sh regardless of remote login shell. */
export function remoteSh(script: string): string {
  return `exec /bin/sh -c ${shQuote(script)}`;
}

/** SSH option arguments matching backend/kernel/machines/transport/ssh.ts,
 * with no forwarding: a hublink connection is one pipe, so the hub's host
 * gets neither the client's agent nor its display, and the forwards of the
 * user's ssh configuration are not opened. */
export function sshControlArgs(opts: Pick<SshDialOptions, 'controlDir' | 'batch' | 'connectTimeoutSec' | 'extraArgs'> = {}): string[] {
  const args: string[] = [];
  if (opts.controlDir) {
    args.push('-o', 'ControlMaster=auto', '-o', `ControlPath=${join(opts.controlDir, '%C')}`, '-o', 'ControlPersist=600');
  }
  const timeout = opts.connectTimeoutSec ?? 5;
  args.push('-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4', '-o', `ConnectTimeout=${timeout}`);
  args.push('-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'ClearAllForwardings=yes');
  if (opts.batch !== false) {
    args.push('-o', 'BatchMode=yes', '-o', 'NumberOfPasswordPrompts=0');
  } else {
    args.push('-o', 'BatchMode=no');
  }
  if (opts.extraArgs) args.push(...opts.extraArgs);
  return args;
}

/** Subcommand executed on the remote Hub over SSH (`dial` relay or `pair` registration). */
export type RemoteHubSubcommand = 'dial' | 'pair';

/** Builds the remote POSIX shell script that runs `<slug> <subcommand> [--instance X]`. */
export function remoteHubCommand(subcommand: RemoteHubSubcommand, opts: Pick<SshDialOptions, 'bin' | 'instance'> = {}): string {
  const bin = opts.bin ?? HUB_BIN;
  if (!bin || /[\0\r\n]/.test(bin)) throw new Error(`invalid remote ${subcommand} binary`);
  const instance = opts.instance ?? '';
  if (!validInstance(instance)) throw new Error(`invalid instance name: ${instance}`);
  const cmd = instance ? `exec ${shQuote(bin)} ${subcommand} --instance ${shQuote(instance)}` : `exec ${shQuote(bin)} ${subcommand}`;
  return `${UNSET_FOREIGN_RUNTIME_VARS}; ${cmd}`;
}

/** Builds the complete argument list passed to `ssh` for `<slug> <subcommand> [--instance X]`.
 * `--` precedes target so ssh never interprets a target starting with `-` as an option. */
export function sshHubArgs(subcommand: RemoteHubSubcommand, opts: SshDialOptions): string[] {
  if (!opts.target || /[\0\r\n]/.test(opts.target)) throw new Error('invalid ssh target');
  return ['-T', ...sshControlArgs(opts), '--', opts.target, remoteSh(remoteHubCommand(subcommand, opts))];
}

/** Spawns system `ssh` running `<slug> dial [--instance X]` and wraps its
 * stdin/stdout as a single-pipe hublink L0 Transport. */
export function sshTransport(opts: SshTransportOptions): SshTransport {
  const args = sshHubArgs('dial', opts);
  const maxMessage = opts.maxMessage ?? MIN_MAX_MESSAGE;
  const process = startDial({ executable: opts.sshBin ?? 'ssh', args, env: opts.env, graceMs: opts.killGraceMs, onStderr: opts.onStderr });
  try {
    const transport = nativeTransport(process.relay(maxMessage), 'ssh', maxMessage);
    return { ...transport, stderrTail: () => process.stderrTail() };
  } catch (e) {
    process.close();
    throw e;
  }
}

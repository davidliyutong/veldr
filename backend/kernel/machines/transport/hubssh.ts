// The hub's own ssh setup: every ssh the hub runs reads a config file the
// hub writes at each start (`-F`, which ssh passes on to the ssh of a
// ProxyJump too, where `-o` options would not reach), naming the hub's own
// known hosts file and no global one, then including the user's and the
// system's configuration, so aliases, ProxyJump, keys and agents work as
// in the user's own ssh. The first value of an option wins in ssh's
// configuration, so the hub's lines come first.
//
// Hence the keys the hub trusts are its own: the user's known_hosts is
// neither read (but once, the first start, for the machines the hub has:
// knownhosts.ts importKnownHosts) nor written, and a key the user accepts
// in the hub (the sign-in's question, askpass.ts) is not one their own ssh
// trusts. StrictHostKeyChecking is ask whatever the user's configuration
// says: a key no one accepted is never taken silently.
//
// The config file sits in the private control directory, whose path has
// no spaces (ssh writes the -F path unquoted into the command of a
// ProxyJump); a hub without one (Windows) keeps it beside its settings, and
// whenever that path contains whitespace or ProxyJump-unsafe characters,
// spawnConfig() runs ssh with cwd set to that directory and passes relative
// `-F ssh_config`, so ProxyJump hops inherit a clean `-F` argument.
import { execa } from 'execa';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, join } from 'node:path';
import { settingsPath } from '#kernel/config/paths.ts';
import { userHomeDir } from '#shared/host/hostdirs.ts';
import { NAME } from '#shared/lib/brand.ts';
import type { Logger } from '#shared/lib/log.ts';
import { checkPrivateDir } from './controldir.ts';
import { DeployCode, Unsupported } from './errors.ts';
import { importKnownHosts, knownName, type Resolved } from './knownhosts.ts';

/** Conservative allowlist of characters safe when OpenSSH pastes `-F <path>`
 * unquoted into a ProxyJump shell command (`ssh -F <path> -W ...`). Any path
 * outside this set (whitespace, Windows backslashes under MSYS2 `/bin/sh -c`,
 * `%` tokens, quotes, or POSIX shell/glob/brace/tilde metacharacters) is
 * passed as a relative `-F ssh_config` with `cwd: dirname(path)`. */
const SAFE_PROXYJUMP_PATH_RE = /^[A-Za-z0-9._/:+-]+$/;

/** Whether `-F <path>` must be passed as a relative filename with `cwd` set to
 * `dirname(path)` so OpenSSH's ProxyJump does not split or expand the path. */
export function sshConfigNeedsRelative(p: string): boolean {
  return !SAFE_PROXYJUMP_PATH_RE.test(p);
}

/** How the hub's ssh subprocesses receive `-F`: relative `-F ssh_config` plus
 * `cwd` when the config path has whitespace or ProxyJump-unsafe characters. */
export interface HubSSHSpawnConfig {
  readonly args: string[];
  readonly cwd?: string;
}

/** The most targets resolved for the import, and jump hops followed. */
const MAX_TARGETS = 128;
const MAX_HOPS = 4;

/** ssh on the hub's host: its path, or undefined when there is none (on
 * PATH, with Windows' extensions). */
export function findSSH(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string | undefined {
  const exts = platform === 'win32' ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean) : [''];
  for (const dir of (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = join(dir, `ssh${ext.toLowerCase()}`);
      try {
        const st = statSync(p);
        if (st.isFile() && (platform === 'win32' || (st.mode & 0o111) !== 0)) return p;
      } catch {
        // not here
      }
    }
  }
  return undefined;
}

/** Refuses to dial an ssh machine from a host without ssh: the machine's
 * failure says so by its code (ssh_missing), which the UI explains with
 * how to install it. Checked at each dial, so installing it is enough. */
export function requireSSH(env: NodeJS.ProcessEnv = process.env, platform = process.platform): void {
  if (!findSSH(env, platform)) throw new Unsupported(DeployCode.SSHMissing, "there is no ssh on the hub's computer");
}

/** A path as ssh's configuration takes it: quoted, % doubled (its tokens);
 * undefined for one it cannot hold. */
function configPath(p: string): string | undefined {
  const s = p.replaceAll('\\', '/');
  if (/["\n\r]|\$\{/.test(s)) return undefined;
  return `"${s.replaceAll('%', '%%')}"`;
}

/** The config file's text. userConfig: the user's own (~/.ssh/config of
 * the hub's home, which is the hub's notion of the user as for every other
 * file; ssh's own ~ would be the account's, whatever HOME says). */
export function sshConfigText(knownHosts: string, platform = process.platform, userConfig = '~/.ssh/config'): string | undefined {
  const kh = configPath(knownHosts);
  const user = userConfig.startsWith('~') ? userConfig : configPath(userConfig);
  if (!kh || !user) return undefined;
  const system = platform === 'win32' ? '__PROGRAMDATA__/ssh/ssh_config' : '/etc/ssh/ssh_config';
  return [
    `# Written by ${NAME} at each start of its hub: the hub's ssh reads this`,
    `# file (-F), which keeps the hosts it trusts apart from yours. Edits are lost.`,
    'Host *',
    `  UserKnownHostsFile ${kh}`,
    '  GlobalKnownHostsFile none',
    '  StrictHostKeyChecking ask',
    `Include ${user}`,
    `Include ${system}`,
    '',
  ].join('\n');
}

/** Config file text for the one-time known_hosts import: includes the user's
 * and system's ssh config without overriding UserKnownHostsFile to the hub's
 * file, and falls back to the hub's home's known_hosts when $HOME differs from
 * the password database's home (where OpenSSH expands ~). */
export function sshImportConfigText(home: string, platform = process.platform): string | undefined {
  const user = home ? configPath(join(home, '.ssh', 'config')) : '~/.ssh/config';
  const kh1 = home ? configPath(join(home, '.ssh', 'known_hosts')) : undefined;
  const kh2 = home ? configPath(join(home, '.ssh', 'known_hosts2')) : undefined;
  if (!user || (home && (!kh1 || !kh2))) return undefined;
  const system = platform === 'win32' ? '__PROGRAMDATA__/ssh/ssh_config' : '/etc/ssh/ssh_config';
  const lines = [`Include ${user}`, `Include ${system}`];
  if (kh1 && kh2) lines.push('Host *', `  UserKnownHostsFile ${kh1} ${kh2}`);
  lines.push('');
  return lines.join('\n');
}

/** Splits ssh -G's UserKnownHostsFile / GlobalKnownHostsFile value into
 * individual paths without splitting spaces inside absolute or ~/ paths. */
function splitKnownHostsPaths(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'none') return [];
  if (/^(?:\/|~\/|[A-Za-z]:[/\\])/.test(trimmed)) {
    return trimmed
      .split(/\s+(?=\/|~\/|[A-Za-z]:[/\\])/)
      .map((s) => s.trim())
      .filter((s) => s !== '' && s !== 'none');
  }
  return trimmed.split(/\s+/).filter((s) => s !== '' && s !== 'none');
}

/** What ssh -G says of a destination: the options asked. */
async function sshG(ssh: string, args: string[], cwd?: string, signal?: AbortSignal): Promise<Map<string, string> | undefined> {
  const r = await execa(ssh, ['-G', ...args], {
    reject: false,
    timeout: 5000,
    windowsHide: true,
    ...(cwd ? { cwd } : {}),
    cancelSignal: signal,
    stdin: 'ignore',
  });
  if (r.exitCode !== 0) return undefined;
  const out = new Map<string, string>();
  for (const line of String(r.stdout).split('\n')) {
    const i = line.indexOf(' ');
    if (i > 0) out.set(line.slice(0, i).toLowerCase(), line.slice(i + 1).trim());
  }
  return out;
}

/** A ProxyJump hop (`[ssh://][user@]host[:port]`, IPv6 in brackets) as ssh -G's
 * arguments, preserving `user@` via `-l` so `Match user` rules resolve as in
 * OpenSSH. */
export function hopArgs(hop: string): string[] | undefined {
  const m = /^(?:ssh:\/\/)?(?:([^@\s/]+)@)?(\[[^\]]+\]|[^:\s/]+)(?::(\d+))?$/i.exec(hop.trim());
  if (!m) return undefined;
  const user = m[1];
  const host = m[2]!.replace(/^\[|\]$/g, '');
  if (!host || host.startsWith('-') || user?.startsWith('-')) return undefined;
  const args: string[] = [];
  if (user) args.push('-l', user);
  if (m[3]) args.push('-p', m[3]);
  args.push('--', host);
  return args;
}

/** The names ssh checks the keys of targets under, and their jump hosts',
 * and the known hosts files the user's ssh reads for them, as the user's
 * own configuration resolves them (ssh -G); without ssh, nothing. */
export async function resolveTargets(
  ssh: string | undefined,
  targets: readonly string[],
  home: string,
  config?: HubSSHSpawnConfig,
): Promise<Resolved> {
  const names = new Set<string>();
  const files = new Set<string>();
  if (!ssh) return { names: [], files: [] };
  const cfgArgs = config?.args ?? [];
  const expand = (f: string) => (f.startsWith('~/') ? join(home, f.slice(2)) : f);
  const queue: Array<{ args: string[]; depth: number }> = targets.slice(0, MAX_TARGETS).map((t) => ({ args: ['--', t], depth: 0 }));
  const seen = new Set<string>();
  while (queue.length) {
    const { args, depth } = queue.shift()!;
    const key = args.join('\0');
    if (seen.has(key) || seen.size >= MAX_TARGETS * 2) continue;
    seen.add(key);
    const o = await sshG(ssh, [...cfgArgs, ...args], config?.cwd).catch(() => undefined);
    if (!o) continue;
    // ssh knows a host by its HostKeyAlias as it is, without the port.
    const alias = o.get('hostkeyalias');
    const host = o.get('hostname');
    const port = Number(o.get('port') ?? 22) || 22;
    if (alias && alias !== 'none') names.add(alias);
    else if (host) names.add(knownName(host, port));
    for (const k of ['userknownhostsfile', 'globalknownhostsfile'])
      for (const f of splitKnownHostsPaths(o.get(k) ?? '')) files.add(expand(f));
    const jump = o.get('proxyjump');
    if (jump && jump !== 'none' && depth < MAX_HOPS) {
      const hops = jump
        .split(',')
        .map((h) => h.trim())
        .filter(Boolean);
      for (let i = 0; i < hops.length; i++) {
        const a = hopArgs(hops[i]!);
        if (!a) continue;
        // Multi-hop `ProxyJump h1,h2`: OpenSSH runs `ssh -J h1 ... h2`,
        // which suppresses `CanonicalizeHostname yes` on `h2` and overrides
        // any config `ProxyJump` on `h2`.
        const prior = hops.slice(0, i).filter((h) => hopArgs(h) !== undefined);
        const nextArgs = prior.length ? ['-J', prior.join(','), ...a] : a;
        queue.push({ args: nextArgs, depth: depth + 1 });
      }
    }
  }
  return { names: [...names], files: [...files] };
}

export class HubSSH {
  /** The hub's known hosts file, beside its settings. */
  readonly knownHosts: string;
  /** The config file every ssh of the hub reads; '' when it could not be
   * written (ssh then reads the user's, as before this release). */
  readonly config: string;
  private started: Promise<void> = Promise.resolve();
  private readonly logger: Logger;
  /** What the config file says, and the private directory it is in (the
   * control directory; '' beside the settings). */
  private text = '';
  private privateDir = '';

  /** settingsFile: the hub's settings file ('' for none: no files, ssh as
   * the user's); controlDir: where the config file goes when given. */
  constructor(settingsFile: string, controlDir: string, logger: Logger) {
    this.logger = logger;
    this.knownHosts = settingsFile ? join(dirname(settingsFile), 'known_hosts') : '';
    let config = '';
    if (this.knownHosts) {
      let home = '';
      try {
        home = userHomeDir();
      } catch {
        // ssh's own ~
      }
      const text = sshConfigText(this.knownHosts, process.platform, home ? join(home, '.ssh', 'config') : undefined);
      const file = join(controlDir || dirname(settingsFile), 'ssh_config');
      try {
        if (!text) throw new Error(`its path cannot be written in ssh's configuration: ${this.knownHosts}`);
        writePrivateText(file, text);
        config = file;
        this.text = text;
        this.privateDir = process.platform === 'win32' ? '' : controlDir;
      } catch (e) {
        logger(`ssh: the hub's own ssh configuration is not written, so ssh uses yours and your known hosts: ${(e as Error).message}`);
      }
    }
    this.config = config;
  }

  /** Ensures the config file (and its private directory, when POSIX) is intact
   * before spawning ssh. */
  private ensureConfig(): void {
    if (!this.config) return;
    if (this.privateDir) {
      for (const d of [dirname(this.privateDir), this.privateDir]) {
        try {
          mkdirSync(d, { mode: 0o700 });
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        }
        checkPrivateDir(d);
      }
      let same = false;
      try {
        const st = lstatSync(this.config);
        same = st.isFile() && st.uid === process.getuid!() && (st.mode & 0o077) === 0 && readFileSync(this.config, 'utf8') === this.text;
      } catch {
        // gone: written again
      }
      if (!same) writePrivateText(this.config, this.text);
      return;
    }
    if (!this.text) return;
    let same = false;
    try {
      const st = lstatSync(this.config);
      same = st.isFile() && readFileSync(this.config, 'utf8') === this.text;
    } catch {
      // gone or unreadable: written again
    }
    if (!same) writePrivateText(this.config, this.text);
  }

  /** The options every ssh the hub runs takes first. The config file is
   * checked first: ssh does not check a -F file's owner or mode, and a
   * cleaner of /tmp may remove the control directory while the hub runs,
   * which another user could then make again. A directory that is not the
   * user's alone refuses the ssh (throws); a file that is not as written
   * is written again. */
  args(): string[] {
    if (!this.config) return [];
    this.ensureConfig();
    return ['-F', this.config];
  }

  /** Like args(), plus `cwd` when the config path contains whitespace or
   * metacharacters that OpenSSH's unquoted ProxyJump command would split
   * (notably Windows %USERPROFILE% usernames with spaces). */
  spawnConfig(): HubSSHSpawnConfig {
    if (!this.config) return { args: [] };
    this.ensureConfig();
    if (sshConfigNeedsRelative(this.config)) {
      return { args: ['-F', basename(this.config)], cwd: dirname(this.config) };
    }
    return { args: ['-F', this.config] };
  }

  /** Starts the one-time import of the known hosts of the hub's machines'
   * targets (and their jump hosts) from the user's files; ready() waits
   * for it. */
  start(targets: () => readonly string[]): void {
    if (!this.config) return;
    this.started = (async () => {
      const ssh = findSSH();
      if (!ssh) this.logger(`ssh: there is no ssh on this computer; ssh machines cannot be reached until it is installed`);
      if (existsSync(this.knownHosts)) return;
      let importCfg: string | undefined;
      try {
        const home = userHomeDir();
        const list = targets();
        let spawnCfg: HubSSHSpawnConfig | undefined;
        if (ssh && list.length > 0) {
          const text = sshImportConfigText(home, process.platform);
          if (text) {
            this.ensureConfig();
            importCfg = join(dirname(this.config), `ssh_import.${process.pid}.${randomBytes(4).toString('hex')}`);
            writePrivateText(importCfg, text);
            spawnCfg = sshConfigNeedsRelative(importCfg)
              ? { args: ['-F', basename(importCfg)], cwd: dirname(importCfg) }
              : { args: ['-F', importCfg] };
          }
        }
        const resolved = await resolveTargets(ssh, list, home, spawnCfg);
        const header = `# ${NAME}'s hub trusts these hosts' keys; ssh adds those you accept in the app.`;
        const r = importKnownHosts(this.knownHosts, resolved, header);
        if (r.made) this.logger(`ssh: the hub keeps its own known hosts in ${this.knownHosts}; ${r.lines} lines were taken from yours`);
      } catch (e) {
        this.logger(`ssh: the known hosts were not taken from yours: ${(e as Error).message}`);
        // The file is there all the same, private, for ssh to add to.
        try {
          if (!existsSync(this.knownHosts)) writePrivateText(this.knownHosts, `# ${NAME}'s hub trusts these hosts' keys.\n`);
        } catch {
          // ssh makes it
        }
      } finally {
        if (importCfg) rmSync(importCfg, { force: true });
      }
    })();
  }

  /** Resolves once the known hosts file is there to read. */
  ready(): Promise<void> {
    return this.started;
  }
}

/** The hub's ssh setup for a namespace's instance (its settings beside it). */
export function hubSSHFor(nodeInstance: string, controlDir: string, logger: Logger): HubSSH {
  let settingsFile = '';
  try {
    settingsFile = settingsPath(userHomeDir(), nodeInstance);
  } catch {
    // no home: ssh as the user's
  }
  return new HubSSH(settingsFile, controlDir, logger);
}

/** Writes text to a file private to the user (0600), by a rename. */
function writePrivateText(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
  if (process.platform !== 'win32') chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

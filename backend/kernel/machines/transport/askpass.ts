import { executable } from '#shared/host/executable.ts';
// A sign-in to an ssh target that the hub answers ssh's questions of: ssh
// runs on the hub's host without a terminal and asks through the
// `ssh-askpass` command of this executable (askpass-client.ts), which passes
// each prompt to the hub over a socket of the sign-in in the private
// directory of ssh's control sockets (0700; the socket 0600, behind a token
// only that ssh's environment holds). The hub answers with what a page's
// user typed or with a secret they saved (features/machines/sshlogin.ts).
// The control master the sign-in leaves is reused by the BatchMode
// connections that follow, as after a login in the authentication terminal.
// A secret is never part of a command line, a file or a log.
//
// ssh's question whether to trust a host's key it has never seen goes to
// the page too, with the key's fingerprint, when the sign-in asks for it
// (hostKeys): the hub answers ssh's own "yes" only, never the page's words,
// and ssh adds the key to the hub's known hosts (hubssh.ts). Only a
// question about the target or one of its ProxyJump hops is asked (an ssh a
// ProxyCommand runs reads the user's files, not the hub's); any other host
// key question (a key that changed, an address that differs, a key of
// another type) is refused, and ssh refuses a changed key without asking.
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASKPASS_CMD, ASKPASS_SOCK, ASKPASS_TOKEN, type AskpassReply, type AskpassRequest } from './askpass-client.ts';
import { AuthRequiredError, remoteSh, shQuote, sshArgs } from './ssh.ts';
import { findSSH, resolveTargets, type HubSSH, type HubSSHSpawnConfig } from './hubssh.ts';
import { userHomeDir } from '#shared/host/hostdirs.ts';

/** What ssh asks for: the account's password (also through
 * keyboard-interactive), a private key's passphrase, whether to trust a
 * host key, or anything else (a one-time code, a server's own question). */
export type PromptKind = 'password' | 'passphrase' | 'hostkey' | 'other';

export interface Prompt {
  kind: PromptKind;
  /** ssh's prompt, word for word. */
  text: string;
  /** A host key question about a key never seen: the host as ssh names it
   * and the key's fingerprint (unknownHost). */
  hostKey?: HostKeyQuestion;
}

export interface HostKeyQuestion {
  host: string;
  /** SHA256:…, as ssh and ssh-keygen show it. */
  fingerprint: string;
}

/** What ssh asks about a host whose key it has never seen ("The
 * authenticity of host '…' can't be established. … key fingerprint is
 * SHA256:…"), with one fingerprint; undefined for any other question. */
export function unknownHost(text: string): HostKeyQuestion | undefined {
  const host = /authenticity of host '([^'\n]{1,300})' can't be established/i.exec(text)?.[1];
  const prints = [...text.matchAll(/SHA256:[A-Za-z0-9+/]{43}(?![A-Za-z0-9+/])/g)].map((m) => m[0]);
  // A key of another type for a host whose key is known ("but keys of
  // different type are already known") is no key never seen: someone
  // between the hub and the machine may offer it.
  if (!host || prints.length !== 1 || /differs|changed|warning|different type|already known/i.test(text)) return undefined;
  return { host, fingerprint: prints[0]! };
}

/** The only answer the hub gives to a host key question: ssh's word for
 * trusting the key. */
export const TRUST_HOST_KEY = 'yes';

/** The kind of ssh's prompt text (hint: SSH_ASKPASS_PROMPT). OpenSSH's
 * prompts are not translated; a server's own wording of a password prompt
 * that is none of these is "other". */
export function classifyPrompt(text: string, hint = ''): PromptKind {
  const s = text.trim();
  if (hint === 'confirm' || /\(yes\/no(\/\[fingerprint\])?\)\??$/i.test(s) || /continue connecting/i.test(s)) return 'hostkey';
  // A key's passphrase, and ssh asking again after a wrong one.
  if (/^(enter passphrase|bad passphrase, try again) for /i.test(s)) return 'passphrase';
  if (/'s password:$/i.test(s) || /^(\([^)]*\)\s*)?password( for \S+)?:$/i.test(s)) return 'password';
  return 'other';
}

/** Why a sign-in failed: the server refused what was offered (denied), the
 * host's key is unknown or changed, which only the user's own ssh settles
 * (host_key), it took too long (timeout), it was cancelled, or ssh failed
 * otherwise (failed, with ssh's last words in detail). */
export type LoginCode = 'denied' | 'host_key' | 'timeout' | 'cancelled' | 'failed';

export interface LoginResult {
  ok: boolean;
  code?: LoginCode;
  /** ssh's last words; never a secret. */
  detail?: string;
}

export interface LoginOptions {
  target: string;
  /** Answers a prompt; null refuses it (ssh goes on without an answer). A
   * host key question is asked only with hostKeys, and only TRUST_HOST_KEY
   * answers it. */
  ask: (p: Prompt) => Promise<string | null>;
  /** Asks about a host key never seen (unknownHost) rather than refusing it. */
  hostKeys?: boolean;
  signal?: AbortSignal;
  /** How long the sign-in may take in all. */
  timeoutMs?: number;
  /** How often ssh asks for the password (NumberOfPasswordPrompts); ssh's
   * own number without. */
  tries?: number;
}

export interface AskpassOptions {
  /** The private directory of ssh's control sockets (controldir.ts). */
  dir: string;
  /** The hub's own ssh configuration (hubssh.ts), read before a sign-in. */
  hubSSH?: Pick<HubSSH, 'args' | 'ready'> & Partial<Pick<HubSSH, 'spawnConfig'>>;
  /** Tests: another ssh, another command line of the askpass command. */
  ssh?: string;
  command?: readonly string[];
}

/** A dial of an ssh machine that may sign in by itself: when ssh could
 * not authenticate without the user (AuthRequiredError), login gets one
 * try (with a secret the user saved), and when it says ssh authenticated
 * the dial runs once more. Without a login, when it did not sign in or
 * failed, or after the second dial, the dial's own failure stands: the
 * machine asks its user as before, and nothing is tried again here. */
export async function dialWithLogin<T>(
  dial: () => Promise<T>,
  login: (() => Promise<boolean>) | undefined,
  signal?: AbortSignal,
): Promise<T> {
  try {
    return await dial();
  } catch (e) {
    if (!(e instanceof AuthRequiredError) || !login || signal?.aborted) throw e;
    if (!(await login().catch(() => false)) || signal?.aborted) throw e;
  }
  return dial();
}

const MAX_REQUEST = 16 << 10;
const DEFAULT_TIMEOUT_MS = 3 * 60_000;

/** The command line that runs this build's `ssh-askpass`: the compiled
 * executable, or bun with the entry module of a run from the sources. */
function selfAskpass(): string[] {
  if ((globalThis as { Bun?: { isStandaloneExecutable?: boolean } }).Bun?.isStandaloneExecutable) return [executable(), ASKPASS_CMD];
  return [process.execPath, fileURLToPath(new URL('../../../hosts/bun/main.ts', import.meta.url)), ASKPASS_CMD];
}

const sameToken = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

const lastLines = (s: string, n: number) => s.trim().split('\n').slice(-n).join('\n').trim();

export class Askpass {
  private readonly o: AskpassOptions;
  private scriptPath = '';

  constructor(o: AskpassOptions) {
    this.o = o;
  }

  /** Whether the hub can sign in at all: ssh shares connections here (not
   * on Windows), so what a sign-in opens is there for what follows. */
  get supported(): boolean {
    return this.o.dir !== '';
  }

  /** The program SSH_ASKPASS names: ssh takes a path, not a command line,
   * so a script in the private directory runs the command. Written once,
   * put in place by a rename. */
  private script(): string {
    if (this.scriptPath) return this.scriptPath;
    const path = join(this.o.dir, 'askpass');
    const tmp = `${path}.${randomBytes(4).toString('hex')}`;
    const command = (this.o.command ?? selfAskpass()).map(shQuote).join(' ');
    writeFileSync(tmp, `#!/bin/sh\nexec ${command} "$@"\n`, { mode: 0o700 });
    chmodSync(tmp, 0o700);
    renameSync(tmp, path);
    this.scriptPath = path;
    return path;
  }

  /** Signs in to o.target: runs ssh until it has authenticated (and left
   * its control master) or failed, answering its prompts through o.ask. */
  async login(o: LoginOptions): Promise<LoginResult> {
    if (!this.supported) return { ok: false, code: 'failed', detail: 'ssh shares no connections on this host' };
    if (o.signal?.aborted) return { ok: false, code: 'cancelled' };
    const token = randomBytes(24).toString('hex');
    const sock = join(this.o.dir, `ap-${randomBytes(4).toString('hex')}.sock`);
    let hostKeyAsked = false;
    let sshCfg: HubSSHSpawnConfig = { args: [] };
    // The names ssh checks the target's and its hops' keys under, resolved
    // at the first host key question with the exact config ssh was spawned with.
    let names: Promise<Set<string>> | undefined;
    const ownHost = async (q: HostKeyQuestion): Promise<boolean> => {
      names ??= (async () => {
        let home = '';
        try {
          home = userHomeDir();
        } catch {
          // ~ unexpanded
        }
        const r = await resolveTargets(this.o.ssh ?? findSSH(), [o.target], home, sshCfg);
        return new Set(r.names.map((n) => n.toLowerCase()));
      })().catch(() => new Set<string>());
      const host = q.host.split(' (')[0]!.trim().toLowerCase();
      return (await names).has(host);
    };
    const conns = new Set<Socket>();
    const server = createServer((c) => {
      conns.add(c);
      c.once('close', () => conns.delete(c));
      c.on('error', () => {});
      let buf = '';
      let taken = false;
      c.setEncoding('utf8');
      const reply = (r: AskpassReply) => c.end(JSON.stringify(r) + '\n');
      c.on('data', (d: string) => {
        if (taken) return;
        buf += d;
        const nl = buf.indexOf('\n');
        if (nl < 0) {
          if (buf.length > MAX_REQUEST) c.destroy();
          return;
        }
        taken = true;
        let req: AskpassRequest;
        try {
          req = JSON.parse(buf.slice(0, nl)) as AskpassRequest;
        } catch {
          return c.destroy();
        }
        if (typeof req?.token !== 'string' || typeof req.prompt !== 'string' || !sameToken(req.token, token)) return c.destroy();
        const hint = typeof req.hint === 'string' ? req.hint : '';
        const kind = classifyPrompt(req.prompt, hint);
        // A notice wants no answer. A host key question is asked only when
        // it is about a key never seen and the sign-in takes such questions;
        // then ssh's own "yes" is the only answer given.
        if (kind === 'hostkey') hostKeyAsked = true;
        const hostKey = kind === 'hostkey' && o.hostKeys ? unknownHost(req.prompt) : undefined;
        if ((kind === 'hostkey' && !hostKey) || hint === 'none') return reply({ ok: false });
        (hostKey ? ownHost(hostKey) : Promise.resolve(true))
          .then((ours) => (ours ? o.ask({ kind, text: req.prompt.trim(), ...(hostKey ? { hostKey } : {}) }) : null))
          .then(
            (value) => {
              if (value === null || (hostKey && value !== TRUST_HOST_KEY)) return reply({ ok: false });
              if (hostKey) hostKeyAsked = false;
              reply({ ok: true, value });
            },
            () => reply({ ok: false }),
          );
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(sock, () => resolve());
    });
    try {
      chmodSync(sock, 0o600);
      await this.o.hubSSH?.ready();
      sshCfg = this.o.hubSSH?.spawnConfig ? this.o.hubSSH.spawnConfig() : { args: this.o.hubSSH?.args() ?? [] };
      const args = [
        ...sshArgs(this.o.dir, false, sshCfg.args),
        ...(o.tries ? ['-o', `NumberOfPasswordPrompts=${o.tries}`] : []),
        '-x',
        '-T',
        '--',
        o.target,
        remoteSh('exit 0'),
      ];
      const p = spawn(this.o.ssh ?? 'ssh', args, {
        // No terminal and no input: ssh asks through SSH_ASKPASS only
        // (forced since OpenSSH 8.4; before, used without a terminal when
        // DISPLAY is set).
        stdio: ['ignore', 'ignore', 'pipe'],
        detached: true,
        windowsHide: true,
        ...(sshCfg.cwd ? { cwd: sshCfg.cwd } : {}),
        env: {
          ...process.env,
          SSH_ASKPASS: this.script(),
          SSH_ASKPASS_REQUIRE: 'force',
          DISPLAY: process.env.DISPLAY || ':0',
          [ASKPASS_SOCK]: sock,
          [ASKPASS_TOKEN]: token,
        },
      });
      let err = '';
      p.stderr!.setEncoding('utf8').on('data', (c: string) => (err = (err + c).slice(-4000)));
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        p.kill();
      }, o.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      const onAbort = () => p.kill();
      o.signal?.addEventListener('abort', onAbort, { once: true });
      // ssh's exit, not the end of its output: the control master it left
      // behind may hold the pipe.
      const code = await new Promise<number | null>((resolve) => {
        p.once('error', (e) => {
          err += `\n${e.message}`;
          resolve(null);
        });
        p.once('exit', (c) => resolve(c));
      });
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      p.stderr!.destroy();
      if (code === 0) return { ok: true };
      if (o.signal?.aborted) return { ok: false, code: 'cancelled' };
      if (timedOut) return { ok: false, code: 'timeout' };
      const s = err.toLowerCase();
      const detail = lastLines(err, 3);
      if (hostKeyAsked || s.includes('host key verification failed') || s.includes('remote host identification has changed'))
        return { ok: false, code: 'host_key', detail };
      if (s.includes('permission denied') || s.includes('too many authentication failures')) return { ok: false, code: 'denied', detail };
      return { ok: false, code: 'failed', detail };
    } finally {
      for (const c of conns) c.destroy();
      server.close();
      rmSync(sock, { force: true });
    }
  }
}

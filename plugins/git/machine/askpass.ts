// Per-run SSH askpass bridge on the machine side for explicit user-initiated
// Git remote operations (docs/features/31-git.md, SECURITY.md).
//
// Each interactive run binds its own 0600 Unix socket `ga-<8hex>` in the
// instance's private 0700 runtime directory (well under macOS's 104-byte Unix
// socket path limit), authenticates every caller with OS peer UID credentials
// and a 24-byte random hex token compared via timingSafeEqual, refuses notice
// prompts (hint === "none") and changed/ambiguous host keys without prompting,
// answers unseen host keys only with SSH's literal TRUST_HOST_KEY ("yes") upon
// exact prompt id + fingerprint confirmation, and unconditionally closes client
// sockets and unlinks the socket in close()/finally.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { Server, Socket } from 'node:net';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { executable } from '../../../backend/shared/host/executable.ts';
import { UNIX_PATH_BYTES } from '../../../backend/shared/host/hostdirs.ts';
import {
  ASKPASS_CMD,
  ASKPASS_SOCK,
  ASKPASS_TOKEN,
  TRUST_HOST_KEY,
  classifyPrompt,
  unknownHost,
  type AskpassReply,
  type AskpassRequest,
  type HostKeyQuestion,
  type PromptKind,
} from '../../../backend/shared/lib/sshAskpass.ts';
import { listenUnix, type PeerCred } from '../../../backend/machine/sockets.ts';
import { peerCred, socketFd } from '../../../backend/machine/sys/proc.ts';

const MAX_REQUEST = 16 << 10;

const shQuote = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

function selfAskpass(): string[] {
  if ((globalThis as { Bun?: { isStandaloneExecutable?: boolean } }).Bun?.isStandaloneExecutable) {
    return [executable(), ASKPASS_CMD];
  }
  return [process.execPath, fileURLToPath(new URL('../../../backend/hosts/bun/main.ts', import.meta.url)), ASKPASS_CMD];
}

function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** A single SSH prompt emitted to the hub/UI for one remote Git operation. */
export interface GitAskpassPrompt {
  readonly id: string;
  readonly kind: PromptKind;
  readonly text: string;
  readonly hostKey?: HostKeyQuestion;
}

/** The hub/UI's response to one prompt. */
export type GitAskpassDecision =
  | { readonly kind: 'answer'; readonly id: string; readonly value: string }
  | { readonly kind: 'acceptHostKey'; readonly id: string; readonly fingerprint: string }
  | { readonly kind: 'decline'; readonly id: string };

export interface GitAskpassOptions {
  /** Instance private 0700 run directory (`ctx.run`). */
  runDir: string;
  /** Answers one classified prompt (secret/other or unseen host key). */
  ask: (prompt: GitAskpassPrompt) => Promise<GitAskpassDecision>;
  /** Override the executable invoked by `git-askpass` (tests). */
  command?: readonly string[];
  /** Override peer credential inspection (tests). */
  peerCred?: (c: Socket) => PeerCred;
  /** Override expected peer UID (tests). */
  expectedUid?: number;
}

/** Atomically writes the 0700 `git-askpass` wrapper in `runDir` via temp+rename. */
export function ensureGitAskpassScript(runDir: string, command?: readonly string[]): string {
  const path = posix.join(runDir, 'git-askpass');
  const tmp = `${path}.${randomBytes(4).toString('hex')}`;
  const argv = (command ?? selfAskpass()).map(shQuote).join(' ');
  writeFileSync(tmp, `#!/bin/sh\nexec ${argv} "$@"\n`, { mode: 0o700 });
  chmodSync(tmp, 0o700);
  renameSync(tmp, path);
  return path;
}

export class GitAskpass {
  readonly sock: string;
  readonly script: string;
  readonly token: string;
  private readonly server: Server;
  private readonly conns = new Set<Socket>();
  private readonly isClosed: () => boolean;
  private readonly markClosed: () => void;
  private readonly wasHostKeyRefused: () => boolean;

  private constructor(
    sock: string,
    script: string,
    token: string,
    server: Server,
    conns: Set<Socket>,
    hooks: { isClosed: () => boolean; markClosed: () => void; wasHostKeyRefused: () => boolean },
  ) {
    this.sock = sock;
    this.script = script;
    this.token = token;
    this.server = server;
    this.conns = conns;
    this.isClosed = hooks.isClosed;
    this.markClosed = hooks.markClosed;
    this.wasHostKeyRefused = hooks.wasHostKeyRefused;
  }

  /** Whether an unsafe/changed or declined SSH host key prompt was refused. */
  get hostKeyRefused(): boolean {
    return this.wasHostKeyRefused();
  }

  /** Opens a per-run 0600 `ga-<8hex>` askpass server in `opts.runDir`. */
  static async open(opts: GitAskpassOptions): Promise<GitAskpass> {
    const script = ensureGitAskpassScript(opts.runDir, opts.command);
    const token = randomBytes(24).toString('hex');
    const sock = posix.join(opts.runDir, `ga-${randomBytes(4).toString('hex')}`);
    if (Buffer.byteLength(sock) > UNIX_PATH_BYTES) {
      throw new Error(`git askpass socket path exceeds ${UNIX_PATH_BYTES} bytes: ${sock}`);
    }
    const readCred = opts.peerCred ?? ((s: Socket) => peerCred(socketFd(s)));
    const expectedUid = opts.expectedUid ?? process.getuid!();
    const conns = new Set<Socket>();
    let closed = false;
    let hostKeyRefused = false;

    const { server } = await listenUnix(
      sock,
      (c) => {
        if (closed) {
          c.destroy();
          return;
        }
        conns.add(c);
        c.once('close', () => conns.delete(c));
        c.on('error', () => {});

        // Verify peer UID before reading any bytes from the socket.
        let cred: PeerCred;
        try {
          cred = readCred(c);
        } catch {
          c.destroy();
          return;
        }
        if (cred.uid !== expectedUid) {
          c.destroy();
          return;
        }

        let buf = '';
        let taken = false;
        c.setEncoding('utf8');
        const reply = (r: AskpassReply) => {
          if (!c.destroyed) c.end(JSON.stringify(r) + '\n');
        };
        c.on('data', (chunk: string) => {
          if (taken || closed) return;
          buf += chunk;
          if (Buffer.byteLength(buf) > MAX_REQUEST) {
            c.destroy();
            return;
          }
          const nl = buf.indexOf('\n');
          if (nl < 0) return;
          taken = true;
          let req: AskpassRequest;
          try {
            req = JSON.parse(buf.slice(0, nl)) as AskpassRequest;
          } catch {
            c.destroy();
            return;
          }
          if (typeof req?.token !== 'string' || typeof req.prompt !== 'string' || !sameToken(req.token, token)) {
            c.destroy();
            return;
          }
          const hint = typeof req.hint === 'string' ? req.hint : '';
          if (hint === 'none') {
            reply({ ok: false });
            return;
          }
          const kind = classifyPrompt(req.prompt, hint);
          const hostKey = kind === 'hostkey' ? unknownHost(req.prompt) : undefined;
          if (kind === 'hostkey' && !hostKey) {
            hostKeyRefused = true;
            reply({ ok: false });
            return;
          }
          const id = randomBytes(8).toString('hex');
          const prompt: GitAskpassPrompt = {
            id,
            kind,
            text: req.prompt.trim(),
            ...(hostKey ? { hostKey } : {}),
          };
          void opts.ask(prompt).then(
            (decision) => {
              if (closed) return reply({ ok: false });
              if (hostKey) {
                if (decision.kind === 'acceptHostKey' && decision.id === id && decision.fingerprint === hostKey.fingerprint) {
                  reply({ ok: true, value: TRUST_HOST_KEY });
                } else {
                  hostKeyRefused = true;
                  reply({ ok: false });
                }
                return;
              }
              if (decision.kind === 'answer' && decision.id === id && typeof decision.value === 'string') {
                reply({ ok: true, value: decision.value });
                return;
              }
              reply({ ok: false });
            },
            () => {
              if (hostKey) hostKeyRefused = true;
              reply({ ok: false });
            },
          );
        });
        c.resume();
      },
      'exclusive',
    );
    return new GitAskpass(sock, script, token, server, conns, {
      isClosed: () => closed,
      markClosed: () => {
        closed = true;
      },
      wasHostKeyRefused: () => hostKeyRefused,
    });
  }

  /** Environment overrides for one interactive remote git run. Leaves
   * GIT_ASKPASS empty so Git never routes HTTPS prompts into SSH_ASKPASS,
   * while preserving user GIT_SSH / GIT_SSH_COMMAND / SSH_AUTH_SOCK. */
  env(base: Record<string, string>): Record<string, string> {
    return {
      GIT_ASKPASS: '',
      SSH_ASKPASS: this.script,
      SSH_ASKPASS_REQUIRE: 'force',
      DISPLAY: base.DISPLAY || ':0',
      [ASKPASS_SOCK]: this.sock,
      [ASKPASS_TOKEN]: this.token,
    };
  }

  /** Destroys all client sockets, closes the server, and removes the socket file. */
  close(): void {
    if (this.isClosed()) return;
    this.markClosed();
    for (const c of this.conns) c.destroy();
    this.conns.clear();
    try {
      this.server.close();
    } catch {
      // already closed
    }
    rmSync(this.sock, { force: true });
  }
}

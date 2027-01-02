// Shared SSH askpass wire protocol, client command (`ssh-askpass`), and
// prompt classifiers reused by both machine SSH sign-in
// (`backend/kernel/machines/transport/askpass.ts`) and interactive Git SSH
// remote operations (`plugins/git/machine/askpass.ts`). Zero hub dependencies.
import { connect } from 'node:net';
import { env } from './brand.ts';

/** Environment variable naming the Unix socket an askpass client answers on. */
export const ASKPASS_SOCK = env('ASKPASS_SOCK');
/** Environment variable carrying the per-run authentication token. */
export const ASKPASS_TOKEN = env('ASKPASS_TOKEN');
/** Subcommand name on the executable's command line. */
export const ASKPASS_CMD = 'ssh-askpass';

/** A prompt as the askpass command passes it on: ssh's text and
 * SSH_ASKPASS_PROMPT ("confirm" for a yes/no question, "none" for a notice,
 * else ""). */
export interface AskpassRequest {
  token: string;
  prompt: string;
  hint: string;
}

export interface AskpassReply {
  ok: boolean;
  value?: string;
}

/** What ssh asks for: the account's password (also through
 * keyboard-interactive), a private key's passphrase, whether to trust a
 * host key, or anything else (a one-time code, a server's own question). */
export type PromptKind = 'password' | 'passphrase' | 'hostkey' | 'other';

export interface HostKeyQuestion {
  host: string;
  /** SHA256:…, as ssh and ssh-keygen show it. */
  fingerprint: string;
}

export interface Prompt {
  kind: PromptKind;
  /** ssh's prompt, word for word. */
  text: string;
  /** A host key question about a key never seen: the host as ssh names it
   * and the key's fingerprint (unknownHost). */
  hostKey?: HostKeyQuestion;
}

/** The only answer given to an unseen host key question: ssh's word for
 * trusting the key. */
export const TRUST_HOST_KEY = 'yes';

/** What ssh asks about a host whose key it has never seen ("The
 * authenticity of host '…' can't be established. … key fingerprint is
 * SHA256:…"), with one fingerprint; undefined for any other question. */
export function unknownHost(text: string): HostKeyQuestion | undefined {
  const host = /authenticity of host '([^'\n]{1,300})' can't be established/i.exec(text)?.[1];
  const prints = [...text.matchAll(/SHA256:[A-Za-z0-9+/]{43}(?![A-Za-z0-9+/])/g)].map((m) => m[0]);
  // A key of another type for a host whose key is known ("but keys of
  // different type are already known") is no key never seen: someone
  // between the client and the host may offer it.
  if (!host || prints.length !== 1 || /differs|changed|warning|different type|already known/i.test(text)) return undefined;
  return { host, fingerprint: prints[0]! };
}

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

/** A user's answer may take minutes (the askpass server bounds it). */
const ANSWER_TIMEOUT_MS = 10 * 60_000;
const MAX_REPLY = 64 << 10;

/** Runs the `ssh-askpass` command: 0 with the answer on standard output, 1
 * without one. */
export async function askpassCommand(argv: string[], e: NodeJS.ProcessEnv = process.env): Promise<number> {
  const sock = e[ASKPASS_SOCK] ?? '';
  const token = e[ASKPASS_TOKEN] ?? '';
  if (!sock || !token) return 1;
  const req: AskpassRequest = { token, prompt: argv[0] ?? '', hint: e.SSH_ASKPASS_PROMPT ?? '' };
  const reply = await new Promise<AskpassReply>((resolve) => {
    const c = connect(sock);
    let buf = '';
    const done = (r: AskpassReply) => {
      clearTimeout(timer);
      c.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => done({ ok: false }), ANSWER_TIMEOUT_MS);
    c.setEncoding('utf8');
    c.once('connect', () => c.write(JSON.stringify(req) + '\n'));
    c.on('data', (d: string) => {
      buf += d;
      const nl = buf.indexOf('\n');
      if (nl < 0) {
        if (buf.length > MAX_REPLY) done({ ok: false });
        return;
      }
      try {
        const r = JSON.parse(buf.slice(0, nl)) as AskpassReply;
        done(r && r.ok === true && typeof r.value === 'string' ? { ok: true, value: r.value } : { ok: false });
      } catch {
        done({ ok: false });
      }
    });
    c.once('error', () => done({ ok: false }));
    c.once('close', () => done({ ok: false }));
  });
  if (!reply.ok) return 1;
  await new Promise<void>((r) => process.stdout.write(reply.value + '\n', () => r()));
  return 0;
}

// The `ssh-askpass` command: what ssh on the hub's host runs to ask for a
// password, a key's passphrase or another answer during a sign-in the hub
// started (askpass.ts). It passes ssh's prompt to the hub over the sign-in's
// socket and prints the answer for ssh to read; without one it fails, and
// ssh goes on as if nobody answered. It imports nothing of the hub.
import { connect } from 'node:net';
import { env } from '#shared/lib/brand.ts';

/** The environment of a sign-in's ssh: the socket to ask on and the
 * sign-in's token. */
export const ASKPASS_SOCK = env('ASKPASS_SOCK');
export const ASKPASS_TOKEN = env('ASKPASS_TOKEN');
/** The command's name on the executable's command line. */
export const ASKPASS_CMD = 'ssh-askpass';

/** A prompt as the command passes it on: ssh's text and SSH_ASKPASS_PROMPT
 * ("confirm" for a yes/no question, "none" for a notice, else ""). */
export interface AskpassRequest {
  token: string;
  prompt: string;
  hint: string;
}

export interface AskpassReply {
  ok: boolean;
  value?: string;
}

/** A user's answer may take minutes (askpass.ts bounds it). */
const ANSWER_TIMEOUT_MS = 10 * 60_000;
const MAX_REPLY = 64 << 10;

/** Runs the command: 0 with the answer on standard output, 1 without one. */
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

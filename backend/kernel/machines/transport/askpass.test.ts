// The sign-in the hub answers ssh's prompts of: what each prompt is, that
// ssh's answers come only through the sign-in's socket and token, that a
// host key is never answered, and how a sign-in's end is told.
import { describe, expect, test } from 'bun:test';
import { readdirSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { Askpass, classifyPrompt, dialWithLogin, type Prompt } from './askpass.ts';
import { AuthRequiredError } from './ssh.ts';
import { ASKPASS_SOCK, ASKPASS_TOKEN } from './askpass-client.ts';
import { fakeSSH, OTP_PROMPT, PASSPHRASE_PROMPT, PASSWORD_PROMPT } from './testdata/fakessh.ts';

test('prompts', () => {
  const kinds = (list: Array<[string, string?]>) => list.map(([t, hint]) => classifyPrompt(t, hint));
  expect(
    kinds([
      ["u@gpu's password: "],
      ['Password:'],
      ['(u@gpu) Password: '],
      ['Password for u@gpu:'],
      ["Enter passphrase for key '/home/u/.ssh/id_ed25519': "],
      ['Enter passphrase for /home/u/.ssh/id_rsa: '],
      ['(u@gpu) Verification code: '],
      ['Duo two-factor login for u\nPasscode or option (1-1): '],
      ['One-time password (OATH) for `u`: '],
      ["The authenticity of host 'gpu' can't be established.\nAre you sure you want to continue connecting (yes/no/[fingerprint])? "],
      ['anything', 'confirm'],
      ['Your password has expired. New password: '],
    ]),
  ).toEqual([
    'password',
    'password',
    'password',
    'password',
    'passphrase',
    'passphrase',
    'other',
    'other',
    'other',
    'hostkey',
    'hostkey',
    'other',
  ]);
});

// The dial that may sign in by itself: one try of the saved sign-in per
// dial, only when ssh asked for the user, and never a third dial.
test('a dial signs in with a saved secret at most once', async () => {
  const auth = () => new AuthRequiredError('Permission denied (publickey,password).');
  const run = async (dials: Array<Error | string>, login?: () => Promise<boolean>, signal?: AbortSignal) => {
    let n = 0;
    let logins = 0;
    const r = await dialWithLogin(
      async () => {
        const d = dials[n++];
        if (d instanceof Error) throw d;
        return d;
      },
      login && (() => (logins++, login())),
      signal,
    ).catch((e) => e as Error);
    return [r instanceof Error ? r.constructor.name : r, n, logins];
  };
  const yes = async () => true;
  expect(await run(['session'], yes)).toEqual(['session', 1, 0]);
  expect(await run([auth(), 'session'], yes)).toEqual(['session', 2, 1]);
  // Not signed in, a login that throws, none at all: the dial's failure, no second dial.
  expect(await run([auth(), 'session'], async () => false)).toEqual(['AuthRequiredError', 1, 1]);
  expect(await run([auth(), 'session'], () => Promise.reject(new Error('x')))).toEqual(['AuthRequiredError', 1, 1]);
  expect(await run([auth(), 'session'])).toEqual(['AuthRequiredError', 1, 0]);
  // Another failure is no reason to sign in; a second refusal is final.
  expect(await run([new Error('timed out'), 'session'], yes)).toEqual(['Error', 1, 0]);
  expect(await run([auth(), auth(), 'session'], yes)).toEqual(['AuthRequiredError', 2, 1]);
  const stopped = new AbortController();
  stopped.abort();
  expect(await run([auth(), 'session'], yes, stopped.signal)).toEqual(['AuthRequiredError', 1, 0]);
});

describe.skipIf(process.platform === 'win32')('sign-in', () => {
  const setup = () => {
    const dir = tempDir('askpass-');
    const ssh = fakeSSH(tempDir('fakessh-'));
    return { dir, ssh, askpass: new Askpass({ dir, ssh: ssh.ssh }) };
  };

  test('answers the password prompt; the secret is in no argument, and nothing is left behind', async () => {
    const { dir, ssh, askpass } = setup();
    ssh.server('password', { password: 'hunter2 with $pecial "chars"' });
    const asked: Prompt[] = [];
    const r = await askpass.login({
      target: 'u@gpu',
      tries: 1,
      ask: async (p) => {
        asked.push(p);
        // The socket is the user's alone while the sign-in runs.
        const sock = readdirSync(dir).find((n) => n.endsWith('.sock'))!;
        if (process.platform !== 'win32') expect(statSync(join(dir, sock)).mode & 0o077).toBe(0);
        return 'hunter2 with $pecial "chars"';
      },
    });
    expect(r).toEqual({ ok: true });
    expect(asked).toEqual([{ kind: 'password', text: PASSWORD_PROMPT }]);
    const args = ssh.args().join(' ');
    expect(args).not.toContain('hunter2');
    expect(args).toContain('BatchMode=no');
    expect(args).toContain('NumberOfPasswordPrompts=1');
    expect(args).toContain('-- u@gpu');
    expect(ssh.env()).toContain('SSH_ASKPASS_REQUIRE=force');
    expect(ssh.env()).not.toContain('hunter2');
    // Only the askpass script stays, the user's alone.
    expect(readdirSync(dir)).toEqual(['askpass']);
    if (process.platform !== 'win32') expect(statSync(join(dir, 'askpass')).mode & 0o777).toBe(0o700);
  });

  test('a wrong answer and a refused prompt are denied', async () => {
    const { ssh, askpass } = setup();
    ssh.server('password', { password: 'right' });
    const wrong = await askpass.login({ target: 'u@gpu', ask: async () => 'wrong' });
    expect([wrong.ok, wrong.code]).toEqual([false, 'denied']);
    expect(wrong.detail).toContain('Permission denied');
    const refused = await askpass.login({ target: 'u@gpu', ask: async () => null });
    expect([refused.ok, refused.code]).toEqual([false, 'denied']);
  });

  test('a host key question is never passed on or answered', async () => {
    const { ssh, askpass } = setup();
    ssh.server('hostkey', { password: 'right' });
    const asked: Prompt[] = [];
    const r = await askpass.login({
      target: 'u@gpu',
      ask: async (p) => {
        asked.push(p);
        return 'yes';
      },
    });
    expect([r.ok, r.code, asked]).toEqual([false, 'host_key', []]);
  });

  test('a skipped passphrase, then the password; a one-time code after it', async () => {
    const { ssh, askpass } = setup();
    ssh.server('key-then-password', { password: 'pw', passphrase: 'pp' });
    const asked: string[] = [];
    let r = await askpass.login({
      target: 'u@gpu',
      ask: async (p) => {
        asked.push(p.kind);
        return p.kind === 'password' ? 'pw' : null;
      },
    });
    expect([r.ok, asked]).toEqual([true, ['passphrase', 'password']]);
    ssh.server('password-then-otp', { password: 'pw', otp: '123456' });
    const texts: string[] = [];
    r = await askpass.login({
      target: 'u@gpu',
      ask: async (p) => {
        texts.push(`${p.kind} ${p.text}`);
        return p.kind === 'password' ? 'pw' : '123456';
      },
    });
    expect([r.ok, texts]).toEqual([true, [`password ${PASSWORD_PROMPT}`, `other ${OTP_PROMPT}`]]);
    expect(PASSPHRASE_PROMPT).toContain('passphrase');
  });

  test('without the token the socket answers nothing', async () => {
    const { dir, ssh, askpass } = setup();
    ssh.server('password', { password: 'right' });
    let stolen = 'unset';
    const r = await askpass.login({
      target: 'u@gpu',
      ask: async () => {
        // Another program of the user that found the socket, without the
        // token of ssh's environment.
        const sock = join(
          dir,
          readdirSync(dir).find((n) => n.endsWith('.sock'))!,
        );
        stolen = await new Promise<string>((resolve) => {
          const c = connect(sock);
          let got = '';
          c.setEncoding('utf8');
          c.once('connect', () => c.write(JSON.stringify({ token: 'f'.repeat(48), prompt: PASSWORD_PROMPT, hint: '' }) + '\n'));
          c.on('data', (d: string) => (got += d));
          c.once('close', () => resolve(got));
          c.once('error', () => resolve(got));
        });
        return 'right';
      },
    });
    expect([r.ok, stolen]).toEqual([true, '']);
    expect(ssh.env()).toContain(`${ASKPASS_SOCK}=`);
    expect(ssh.env()).toContain(`${ASKPASS_TOKEN}=`);
  });

  test('cancelled and timed out', async () => {
    const { dir, ssh, askpass } = setup();
    ssh.server('hang');
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 50);
    expect(await askpass.login({ target: 'u@gpu', signal: stop.signal, ask: async () => null })).toEqual({ ok: false, code: 'cancelled' });
    expect(await askpass.login({ target: 'u@gpu', timeoutMs: 50, ask: async () => null })).toEqual({ ok: false, code: 'timeout' });
    expect(readdirSync(dir)).toEqual(['askpass']);
    expect(new Askpass({ dir: '' }).supported).toBe(false);
  });
});

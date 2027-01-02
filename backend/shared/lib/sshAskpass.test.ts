import { describe, expect, spyOn, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tempDir } from '#shared/testdata/tempdir.ts';
import {
  ASKPASS_CMD,
  ASKPASS_SOCK,
  ASKPASS_TOKEN,
  TRUST_HOST_KEY,
  askpassCommand,
  classifyPrompt,
  unknownHost,
  type AskpassRequest,
} from './sshAskpass.ts';

const FP = 'SHA256:' + 'a'.repeat(43);

describe('sshAskpass shared protocol and classifiers', () => {
  test('classifies passphrase, password, hostkey and other prompts', () => {
    expect(classifyPrompt("Enter passphrase for key '/home/u/.ssh/id_ed25519': ")).toBe('passphrase');
    expect(classifyPrompt('Bad passphrase, try again for /home/u/.ssh/id_ed25519: ')).toBe('passphrase');
    expect(classifyPrompt("git@github.com's password: ")).toBe('password');
    expect(classifyPrompt('Password:')).toBe('password');
    expect(classifyPrompt('(u@host) Password:')).toBe('password');
    expect(classifyPrompt('Password for u@host:')).toBe('password');
    expect(
      classifyPrompt(
        `The authenticity of host 'github.com (140.82.121.4)' can't be established.\nED25519 key fingerprint is ${FP}.\nAre you sure you want to continue connecting (yes/no/[fingerprint])?`,
      ),
    ).toBe('hostkey');
    expect(classifyPrompt('Proceed?', 'confirm')).toBe('hostkey');
    expect(classifyPrompt('Verification code: ')).toBe('other');
    expect(classifyPrompt('Notice from server', 'none')).toBe('other');
    expect(TRUST_HOST_KEY).toBe('yes');
    expect(ASKPASS_CMD).toBe('ssh-askpass');
  });

  test('unknownHost accepts only a single unseen SHA256 fingerprint and rejects warnings or changed keys', () => {
    const valid = `The authenticity of host 'github.com (140.82.121.4)' can't be established.\nED25519 key fingerprint is ${FP}.\nAre you sure you want to continue connecting (yes/no/[fingerprint])?`;
    expect(unknownHost(valid)).toEqual({ host: 'github.com (140.82.121.4)', fingerprint: FP });
    // Changed/warning messages are refused.
    expect(unknownHost(`${valid}\nWARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!`)).toBeUndefined();
    expect(
      unknownHost(
        `The authenticity of host 'h' can't be established\nbut keys of different type are already known for this host.\nED25519 key fingerprint is ${FP}.`,
      ),
    ).toBeUndefined();
    // Multiple fingerprints or MD5 fingerprints are refused.
    expect(unknownHost(`${valid}\nRSA key fingerprint is SHA256:${'b'.repeat(43)}.`)).toBeUndefined();
    expect(unknownHost("The authenticity of host 'h' can't be established.\nMD5:aa:bb")).toBeUndefined();
  });

  test('askpassCommand fails closed without env and relays request/reply over Unix socket', async () => {
    expect(await askpassCommand(['prompt'], {})).toBe(1);
    expect(await askpassCommand(['prompt'], { [ASKPASS_SOCK]: '/tmp/nope' })).toBe(1);
    if (process.platform === 'win32') return;

    const dir = tempDir('ssh-askpass-');
    const sock = join(dir, 'a.sock');
    const received: AskpassRequest[] = [];
    const replies: Array<string> = [
      JSON.stringify({ ok: true, value: 's3cr3t!' }) + '\n',
      JSON.stringify({ ok: false }) + '\n',
      'not-json\n',
    ];
    const server = createServer((c) => {
      let buf = '';
      c.setEncoding('utf8');
      c.on('data', (chunk: string) => {
        buf += chunk;
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        received.push(JSON.parse(buf.slice(0, nl)) as AskpassRequest);
        c.end(replies.shift() ?? '');
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(sock, () => resolve());
    });

    const written: string[] = [];
    const writeSpy = spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown, cb?: unknown) => {
      written.push(String(chunk));
      if (typeof cb === 'function') cb();
      return true;
    }) as typeof process.stdout.write);

    try {
      const env = { [ASKPASS_SOCK]: sock, [ASKPASS_TOKEN]: 'tok123', SSH_ASKPASS_PROMPT: 'confirm' };
      expect(await askpassCommand(['Enter passphrase:'], env)).toBe(0);
      expect(written).toEqual(['s3cr3t!\n']);
      expect(received[0]).toEqual({ token: 'tok123', prompt: 'Enter passphrase:', hint: 'confirm' });

      expect(await askpassCommand(['Enter passphrase:'], env)).toBe(1);
      expect(await askpassCommand(['Enter passphrase:'], env)).toBe(1);
    } finally {
      writeSpy.mockRestore();
      server.close();
      rmSync(sock, { force: true });
    }
  });
});

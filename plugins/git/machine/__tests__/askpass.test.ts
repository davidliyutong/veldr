// Security and end-to-end tests for the Git machine-side SSH askpass bridge
// (plugins/git/machine/askpass.ts) and streaming `git.remoteRun` action.
import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { UNIX_PATH_BYTES } from '../../../../backend/shared/host/hostdirs.ts';
import { ASKPASS_SOCK, ASKPASS_TOKEN, TRUST_HOST_KEY, type AskpassReply } from '../../../../backend/shared/lib/sshAskpass.ts';
import { writeLine } from '../../../../backend/shared/lib/streamio.ts';
import { extendedDescribe } from '../../../../backend/shared/testdata/extended.ts';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { closeStream } from '../../../../backend/kernel/machines/transport/session.ts';
import { until } from '../../../../backend/machine/testing.ts';
import { remoteFailure } from '../index.ts';
import { classify } from '../run.ts';
import { MAX_REMOTE_EVENT_LINE, remoteEvent, type RemoteEvent } from '../../protocol.ts';
import { GitAskpass, type GitAskpassPrompt } from '../askpass.ts';
import { gitRig, script, write, type GitRig } from './testing.ts';

const FP = 'SHA256:' + 'A'.repeat(43);
const UNSEEN_HOSTKEY =
  `The authenticity of host 'git.example.com (203.0.113.10)' can't be established.\n` +
  `ED25519 key fingerprint is ${FP}.\n` +
  `Are you sure you want to continue connecting (yes/no/[fingerprint])?`;
const CHANGED_HOSTKEY =
  `WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\n` +
  `The authenticity of host 'git.example.com (203.0.113.10)' can't be established.\n` +
  `ED25519 key fingerprint is ${FP}.\n` +
  `Are you sure you want to continue connecting (yes/no/[fingerprint])?`;

function sendAskpass(sock: string, payload: string): Promise<string> {
  return new Promise((resolve) => {
    const c = connect(sock);
    let got = '';
    c.setEncoding('utf8');
    c.once('connect', () => c.write(payload));
    c.on('data', (d: string) => (got += d));
    c.once('close', () => resolve(got));
    c.once('error', () => resolve(got));
  });
}

test('a large pull conflict fits a remote event and retains its code and redacted detail', () => {
  const out = Buffer.from('CONFLICT (content): Merge conflict in 文件-"a".txt\n'.repeat(1500));
  const error = classify('pull', { out, err: Buffer.alloc(0) });
  const line = JSON.stringify(remoteFailure(error)) + '\n';
  expect(Buffer.byteLength(line)).toBeLessThanOrEqual(MAX_REMOTE_EVENT_LINE);
  expect(remoteEvent.parse(JSON.parse(line))).toMatchObject({
    t: 'done',
    ok: false,
    code: 'conflicts',
    detail: expect.stringContaining('文件-'),
  });
});

describe.skipIf(process.platform === 'win32')('GitAskpass socket security (unit)', () => {
  test('creates 0700 script and 0600 short-path socket, enforces UID and 24-byte token, and cleans up on close', async () => {
    const parent = tempDir('/tmp/ga-unit-');
    // Exercise the longest run directory accepted by the host.
    const runDir = join(parent, 'a'.repeat(UNIX_PATH_BYTES - Buffer.byteLength(parent) - 2 - 11));
    mkdirSync(runDir, { mode: 0o700 });
    const asked: GitAskpassPrompt[] = [];
    const uid = process.getuid!();
    let peerUid = uid;
    const askpass = await GitAskpass.open({
      runDir,
      command: ['/bin/true'],
      peerCred: () => ({ pid: process.pid, uid: peerUid }),
      expectedUid: uid,
      ask: async (p) => {
        asked.push(p);
        return { kind: 'answer', id: p.id, value: 'unlocked!' };
      },
    });
    try {
      expect(Buffer.byteLength(askpass.sock)).toBeLessThanOrEqual(UNIX_PATH_BYTES);
      expect(askpass.token).toMatch(/^[0-9a-f]{48}$/);
      expect(statSync(askpass.script).mode & 0o777).toBe(0o700);
      expect(statSync(askpass.sock).mode & 0o777).toBe(0o600);

      const env = askpass.env({ DISPLAY: ':1' });
      expect(env).toEqual({
        GIT_ASKPASS: '',
        SSH_ASKPASS: askpass.script,
        SSH_ASKPASS_REQUIRE: 'force',
        DISPLAY: ':1',
        [ASKPASS_SOCK]: askpass.sock,
        [ASKPASS_TOKEN]: askpass.token,
      });

      // Wrong peer UID is dropped immediately with zero bytes and never reaches ask().
      peerUid = uid + 1;
      const badUid = await sendAskpass(
        askpass.sock,
        JSON.stringify({ token: askpass.token, prompt: "Enter passphrase for key '/k':", hint: '' }) + '\n',
      );
      expect([badUid, asked.length]).toEqual(['', 0]);

      // Wrong 24-byte token is dropped immediately with zero bytes and never reaches ask().
      peerUid = uid;
      const badTok = await sendAskpass(
        askpass.sock,
        JSON.stringify({ token: '0'.repeat(48), prompt: "Enter passphrase for key '/k':", hint: '' }) + '\n',
      );
      expect([badTok, asked.length]).toEqual(['', 0]);

      // hint === 'none' notices are refused immediately without prompting the user.
      const noticeRaw = await sendAskpass(
        askpass.sock,
        JSON.stringify({ token: askpass.token, prompt: 'Server banner notice', hint: 'none' }) + '\n',
      );
      expect([JSON.parse(noticeRaw) as AskpassReply, asked.length]).toEqual([{ ok: false }, 0]);

      // Oversized single chunk (> 16 KiB) WITH trailing newline is destroyed immediately.
      const oversized = await sendAskpass(
        askpass.sock,
        JSON.stringify({ token: askpass.token, prompt: 'x'.repeat(20 << 10), hint: '' }) + '\n',
      );
      expect([oversized, asked.length]).toEqual(['', 0]);

      // Valid peer UID + valid token relays the prompt and returns the answer.
      const okRaw = await sendAskpass(
        askpass.sock,
        JSON.stringify({ token: askpass.token, prompt: "Enter passphrase for key '/k': ", hint: '' }) + '\n',
      );
      expect(JSON.parse(okRaw) as AskpassReply).toEqual({ ok: true, value: 'unlocked!' });
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({ kind: 'passphrase', text: "Enter passphrase for key '/k':" });
    } finally {
      askpass.close();
    }
    expect(existsSync(askpass.sock)).toBe(false);
    expect(readdirSync(runDir)).toEqual(['git-askpass']);
  });

  test('refuses changed host keys without prompting and answers unseen keys only with TRUST_HOST_KEY on exact id+fingerprint', async () => {
    const runDir = tempDir('ga-hk-');
    const asked: GitAskpassPrompt[] = [];
    let mode: 'wrong-fp' | 'wrong-id' | 'answer-text' | 'exact' = 'wrong-fp';
    const uid = process.getuid!();
    const askpass = await GitAskpass.open({
      runDir,
      command: ['/bin/true'],
      peerCred: () => ({ pid: process.pid, uid }),
      expectedUid: uid,
      ask: async (p) => {
        asked.push(p);
        if (mode === 'wrong-fp') return { kind: 'acceptHostKey', id: p.id, fingerprint: 'SHA256:' + 'B'.repeat(43) };
        if (mode === 'wrong-id') return { kind: 'acceptHostKey', id: 'other-id', fingerprint: FP };
        if (mode === 'answer-text') return { kind: 'answer', id: p.id, value: 'yes' };
        return { kind: 'acceptHostKey', id: p.id, fingerprint: FP };
      },
    });
    try {
      // Changed / warning host key: refused without ever calling ask().
      const changed = await sendAskpass(
        askpass.sock,
        JSON.stringify({ token: askpass.token, prompt: CHANGED_HOSTKEY, hint: 'confirm' }) + '\n',
      );
      expect([JSON.parse(changed) as AskpassReply, asked.length, askpass.hostKeyRefused]).toEqual([{ ok: false }, 0, true]);

      // Unseen host key with mismatched fingerprint, mismatched id, or plain answer text -> refused.
      for (const m of ['wrong-fp', 'wrong-id', 'answer-text'] as const) {
        mode = m;
        const raw = await sendAskpass(
          askpass.sock,
          JSON.stringify({ token: askpass.token, prompt: UNSEEN_HOSTKEY, hint: 'confirm' }) + '\n',
        );
        expect([m, JSON.parse(raw) as AskpassReply]).toEqual([m, { ok: false }]);
      }

      // Unseen host key with exact id + fingerprint -> literal TRUST_HOST_KEY ("yes").
      mode = 'exact';
      const accepted = await sendAskpass(
        askpass.sock,
        JSON.stringify({ token: askpass.token, prompt: UNSEEN_HOSTKEY, hint: 'confirm' }) + '\n',
      );
      expect(JSON.parse(accepted) as AskpassReply).toEqual({ ok: true, value: TRUST_HOST_KEY });
      expect(asked.at(-1)?.hostKey).toEqual({ host: 'git.example.com (203.0.113.10)', fingerprint: FP });
    } finally {
      askpass.close();
    }
    expect(existsSync(askpass.sock)).toBe(false);
  });
});

extendedDescribe.skipIf(process.platform === 'win32')('Git remoteRun SSH askpass & HTTPS isolation (extended)', () => {
  let g: GitRig | undefined;
  afterEach(async () => {
    await g?.close();
    g = undefined;
  });

  function findTools(names: readonly string[]): { ok: boolean; missing: string[] } {
    const missing = names.filter((n) => !Bun.which(n));
    return { ok: missing.length === 0, missing };
  }

  async function nextEvent(conn: { reader: { line: (max: number) => Promise<string> } }): Promise<RemoteEvent> {
    return remoteEvent.parse(JSON.parse(await conn.reader.line(64 << 10)));
  }

  test('real ssh-keygen passphrase key + ssh-add askpass relay: wrong passphrase re-prompts, correct succeeds, cancel cleans up, non-interactive autoFetch fails fast', async () => {
    const tools = findTools(['git', 'ssh-keygen', 'ssh', 'ssh-add', 'ssh-agent']);
    if (!tools.ok) {
      console.info(`skipping real ssh-keygen git askpass test: missing required tool(s): ${tools.missing.join(', ')}`);
      return;
    }

    const work = tempDir('ga-e2e-');
    const keyPath = join(work, 'id_ed25519');
    const passphrase = 'v3ldr-test-passphrase-42!';
    const gen = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', passphrase, '-f', keyPath], { encoding: 'utf8' });
    expect(gen.status).toBe(0);

    // Start an ephemeral ssh-agent so real OpenSSH `ssh-add` decrypts the real
    // passphrase-encrypted key via SSH_ASKPASS without touching the user's agent.
    const agentSock = join(work, 'ag.sock');
    const agent = spawn('ssh-agent', ['-D', '-a', agentSock], { stdio: 'ignore' });
    await until(() => existsSync(agentSock), 'ephemeral ssh-agent socket', 5000);

    const pidFile = join(work, 'ssh.pid');
    const clearAgent = () => {
      spawnSync('ssh-add', ['-D'], { env: { ...process.env, SSH_AUTH_SOCK: agentSock }, stdio: 'ignore' });
    };

    try {
      g = await gitRig();
      const bare = join(g.home, 'remote.git');
      mkdirSync(bare, { recursive: true });
      const bareReal = realpathSync(bare);
      g.sh(bareReal, 'init', '--bare', '-q', '-b', 'main');

      const repo = g.newRepo('work');
      // Custom GIT_SSH_COMMAND invokes real OpenSSH `ssh-add` against the fresh
      // encrypted key (forcing SSH_ASKPASS relay) and then executes git's remote
      // pack command locally against the bare repository.
      const sshShim = script(
        join(work, 'git-ssh-shim.sh'),
        `echo $$ > "${pidFile}"
export SSH_AUTH_SOCK="${agentSock}"
if ! ssh-add -l </dev/null 2>/dev/null | grep -q ED25519; then
  ssh-add "${keyPath}" </dev/null >&2 || exit 255
fi
shift
exec /bin/sh -c "$*"
`,
      );
      g.sh(repo, 'remote', 'add', 'origin', `ssh://git-test-host${bareReal}`);
      g.sh(repo, 'config', 'core.sshCommand', sshShim);

      // 1. Non-interactive fetch (what background autoFetch uses) NEVER prompts or hangs,
      //    and fails immediately with auth_required.
      clearAgent();
      const autoFetchCode = await g.fails('fetch', { repo, remote: 'origin' });
      expect(autoFetchCode).toBe('auth_required');

      // 2. Interactive remoteRun push: wrong passphrase re-prompts, then correct passphrase
      //    unlocks the real encrypted key and pushes the commit to the bare repository!
      clearAgent();
      const { result, conn } = await g.open('remoteRun', { action: 'push', repo, remote: 'origin', branch: 'main' } as never);
      expect(result).toEqual({ started: true });
      try {
        const p1 = await nextEvent(conn);
        expect(p1.t).toBe('prompt');
        if (p1.t !== 'prompt') throw new Error('expected first prompt');
        expect(p1.kind).toBe('passphrase');
        expect(p1.text).toContain(keyPath);

        // Send wrong passphrase -> OpenSSH re-prompts.
        await writeLine(conn.stream, { t: 'answer', id: p1.id, value: 'wrong-passphrase' });
        const p2 = await nextEvent(conn);
        expect(p2.t).toBe('prompt');
        if (p2.t !== 'prompt') throw new Error('expected retry prompt');
        expect(p2.kind).toBe('passphrase');
        expect(p2.text.toLowerCase()).toContain('bad passphrase');

        // Send correct passphrase -> push succeeds!
        await writeLine(conn.stream, { t: 'answer', id: p2.id, value: passphrase });
        const done = await nextEvent(conn);
        expect(done).toMatchObject({ t: 'done', ok: true });
      } finally {
        conn.reader.releaseRaw();
        closeStream(conn.stream);
      }
      const runDir = g.r.dirs.run;
      expect(g.sh(bareReal, 'rev-parse', 'refs/heads/main')).toBe(g.sh(repo, 'rev-parse', 'HEAD'));
      // Per-run ga-* must be cleaned up unconditionally.
      expect(readdirSync(runDir).filter((n) => n.startsWith('ga-'))).toEqual([]);

      // 3. Cancel mid-prompt: closing the stream kills git's process group and removes ga-*.
      clearAgent();
      write(join(repo, 'b.txt'), 'second commit\n');
      g.sh(repo, 'add', 'b.txt');
      g.sh(repo, 'commit', '-q', '-m', 'second');
      const run2 = await g.open('remoteRun', { action: 'push', repo, remote: 'origin', branch: 'main' } as never);
      const prompt2 = await nextEvent(run2.conn);
      expect(prompt2.t).toBe('prompt');
      // Socket exists while waiting on prompt.
      expect(readdirSync(runDir).filter((n) => n.startsWith('ga-'))).toHaveLength(1);
      const childPid = Number(readFileSync(pidFile, 'utf8').trim());
      run2.conn.reader.releaseRaw();
      closeStream(run2.conn.stream);

      await until(() => readdirSync(runDir).filter((n) => n.startsWith('ga-')).length === 0, 'ga-* cleaned up after cancel', 5000);
      await until(
        () => {
          try {
            process.kill(childPid, 0);
            return false;
          } catch {
            return true;
          }
        },
        'git/ssh process group killed on cancel',
        5000,
      );
    } finally {
      agent.kill('SIGKILL');
    }
  }, 30_000);

  test('real git + loopback HTTP 401 server proves GIT_ASKPASS="" isolates HTTPS/HTTP from SSH_ASKPASS and returns auth_required', async () => {
    const tools = findTools(['git']);
    if (!tools.ok) {
      console.info(`skipping real git HTTP 401 isolation test: missing required tool(s): ${tools.missing.join(', ')}`);
      return;
    }

    let requests = 0;
    const httpServer = createHttpServer((_req, res) => {
      requests++;
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git-test"' });
      res.end('Unauthorized');
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      g = await gitRig();
      const repo = g.newRepo('http-repo');
      g.sh(repo, 'remote', 'add', 'origin', `http://127.0.0.1:${port}/test.git`);

      const { result, conn } = await g.open('remoteRun', { action: 'fetch', repo, remote: 'origin' } as never);
      expect(result).toEqual({ started: true });
      const events: RemoteEvent[] = [];
      try {
        for (;;) {
          const ev = await nextEvent(conn);
          events.push(ev);
          if (ev.t === 'done') break;
        }
      } finally {
        conn.reader.releaseRaw();
        closeStream(conn.stream);
      }

      expect(requests).toBeGreaterThan(0);
      // Zero SSH_ASKPASS prompts emitted for HTTP 401; immediate auth_required failure!
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ t: 'done', ok: false, code: 'auth_required' });
      expect(readdirSync(g.r.dirs.run).filter((n) => n.startsWith('ga-'))).toEqual([]);
    } finally {
      httpServer.close();
    }
  }, 30_000);

  test('concurrent SSH prompts in one remoteRun are serialized via FIFO queue without declining each other', async () => {
    const tools = findTools(['git']);
    if (!tools.ok) {
      console.info(`skipping concurrent prompt FIFO test: missing required tool(s): ${tools.missing.join(', ')}`);
      return;
    }

    const work = tempDir('ga-fifo-');
    // Fake git script fires two overlapping SSH_ASKPASS invocations concurrently
    // (simulating git fetch --all with fetch.parallel > 1) and prints both answers.
    const fakeGit = script(
      join(work, 'fake-git'),
      `case "$*" in
  *fetch*)
    "$SSH_ASKPASS" "Enter passphrase for key '/k1':" >"${work}/a1" 2>/dev/null &
    p1=$!
    "$SSH_ASKPASS" "Enter passphrase for key '/k2':" >"${work}/a2" 2>/dev/null &
    p2=$!
    wait "$p1" "$p2"
    echo "k1=$(cat "${work}/a1") k2=$(cat "${work}/a2")"
    exit 0
    ;;
  *)
    exec /usr/bin/env git "$@"
    ;;
esac
`,
    );
    g = await gitRig({ git: () => fakeGit });
    const repoDir = join(g.home, 'fifo-repo');
    mkdirSync(join(repoDir, '.git'), { recursive: true });

    const { result, conn } = await g.open('remoteRun', { action: 'fetch', repo: repoDir } as never);
    expect(result).toEqual({ started: true });
    try {
      const p1 = await nextEvent(conn);
      expect(p1.t).toBe('prompt');
      if (p1.t !== 'prompt') throw new Error('expected first prompt');
      await writeLine(conn.stream, { t: 'answer', id: p1.id, value: `ans-${p1.text.includes('/k1') ? '1' : '2'}` });

      const p2 = await nextEvent(conn);
      expect(p2.t).toBe('prompt');
      if (p2.t !== 'prompt') throw new Error('expected second prompt');
      expect(p2.id).not.toBe(p1.id);
      await writeLine(conn.stream, { t: 'answer', id: p2.id, value: `ans-${p2.text.includes('/k1') ? '1' : '2'}` });

      const done = await nextEvent(conn);
      expect(done).toMatchObject({ t: 'done', ok: true, output: 'k1=ans-1 k2=ans-2' });
    } finally {
      conn.reader.releaseRaw();
      closeStream(conn.stream);
    }
    expect(readdirSync(g.r.dirs.run).filter((n) => n.startsWith('ga-'))).toEqual([]);
  }, 30_000);
});

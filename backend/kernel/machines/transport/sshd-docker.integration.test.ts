// Real Docker OpenSSH server (sshd + PAM) integration suite for the hub's
// SSH transport, Askpass, HubSSH config isolation, saved secrets by kind,
// ControlMaster reuse, multi-hop ProxyJump + Match + CanonicalizeHostname,
// ssh-keygen -H hashed known_hosts import, Linux ssh_missing, and compiled
// binary / remote-mode ssh-askpass self-invocation.
//
// Gated behind EXTENDED_TESTS=1 or INTEGRATION_TESTS=1 (and Docker availability)
// so `make test` and `make check` stay fast and host-independent.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execa } from 'execa';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDir } from '#shared/host/hostdirs.ts';
import { dataDir, HUB_BIN, SLUG } from '#shared/lib/brand.ts';
import { generateX25519KeyPair } from '#shared/proto/hublink/crypto.ts';
import { HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION } from '#shared/proto/hublink/hello.ts';
import { openClientSession } from '#shared/proto/hublink/session.ts';
import { connectSocket } from '#shared/proto/hublink/socket.ts';
import { removeAtEnd, tempDir } from '#shared/testdata/tempdir.ts';
import { sendHublinkRequest } from '#shared/proto/hublink/bridge.ts';
import { callSocketOwner } from '#kernel/hublink/socket-owner.ts';
import { Registry } from '#kernel/machines/registry.ts';
import { localSpec, sshSpec, testHub, testMachines } from '#kernel/testing.ts';
import { machinesFeature } from '../../../../plugins/machines/hub/index.ts';
import { vaultFeature } from '../../../../plugins/vault/hub/index.ts';
import { Askpass, TRUST_HOST_KEY, type Prompt } from './askpass.ts';
import { ASKPASS_CMD } from './askpass-client.ts';
import { controlDir as makeControlDir } from './controldir.ts';
import { findSSH, HubSSH } from './hubssh.ts';
import { knownHosts } from './knownhosts.ts';
import { AuthRequiredError, run, shQuote, stopMaster, type SSHOptions } from './ssh.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const DOCKER_CTX = join(dirname(fileURLToPath(import.meta.url)), 'testdata', 'docker-sshd');
const IMAGE_NAME = `${SLUG}-test-real-sshd`;
const VAULT_PASS = 'correct horse battery';
const discard = () => {};

interface StartedContainer {
  id: string;
  name: string;
  port: number;
  hostPubKey: string;
  fingerprint: string;
}

interface EnvState {
  ready: boolean;
  skipReason: string;
  runId: string;
  network: string;
  jump?: StartedContainer;
  target?: StartedContainer;
  keysDir: string;
  encKey: string;
  encKeyPassphrase: string;
  plainKey: string;
  pwdPass: string;
  kbdPass: string;
  mfaPass: string;
  jumpPass: string;
  shortTmpRoots: string[];
}

describe.skipIf((!process.env.EXTENDED_TESTS && !process.env.INTEGRATION_TESTS) || process.platform === 'win32')(
  'real Docker sshd & ssh-askpass integration',
  () => {
    const state: EnvState = {
      ready: false,
      skipReason: '',
      runId: randomBytes(4).toString('hex'),
      network: '',
      keysDir: '',
      encKey: '',
      encKeyPassphrase: `pp-${randomBytes(6).toString('hex')}`,
      plainKey: '',
      pwdPass: `pw-${randomBytes(6).toString('hex')}`,
      kbdPass: `kb-${randomBytes(6).toString('hex')}`,
      mfaPass: `mf-${randomBytes(6).toString('hex')}`,
      jumpPass: `jp-${randomBytes(6).toString('hex')}`,
      shortTmpRoots: [],
    };

    /** Short private directory in /tmp so ControlPath (<dir>/%C + 17 bytes) stays
     * well below macOS's 104-byte Unix socket limit without touching user dirs. */
    function makeShortControlDir(): string {
      const root = mkdtempSync('/tmp/sh-it-');
      chmodSync(root, 0o700);
      state.shortTmpRoots.push(root);
      const ctl = join(root, 's');
      mkdirSync(ctl, { mode: 0o700 });
      chmodSync(ctl, 0o700);
      return ctl;
    }

    async function docker(args: string[], timeout = 30_000) {
      return execa('docker', args, { reject: false, timeout, stdin: 'ignore' });
    }

    async function waitContainerReady(cid: string): Promise<void> {
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const r = await docker(['exec', cid, 'test', '-f', '/run/sshd-it-ready'], 3000);
        if (r.exitCode === 0) return;
        await Bun.sleep(100);
      }
      const logs = await docker(['logs', cid], 5000);
      throw new Error(`sshd container ${cid} did not become ready:\n${logs.stdout}\n${logs.stderr}`);
    }

    async function startSshdContainer(name: string, opts: { publish: boolean; env: Record<string, string> }): Promise<StartedContainer> {
      const args = ['run', '-d', '--init', '--name', name, '--network', state.network, '--label', `${SLUG}.it.sshd=${state.runId}`];
      if (opts.publish) args.push('-p', '127.0.0.1::22');
      for (const [k, v] of Object.entries(opts.env)) args.push('-e', `${k}=${v}`);
      args.push(IMAGE_NAME);
      const runRes = await docker(args, 30_000);
      if (runRes.exitCode !== 0) {
        throw new Error(`docker run ${name} failed: ${runRes.stderr || runRes.stdout}`);
      }
      const id = runRes.stdout.trim();
      await waitContainerReady(id);

      let port = 22;
      if (opts.publish) {
        const portRes = await docker(['port', id, '22/tcp'], 5000);
        const match = /:(\d+)\s*$/.exec(portRes.stdout.trim().split('\n')[0] ?? '');
        if (!match) throw new Error(`unexpected docker port output for ${name}: ${portRes.stdout}`);
        port = Number(match[1]);
      }

      const pubRes = await docker(['exec', id, 'cat', '/etc/ssh/ssh_host_ed25519_key.pub'], 5000);
      const hostPubKey = pubRes.stdout.trim();
      const fpRes = await docker(['exec', id, 'ssh-keygen', '-lf', '/etc/ssh/ssh_host_ed25519_key.pub'], 5000);
      const fpMatch = /SHA256:[A-Za-z0-9+/]{43}/.exec(fpRes.stdout);
      if (!fpMatch) throw new Error(`unexpected ssh-keygen -lf output: ${fpRes.stdout}`);
      return { id, name, port, hostPubKey, fingerprint: fpMatch[0] };
    }

    /** Runs fn with process.env.HOME isolated to a fresh temp directory containing
     * `.ssh/config` with `sshConfigText`. Restores HOME and stops ControlMasters. */
    async function withIsolatedHome<T>(
      sshConfig: string,
      fn: (ctx: { home: string; sshDir: string; stateDir: string; controlDir: string; hubSSH: HubSSH }) => Promise<T>,
    ): Promise<T> {
      const home = tempDir('sshd-it-home-');
      const sshDir = join(home, '.ssh');
      const stateDir = join(home, '.state');
      const controlDir = makeShortControlDir();
      mkdirSync(sshDir, { recursive: true, mode: 0o700 });
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(sshDir, 'config'), sshConfig, { mode: 0o600 });
      const prevHome = process.env.HOME;
      process.env.HOME = home;
      const hubSSH = new HubSSH(join(stateDir, 'settings.json'), controlDir, discard);
      try {
        return await fn({ home, sshDir, stateDir, controlDir, hubSSH });
      } finally {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
      }
    }

    function sshOpts(controlDir: string, hubSSH: HubSSH, target: string): SSHOptions {
      const cfg = hubSSH.spawnConfig();
      return {
        target,
        controlDir,
        config: cfg.args,
        ...(cfg.cwd ? { configCwd: cfg.cwd } : {}),
        builds: async () => {
          throw new Error('unused in transport test');
        },
        logger: discard,
        instance: `it-${state.runId}`,
      };
    }

    /** Creates a hub fixture with real Vault, real MachinesFeature, real Askpass, and real HubSSH. */
    async function makeLoginHub(controlDir: string, hubSSH: HubSSH, target: string, command?: readonly string[]) {
      const spec = sshSpec('box', target);
      const vaultPath = join(tempDir('sshd-it-vault-'), 'vault.json');
      const reg = Registry.open(join(tempDir('sshd-it-reg-'), 'machines.json'));
      reg.put(spec);
      const machines = testMachines([localSpec(), spec], { registry: reg });
      const askpass = new Askpass({ dir: controlDir, hubSSH, ...(command ? { command } : {}) });
      const vault = vaultFeature({
        path: vaultPath,
        store: { kdf: { time: 1, memory: 8 << 10, threads: 1 } },
        accessLog: { db: '' },
      });
      const hub = testHub({
        features: [
          machinesFeature({
            home: () => '',
            controlDir,
            hubSSH,
            secrets: () => vault.ssh(),
            askpass,
            loginTiming: { promptTimeoutMs: 15_000, loginTimeoutMs: 30_000, autoTimeoutMs: 20_000 },
          }),
          vault,
        ],
        machines,
        settings: { 'plugins.vault.enabled': true },
      });
      let token = '';
      const call = async (method: string, path: string, body?: unknown) => {
        const res = await hub.request(method, path, {
          body: body === undefined ? undefined : JSON.stringify(body),
          headers: token ? { 'X-Vault-Session': token } : undefined,
        });
        const text = await res.text();
        let json: any;
        try {
          json = JSON.parse(text);
        } catch {
          json = text;
        }
        return { status: res.status, json, text };
      };
      const unlock = await call('POST', '/api/p/vault/passphrase', { passphrase: VAULT_PASS });
      expect(unlock.status).toBe(200);
      token = unlock.json.session;
      return {
        call,
        vaultPath,
        auto: () => machines.storedLogin!(machines.get('box')!.spec(), new AbortController().signal),
        stored: () => (JSON.parse(readFileSync(vaultPath, 'utf8')).ssh ?? []) as Array<{ machine: string; kind: string }>,
      };
    }

    function resolveCompiledHubBinary(): string | undefined {
      const fromEnv = process.env.SSH_IT_COMPILED_BIN?.trim();
      if (fromEnv && existsSync(fromEnv)) return fromEnv;
      const arch = process.arch === 'x64' ? 'amd64' : process.arch;
      const candidates = [join(REPO_ROOT, 'dist', 'e2e', 'hub'), join(REPO_ROOT, 'dist', `${HUB_BIN}-${process.platform}-${arch}`)];
      return candidates.find((p) => existsSync(p));
    }

    beforeAll(async () => {
      if (!findSSH()) {
        state.skipReason = 'ssh client not installed on host';
        return;
      }
      const info = await docker(['info'], 5000);
      if (info.exitCode !== 0) {
        state.skipReason = 'Docker daemon not available';
        return;
      }
      const build = await docker(['build', '-t', IMAGE_NAME, DOCKER_CTX], 120_000);
      if (build.exitCode !== 0) {
        throw new Error(`docker build ${IMAGE_NAME} failed:\n${build.stdout}\n${build.stderr}`);
      }

      state.keysDir = tempDir('sshd-it-keys-');
      state.encKey = join(state.keysDir, 'id_enc');
      state.plainKey = join(state.keysDir, 'id_plain');
      const k1 = await execa('ssh-keygen', ['-q', '-t', 'ed25519', '-N', state.encKeyPassphrase, '-f', state.encKey], {
        reject: false,
      });
      if (k1.exitCode !== 0) throw new Error(`ssh-keygen encKey failed: ${k1.stderr}`);
      chmodSync(state.encKey, 0o600);
      const k2 = await execa('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', state.plainKey], { reject: false });
      if (k2.exitCode !== 0) throw new Error(`ssh-keygen plainKey failed: ${k2.stderr}`);
      chmodSync(state.plainKey, 0o600);

      const encPub = readFileSync(`${state.encKey}.pub`, 'utf8').trim();
      const plainPub = readFileSync(`${state.plainKey}.pub`, 'utf8').trim();

      state.network = `${SLUG}-it-net-${state.runId}`;
      const net = await docker(['network', 'create', '--label', `${SLUG}.it.sshd=${state.runId}`, state.network], 10_000);
      if (net.exitCode !== 0) throw new Error(`docker network create failed: ${net.stderr}`);

      state.jump = await startSshdContainer(`${SLUG}-it-jump-${state.runId}`, {
        publish: true,
        env: {
          TEST_PASSWORD: state.pwdPass,
          KBD_PASSWORD: state.kbdPass,
          MFA_PASSWORD: state.mfaPass,
          JUMP_PASSWORD: state.jumpPass,
          KEY_AUTHORIZED_KEY: encPub,
          MFA_AUTHORIZED_KEY: encPub,
          JUMP_AUTHORIZED_KEY: plainPub,
        },
      });
      state.target = await startSshdContainer(`${SLUG}-it-target-${state.runId}`, {
        publish: false,
        env: {
          TEST_PASSWORD: state.pwdPass,
          KEY_AUTHORIZED_KEY: plainPub,
          JUMP_AUTHORIZED_KEY: plainPub,
        },
      });
      state.ready = true;
    }, 120_000);

    afterAll(async () => {
      if (state.runId) {
        const list = await docker(['ps', '-aq', '--filter', `label=${SLUG}.it.sshd=${state.runId}`], 5000);
        const ids = list.stdout
          .split(/\s+/)
          .map((s) => s.trim())
          .filter(Boolean);
        if (ids.length) await docker(['rm', '-f', ...ids], 15_000);
        if (state.network) await docker(['network', 'rm', state.network], 10_000);
      }
      for (const root of state.shortTmpRoots) rmSync(root, { recursive: true, force: true });
    }, 30_000);

    test('password auth: wrong-password re-prompt, saved password by kind, auto-login, and forget on password change', async () => {
      if (!state.ready) return;
      const jump = state.jump!;
      const cfg = [
        'Host pwd-box',
        '  HostName 127.0.0.1',
        `  Port ${jump.port}`,
        '  User pwduser',
        '  PubkeyAuthentication no',
        '  KbdInteractiveAuthentication no',
        '',
      ].join('\n');

      await withIsolatedHome(cfg, async ({ controlDir, hubSSH }) => {
        const f = await makeLoginHub(controlDir, hubSSH, 'pwd-box');
        const opts = sshOpts(controlDir, hubSSH, 'pwd-box');
        try {
          // 1. Start login -> hostkey prompt -> accept -> wrong password -> re-prompt -> right password (remember: true).
          let step = (await f.call('POST', '/api/m/box/auth/login', {})).json;
          expect(step.prompt.kind).toBe('hostkey');
          expect(step.prompt.fingerprint).toBe(jump.fingerprint);

          step = (
            await f.call('POST', '/api/m/box/auth/login', {
              login: step.login,
              accept_host_key: jump.fingerprint,
            })
          ).json;
          expect(step.prompt.kind).toBe('password');
          expect(step.prompt.remember).toBe(true);

          // Wrong password with remember=true -> real sshd denies and ssh re-prompts.
          step = (
            await f.call('POST', '/api/m/box/auth/login', {
              login: step.login,
              value: 'definitely-wrong-password',
              remember: true,
            })
          ).json;
          expect(step.done).toBeUndefined();
          expect(step.prompt.kind).toBe('password');

          // Right password replaces the wrong one in remember list and succeeds.
          step = (
            await f.call('POST', '/api/m/box/auth/login', {
              login: step.login,
              value: state.pwdPass,
              remember: true,
            })
          ).json;
          expect(step).toEqual({ done: true, ok: true, saved: true });
          expect(f.stored().map((s) => s.kind)).toEqual(['password']);

          // 2. Drop ControlMaster, then auto-login with saved password.
          await stopMaster(opts);
          expect(await f.auto()).toBe(true);
          const who = (await run(opts, 'id -un', { timeoutMs: 10_000 })).trim();
          expect(who).toBe('pwduser');

          // 3. Rotate password on sshd -> auto() fails once and forgets saved password.
          const rotated = `pw-rot-${randomBytes(4).toString('hex')}`;
          await docker(['exec', jump.id, 'sh', '-c', `printf 'pwduser:%s\\n' '${rotated}' | chpasswd`], 5000);
          try {
            await stopMaster(opts);
            expect(await f.auto()).toBe(false);
            expect(f.stored()).toEqual([]);
          } finally {
            await docker(['exec', jump.id, 'sh', '-c', `printf 'pwduser:%s\\n' '${state.pwdPass}' | chpasswd`], 5000);
          }
        } finally {
          await stopMaster(opts);
        }
      });
    }, 45_000);

    test('passphrase-encrypted key auth: wrong-passphrase re-prompt, saved passphrase by kind, and forget on key change', async () => {
      if (!state.ready) return;
      const jump = state.jump!;
      // Copy encrypted key so we can change its passphrase cleanly for the forget check.
      const keyCopy = join(tempDir('sshd-it-keycopy-'), 'id_enc_copy');
      writeFileSync(keyCopy, readFileSync(state.encKey), { mode: 0o600 });
      chmodSync(keyCopy, 0o600);

      const cfg = [
        'Host key-box',
        '  HostName 127.0.0.1',
        `  Port ${jump.port}`,
        '  User keyuser',
        `  IdentityFile "${keyCopy}"`,
        '  IdentitiesOnly yes',
        '  PasswordAuthentication no',
        '  KbdInteractiveAuthentication no',
        '',
      ].join('\n');

      await withIsolatedHome(cfg, async ({ controlDir, hubSSH }) => {
        const f = await makeLoginHub(controlDir, hubSSH, 'key-box');
        const opts = sshOpts(controlDir, hubSSH, 'key-box');
        try {
          let step = (await f.call('POST', '/api/m/box/auth/login', {})).json;
          expect(step.prompt.kind).toBe('hostkey');
          step = (
            await f.call('POST', '/api/m/box/auth/login', {
              login: step.login,
              accept_host_key: jump.fingerprint,
            })
          ).json;
          expect(step.prompt.kind).toBe('passphrase');
          expect(step.prompt.remember).toBe(true);

          // Wrong passphrase -> real OpenSSH re-prompts for passphrase.
          step = (
            await f.call('POST', '/api/m/box/auth/login', {
              login: step.login,
              value: 'wrong-passphrase',
              remember: true,
            })
          ).json;
          expect(step.done).toBeUndefined();
          expect(step.prompt.kind).toBe('passphrase');

          // Right passphrase -> unlocks key and saves only the valid passphrase.
          step = (
            await f.call('POST', '/api/m/box/auth/login', {
              login: step.login,
              value: state.encKeyPassphrase,
              remember: true,
            })
          ).json;
          expect(step).toEqual({ done: true, ok: true, saved: true });
          expect(f.stored().map((s) => s.kind)).toEqual(['passphrase']);

          // Drop ControlMaster -> auto() authenticates with saved passphrase.
          await stopMaster(opts);
          expect(await f.auto()).toBe(true);
          expect((await run(opts, 'id -un', { timeoutMs: 10_000 })).trim()).toBe('keyuser');

          // Re-encrypt keyCopy with a different passphrase -> auto() fails once and forgets passphrase.
          const rekey = await execa('ssh-keygen', ['-q', '-p', '-P', state.encKeyPassphrase, '-N', 'rotated-pp', '-f', keyCopy], {
            reject: false,
          });
          expect(rekey.exitCode).toBe(0);
          await stopMaster(opts);
          expect(await f.auto()).toBe(false);
          expect(f.stored()).toEqual([]);
        } finally {
          await stopMaster(opts);
        }
      });
    }, 45_000);

    test('keyboard-interactive (PAM): real challenge-response prompt kind, login, and saved-secret reuse', async () => {
      if (!state.ready) return;
      const jump = state.jump!;
      const cfg = [
        'Host kbd-box',
        '  HostName 127.0.0.1',
        `  Port ${jump.port}`,
        '  User kbduser',
        '  PubkeyAuthentication no',
        '  PasswordAuthentication no',
        '  KbdInteractiveAuthentication yes',
        '',
      ].join('\n');

      await withIsolatedHome(cfg, async ({ controlDir, hubSSH }) => {
        const f = await makeLoginHub(controlDir, hubSSH, 'kbd-box');
        const opts = sshOpts(controlDir, hubSSH, 'kbd-box');
        try {
          let step = (await f.call('POST', '/api/m/box/auth/login', {})).json;
          expect(step.prompt.kind).toBe('hostkey');
          step = (
            await f.call('POST', '/api/m/box/auth/login', {
              login: step.login,
              accept_host_key: jump.fingerprint,
            })
          ).json;
          // OpenSSH PAM keyboard-interactive sends "(kbduser@...) Password:" -> classified as 'password'.
          expect(step.prompt.kind).toBe('password');
          expect(step.prompt.remember).toBe(true);
          expect(step.prompt.text.toLowerCase()).toContain('password:');

          step = (
            await f.call('POST', '/api/m/box/auth/login', {
              login: step.login,
              value: state.kbdPass,
              remember: true,
            })
          ).json;
          expect(step).toEqual({ done: true, ok: true, saved: true });

          // Confirm sshd actually authenticated via keyboard-interactive/pam (not plain password auth).
          const log = await docker(['exec', jump.id, 'cat', '/var/log/sshd.log'], 5000);
          expect(log.stdout).toContain('Accepted keyboard-interactive/pam for kbduser');

          await stopMaster(opts);
          expect(await f.auto()).toBe(true);
          expect((await run(opts, 'id -un', { timeoutMs: 10_000 })).trim()).toBe('kbduser');
        } finally {
          await stopMaster(opts);
        }
      });
    }, 45_000);

    test('2FA (AuthenticationMethods publickey,password): saves passphrase and password distinctly and forgets only the wrong one', async () => {
      if (!state.ready) return;
      const jump = state.jump!;
      const cfg = [
        'Host mfa-box',
        '  HostName 127.0.0.1',
        `  Port ${jump.port}`,
        '  User mfauser',
        `  IdentityFile "${state.encKey}"`,
        '  IdentitiesOnly yes',
        '',
      ].join('\n');

      await withIsolatedHome(cfg, async ({ controlDir, hubSSH }) => {
        const f = await makeLoginHub(controlDir, hubSSH, 'mfa-box');
        const opts = sshOpts(controlDir, hubSSH, 'mfa-box');
        try {
          let step = (await f.call('POST', '/api/m/box/auth/login', {})).json;
          expect(step.prompt.kind).toBe('hostkey');
          step = (
            await f.call('POST', '/api/m/box/auth/login', {
              login: step.login,
              accept_host_key: jump.fingerprint,
            })
          ).json;
          // First factor: encrypted key passphrase.
          expect(step.prompt.kind).toBe('passphrase');
          step = (
            await f.call('POST', '/api/m/box/auth/login', {
              login: step.login,
              value: state.encKeyPassphrase,
              remember: true,
            })
          ).json;
          // Second factor: account password.
          expect(step.prompt.kind).toBe('password');
          step = (
            await f.call('POST', '/api/m/box/auth/login', {
              login: step.login,
              value: state.mfaPass,
              remember: true,
            })
          ).json;
          expect(step).toEqual({ done: true, ok: true, saved: true });

          // Both secret kinds stored together without overwriting each other.
          expect(
            f
              .stored()
              .map((s) => s.kind)
              .sort(),
          ).toEqual(['passphrase', 'password']);

          await stopMaster(opts);
          expect(await f.auto()).toBe(true);
          expect((await run(opts, 'id -un', { timeoutMs: 10_000 })).trim()).toBe('mfauser');

          // Rotate mfauser's password: passphrase unlocks key, password fails -> only password is forgotten.
          const rotated = `mf-rot-${randomBytes(4).toString('hex')}`;
          await docker(['exec', jump.id, 'sh', '-c', `printf 'mfauser:%s\\n' '${rotated}' | chpasswd`], 5000);
          try {
            await stopMaster(opts);
            expect(await f.auto()).toBe(false);
            expect(f.stored().map((s) => s.kind)).toEqual(['passphrase']);
          } finally {
            await docker(['exec', jump.id, 'sh', '-c', `printf 'mfauser:%s\\n' '${state.mfaPass}' | chpasswd`], 5000);
          }
        } finally {
          await stopMaster(opts);
        }
      });
    }, 45_000);

    test('ControlMaster reuse: second ssh session reuses control socket without invoking askpass again', async () => {
      if (!state.ready) return;
      const jump = state.jump!;
      const cfg = [
        'Host reuse-box',
        '  HostName 127.0.0.1',
        `  Port ${jump.port}`,
        '  User pwduser',
        '  PubkeyAuthentication no',
        '  KbdInteractiveAuthentication no',
        '',
      ].join('\n');

      await withIsolatedHome(cfg, async ({ controlDir, hubSSH }) => {
        const askpass = new Askpass({ dir: controlDir, hubSSH });
        const opts = sshOpts(controlDir, hubSSH, 'reuse-box');
        try {
          const firstPrompts: Prompt['kind'][] = [];
          const r1 = await askpass.login({
            target: 'reuse-box',
            hostKeys: true,
            ask: async (p) => {
              firstPrompts.push(p.kind);
              return p.kind === 'hostkey' ? TRUST_HOST_KEY : state.pwdPass;
            },
          });
          expect(r1).toEqual({ ok: true });
          expect(firstPrompts).toEqual(['hostkey', 'password']);

          // BatchMode run reuses the ControlMaster with zero prompts.
          expect((await run(opts, 'echo REUSED_OK', { timeoutMs: 10_000 })).trim()).toBe('REUSED_OK');

          // A second Askpass.login must also reuse the ControlMaster without invoking ask().
          let secondPrompts = 0;
          const r2 = await askpass.login({
            target: 'reuse-box',
            hostKeys: true,
            ask: async () => {
              secondPrompts++;
              return null;
            },
          });
          expect(r2).toEqual({ ok: true });
          expect(secondPrompts).toBe(0);

          // Stopping the ControlMaster forces BatchMode to fail with AuthRequiredError.
          await stopMaster(opts);
          await expect(run(opts, 'echo AFTER_STOP', { timeoutMs: 10_000 })).rejects.toThrow(AuthRequiredError);
        } finally {
          await stopMaster(opts);
        }
      });
    }, 45_000);

    test('real ~/.ssh/config (CanonicalizeHostname, Match user on ProxyJump, 2-hop sshd), ownHost accept/reject, and ssh-keygen -H import', async () => {
      if (!state.ready) return;
      const jump = state.jump!;
      const target = state.target!;

      // Rogue ProxyCommand script simulating a nested ssh asking about a foreign host key.
      const rogueDir = tempDir('sshd-it-rogue-');
      const rogueCmd = join(rogueDir, 'rogue-proxy.sh');
      writeFileSync(
        rogueCmd,
        `#!/bin/sh
SSH_ASKPASS_PROMPT=confirm "$SSH_ASKPASS" "The authenticity of host 'rogue.example (192.0.2.99)' can't be established.
ED25519 key fingerprint is ${jump.fingerprint}.
Are you sure you want to continue connecting (yes/no/[fingerprint])? " >/dev/null && exit 0
echo "Host key verification failed." >&2
exit 1
`,
        { mode: 0o700 },
      );
      chmodSync(rogueCmd, 0o700);

      const cfg = [
        'CanonicalizeHostname yes',
        'CanonicalDomains localhost',
        '',
        'Host canon-jump',
        '  User jumpuser',
        `  IdentityFile "${state.plainKey}"`,
        '  IdentitiesOnly yes',
        '',
        'Match canonical host canon-jump.localhost',
        `  Port ${jump.port}`,
        '',
        'Host deep-target',
        `  HostName ${target.name}`,
        '  Port 22',
        '  User keyuser',
        '  ProxyJump jumpuser@jump-alias',
        `  IdentityFile "${state.plainKey}"`,
        '  IdentitiesOnly yes',
        '',
        'Match host jump-alias user jumpuser',
        '  HostName 127.0.0.1',
        `  Port ${jump.port}`,
        '  HostKeyAlias bastion-alias',
        `  IdentityFile "${state.plainKey}"`,
        '  IdentitiesOnly yes',
        '',
        'Host evil-proxy',
        '  HostName 127.0.0.1',
        `  Port ${jump.port}`,
        `  ProxyCommand "${rogueCmd}"`,
        '',
      ].join('\n');

      // A & B & C: CanonicalizeHostname + Match canonical, 2-hop ProxyJump with Match user + HostKeyAlias, and foreign host rejection.
      await withIsolatedHome(cfg, async ({ controlDir, hubSSH }) => {
        const askpass = new Askpass({ dir: controlDir, hubSSH });
        const canonOpts = sshOpts(controlDir, hubSSH, 'canon-jump');
        const deepOpts = sshOpts(controlDir, hubSSH, 'deep-target');
        try {
          // A. CanonicalizeHostname yes + CanonicalDomains localhost + Match canonical.
          const canonHosts: string[] = [];
          const rCanon = await askpass.login({
            target: 'canon-jump',
            hostKeys: true,
            ask: async (p) => {
              if (p.hostKey) canonHosts.push(p.hostKey.host);
              return p.kind === 'hostkey' ? TRUST_HOST_KEY : null;
            },
          });
          expect(rCanon).toEqual({ ok: true });
          expect(canonHosts).toHaveLength(1);
          expect(canonHosts[0]!.toLowerCase()).toStartWith(`[canon-jump.localhost]:${jump.port}`);

          // B. Multi-hop ProxyJump across 2 real sshd containers:
          //    `Match host jump-alias user jumpuser` sets HostName/Port/HostKeyAlias on the jump hop;
          //    ownHost must accept BOTH `bastion-alias` and `target.name`.
          const jumpHosts: Array<{ host: string; fp: string }> = [];
          const rDeep = await askpass.login({
            target: 'deep-target',
            hostKeys: true,
            ask: async (p) => {
              if (p.hostKey) jumpHosts.push({ host: p.hostKey.host, fp: p.hostKey.fingerprint });
              return p.kind === 'hostkey' ? TRUST_HOST_KEY : null;
            },
          });
          expect(rDeep).toEqual({ ok: true });
          expect(jumpHosts.map((h) => h.fp)).toEqual([jump.fingerprint, target.fingerprint]);
          expect(jumpHosts[0]!.host.toLowerCase()).toStartWith('bastion-alias ');
          expect(jumpHosts[1]!.host.toLowerCase()).toStartWith(`${target.name.toLowerCase()} `);

          // Verify the command actually ran on the second (unreachable-directly) target container.
          const remoteHost = (await run(deepOpts, 'hostname', { timeoutMs: 10_000 })).trim();
          const targetHostname = (await docker(['exec', target.id, 'hostname'], 5000)).stdout.trim();
          expect(remoteHost).toBe(targetHostname);

          // C. Foreign host-key prompt from ProxyCommand must be rejected by ownHost without asking the user.
          const evilAsked: Prompt[] = [];
          const rEvil = await askpass.login({
            target: 'evil-proxy',
            hostKeys: true,
            ask: async (p) => {
              evilAsked.push(p);
              return TRUST_HOST_KEY;
            },
          });
          expect(rEvil.ok).toBe(false);
          expect(rEvil.code).toBe('host_key');
          expect(evilAsked).toEqual([]);
        } finally {
          await stopMaster(deepOpts);
          await stopMaster(canonOpts);
        }
      });

      // D. Real `ssh-keygen -H` hashed known_hosts one-time upgrade import.
      await withIsolatedHome(cfg, async ({ sshDir, controlDir, hubSSH }) => {
        const userKH = join(sshDir, 'known_hosts');
        const keyBody = (pub: string) => pub.split(/\s+/).slice(0, 2).join(' ');
        writeFileSync(
          userKH,
          [
            `bastion-alias ${keyBody(jump.hostPubKey)}`,
            `${target.name} ${keyBody(target.hostPubKey)}`,
            `unrelated.example ${keyBody(jump.hostPubKey)}`,
            '',
          ].join('\n'),
          { mode: 0o600 },
        );
        const hashRes = await execa('ssh-keygen', ['-H', '-f', userKH], { reject: false });
        expect(hashRes.exitCode).toBe(0);
        rmSync(`${userKH}.old`, { force: true });
        const hashedText = readFileSync(userKH, 'utf8');
        expect(hashedText).toContain('|1|');
        expect(hashedText).not.toContain('bastion-alias');

        // Run one-time upgrade import for `deep-target` (must import both hashed jump + target, not unrelated.example).
        hubSSH.start(() => ['deep-target']);
        await hubSSH.ready();
        const importedEntries = knownHosts(readFileSync(hubSSH.knownHosts, 'utf8'));
        expect(importedEntries).toHaveLength(2);
        expect(importedEntries.every((e) => e.hashed)).toBe(true);
        expect(importedEntries.map((e) => e.fingerprint).sort()).toEqual([jump.fingerprint, target.fingerprint].sort());

        // Connect through jump -> target with hostKeys: false: zero host-key prompts needed!
        const askpass = new Askpass({ dir: controlDir, hubSSH });
        const deepOpts = sshOpts(controlDir, hubSSH, 'deep-target');
        try {
          let prompts = 0;
          const r = await askpass.login({
            target: 'deep-target',
            hostKeys: false,
            ask: async () => {
              prompts++;
              return null;
            },
          });
          expect(r).toEqual({ ok: true });
          expect(prompts).toBe(0);
        } finally {
          await stopMaster(deepOpts);
        }
      });
    }, 60_000);

    test('real Linux ssh_missing: verifies ssh absence in alpine:3.22 and ssh_missing classification inside a Linux container without ssh', async () => {
      if (!state.ready) return;
      // 1. Minimal alpine:3.22 with clean standard PATH has no ssh binary at all.
      const alpineCheck = await docker(
        [
          'run',
          '--rm',
          '--label',
          `${SLUG}.it.sshd=${state.runId}`,
          '-e',
          'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
          'alpine:3.22',
          'sh',
          '-c',
          'command -v ssh',
        ],
        15_000,
      );
      expect(alpineCheck.exitCode).not.toBe(0);

      // 2. Run real requireSSH() + HubSSH.start() on Linux inside a throwaway container with ssh removed.
      const linuxTestImg = `${SLUG}-linux-test:latest`;
      const hasLinuxTest = (await docker(['image', 'inspect', linuxTestImg], 5000)).exitCode === 0;
      if (hasLinuxTest) {
        const script = [
          "import { join } from 'node:path';",
          "import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';",
          "import { deployCode } from './kernel/machines/transport/errors.ts';",
          "import { findSSH, HubSSH, requireSSH } from './kernel/machines/transport/hubssh.ts';",
          'let code = "";',
          'try { requireSSH(); } catch (e) { code = deployCode(e) ?? ""; }',
          'const logs: string[] = [];',
          'const dir = mkdtempSync("/tmp/no-ssh-");',
          'mkdirSync(join(dir, "s"), { mode: 0o700 });',
          'const h = new HubSSH(join(dir, "settings.json"), join(dir, "s"), (m) => logs.push(m));',
          'h.start(() => ["u@example"]);',
          'await h.ready();',
          'rmSync(dir, { recursive: true, force: true });',
          'console.log(JSON.stringify({ platform: process.platform, found: findSSH() ?? null, code, logs }));',
        ].join('\n');
        const res = await docker(
          [
            'run',
            '--rm',
            '--label',
            `${SLUG}.it.sshd=${state.runId}`,
            '-v',
            `${REPO_ROOT}:/work:ro`,
            '-w',
            '/work/backend',
            linuxTestImg,
            'sh',
            '-c',
            `rm -f /usr/bin/ssh && ! command -v ssh >/dev/null 2>&1 && HOME=/tmp bun -e ${shQuote(script)}`,
          ],
          30_000,
        );
        expect(res.exitCode, res.stderr || res.stdout).toBe(0);
        const out = JSON.parse(res.stdout.trim()) as {
          platform: string;
          found: string | null;
          code: string;
          logs: string[];
        };
        expect(out.platform).toBe('linux');
        expect(out.found).toBeNull();
        expect(out.code).toBe('ssh_missing');
        expect(out.logs.some((l) => l.includes('there is no ssh on this computer'))).toBe(true);
      }
    }, 45_000);

    test('compiled binary ssh-askpass self-invocation and remote-mode headless serve over Noise IK hublink', async () => {
      if (!state.ready) return;
      const bin = resolveCompiledHubBinary();
      if (!bin) {
        // Skipped until Stage 1 build (`dist/e2e/hub` or `dist/<hub>-<os>-<arch>`) exists.
        return;
      }
      const jump = state.jump!;

      // 1. Direct compiled binary `ssh-askpass` subcommand self-invocation against real Docker sshd.
      const cfg = [
        'Host bin-box',
        '  HostName 127.0.0.1',
        `  Port ${jump.port}`,
        '  User pwduser',
        '  PubkeyAuthentication no',
        '  KbdInteractiveAuthentication no',
        '',
      ].join('\n');
      await withIsolatedHome(cfg, async ({ controlDir, hubSSH }) => {
        const askpass = new Askpass({ dir: controlDir, hubSSH, command: [bin, ASKPASS_CMD] });
        const opts = sshOpts(controlDir, hubSSH, 'bin-box');
        try {
          const seen: Prompt['kind'][] = [];
          const r = await askpass.login({
            target: 'bin-box',
            hostKeys: true,
            ask: async (p) => {
              seen.push(p.kind);
              return p.kind === 'hostkey' ? TRUST_HOST_KEY : state.pwdPass;
            },
          });
          expect(r).toEqual({ ok: true });
          expect(seen).toEqual(['hostkey', 'password']);
          expect((await run(opts, 'id -un', { timeoutMs: 10_000 })).trim()).toBe('pwduser');
        } finally {
          await stopMaster(opts);
        }
      });

      // 2. Compiled binary in headless remote mode (`serve --parent-stdio` over Noise IK hublink),
      //    signing in to real Docker sshd so `Bun.isStandaloneExecutable` self-invokes `ssh-askpass`.
      const inst = `it-${randomBytes(3).toString('hex')}`;
      const home = tempDir('sshd-it-serve-');
      removeAtEnd(runDir(join(home, dataDir(inst))));
      const serveCtl = makeControlDir(inst);
      const child: ChildProcessWithoutNullStreams = spawn(bin, ['serve', '--instance', inst, '--parent-stdio', '--machine', 'none'], {
        env: { PATH: process.env.PATH ?? '', HOME: home },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', (c: string) => (stderr += c));
      const targetUri = `ssh://pwduser@127.0.0.1:${jump.port}`;
      try {
        const ready = await new Promise<Record<string, unknown>>((resolveReady, rejectReady) => {
          let buf = '';
          const timer = setTimeout(() => rejectReady(new Error(`serve ready timeout; stderr:\n${stderr}`)), 30_000);
          child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
            buf += chunk;
            const nl = buf.indexOf('\n');
            if (nl >= 0) {
              clearTimeout(timer);
              try {
                resolveReady(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
              } catch (e) {
                rejectReady(e);
              }
            }
          });
          child.once('exit', (code) => {
            clearTimeout(timer);
            rejectReady(new Error(`compiled serve exited with ${code}; stderr:\n${stderr}`));
          });
        });

        const sock = String(ready.socket);
        const kp = generateX25519KeyPair();
        const paired = await callSocketOwner(sock, {
          op: 'pair',
          pubkey: Buffer.from(kp.publicKey).toString('hex'),
          name: 'it-admin',
          deviceClass: 'desktop',
        });
        expect(paired).toMatchObject({ ok: true });

        const session = await openClientSession(await connectSocket(sock, { relayed: true }), {
          hello: {
            proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
            api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
            caps: [],
            build: 'test',
          },
          staticKeyPair: kp,
          serverStaticPubKey: Buffer.from(String(ready.pubkey), 'hex'),
        });
        const host = `${String(ready.hubId)}.hub.localhost`;
        const call = async (method: string, path: string, body?: unknown) => {
          const res = await sendHublinkRequest(session, {
            method,
            url: `https://${host}${path}`,
            headers: { Host: host, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          });
          return { status: res.status, json: (await res.json()) as any };
        };
        try {
          const added = await call('POST', '/api/machines', { label: 'docker-pwd', target: targetUri });
          expect(added.status).toBe(201);
          const mid = String(added.json.id);

          let step = (await call('POST', `/api/m/${mid}/auth/login`, {})).json;
          expect(step.prompt.kind).toBe('hostkey');
          expect(step.prompt.fingerprint).toBe(jump.fingerprint);

          step = (
            await call('POST', `/api/m/${mid}/auth/login`, {
              login: step.login,
              accept_host_key: jump.fingerprint,
            })
          ).json;
          expect(step.prompt.kind).toBe('password');

          step = (
            await call('POST', `/api/m/${mid}/auth/login`, {
              login: step.login,
              value: state.pwdPass,
              remember: false,
            })
          ).json;
          expect(step).toEqual({ done: true, ok: true });
        } finally {
          session.close();
        }
      } finally {
        child.stdin.end();
        child.kill('SIGTERM');
        await new Promise<void>((r) => {
          const t = setTimeout(() => {
            child.kill('SIGKILL');
            r();
          }, 5000);
          child.once('exit', () => {
            clearTimeout(t);
            r();
          });
        });
        // Clean up any control master & private control dir created for this throwaway instance.
        await stopMaster({
          target: targetUri,
          controlDir: serveCtl,
          config: existsSync(join(serveCtl, 'ssh_config')) ? ['-F', join(serveCtl, 'ssh_config')] : [],
          builds: async () => {
            throw new Error('unused');
          },
          logger: discard,
          instance: inst,
        }).catch(() => {});
        rmSync(serveCtl, { recursive: true, force: true });
      }
    }, 60_000);
  },
);

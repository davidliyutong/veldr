// A page's ssh sign-in and the saved sign-in secrets: an answer is kept in
// the vault only when asked and once ssh has authenticated; the hub uses it
// once per attempt and forgets one that was refused; a locked vault gives
// and keeps none; a removed machine's is gone; one-time codes are never
// kept; and no secret is in an answer, the audit log or the vault's file.
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Registry } from '#kernel/machines/registry.ts';
import { LOCAL_ID, type Spec } from '#kernel/machines/spec.ts';
import {
  Askpass,
  TRUST_HOST_KEY,
  classifyPrompt,
  unknownHost,
  type LoginOptions,
  type LoginResult,
  type Prompt,
} from '#kernel/machines/transport/askpass.ts';
import {
  BAD_PASSPHRASE_PROMPT,
  fakeSSH,
  HOST_KEY_FINGERPRINT,
  OTP_PROMPT,
  PASSPHRASE_PROMPT,
  PASSWORD_PROMPT,
  type FakeMode,
  type FakeSSH,
} from '#kernel/machines/transport/testdata/fakessh.ts';
import { localSpec, sshSpec, testHub, testMachines } from '#kernel/testing.ts';
import { extended } from '#shared/testdata/extended.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { vaultFeature } from '#features/vault/hub.ts';
import { machinesFeature } from './hub.ts';

const PASS = 'correct horse';
const SECRET = 'hunter2-of-the-gpu-box';
const GPU: Spec = sshSpec('gpu', 'u@gpu');

const stops: Array<() => void> = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
});

interface MockSSH {
  server(mode: FakeMode, o?: { password?: string; passphrase?: string; otp?: string }): void;
  runs(): number;
  lastTries(): number | undefined;
  waitStarted(): Promise<void>;
}

/** Fast in-memory Askpass double implementing the same server modes as fakessh.ts
 * without spawning shell/ssh subprocesses for every login attempt. */
function fakeAskpass(supported: boolean): { askpass: Askpass; ssh: MockSSH } {
  let mode: FakeMode = 'none';
  let want = { password: '', passphrase: '', otp: '' };
  let runCount = 0;
  let lastTriesVal: number | undefined;
  let started = Promise.withResolvers<void>();

  const promptOf = (text: string, hint = '', hostKeys = false): Prompt | null => {
    const kind = classifyPrompt(text, hint);
    if (kind === 'hostkey') {
      if (!hostKeys) return null;
      const hostKey = unknownHost(text);
      if (!hostKey) return null;
      // Only a question about the target host itself (matches Askpass's ownHost).
      const hostName = hostKey.host.split(/\s+/)[0]!.toLowerCase();
      if (hostName !== 'gpu') return null;
      return { kind, text, hostKey };
    }
    return { kind, text };
  };

  const askpass = {
    supported,
    async login(o: LoginOptions): Promise<LoginResult> {
      runCount++;
      lastTriesVal = o.tries;
      started.resolve();
      const ask = async (text: string, hint = ''): Promise<string | null> => {
        const p = promptOf(text, hint, o.hostKeys === true);
        if (!p) return null;
        return o.ask(p);
      };
      const doPassword = async (): Promise<LoginResult> => {
        const a = await ask(PASSWORD_PROMPT);
        return a === want.password ? { ok: true } : { ok: false, code: 'denied' };
      };
      switch (mode) {
        case 'none':
          return { ok: true };
        case 'hang':
          await new Promise<void>((resolve) => {
            if (o.signal?.aborted) return resolve();
            o.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          return { ok: false, code: 'cancelled' };
        case 'password':
          return doPassword();
        case 'key-then-password': {
          const a = await ask(PASSPHRASE_PROMPT);
          if (a !== null) {
            if (a === want.passphrase) return { ok: true };
            const b = await ask(BAD_PASSPHRASE_PROMPT);
            if (b !== null && b === want.passphrase) return { ok: true };
          }
          return doPassword();
        }
        case 'key-and-password': {
          const a = await ask(PASSPHRASE_PROMPT);
          if (a !== want.passphrase) return { ok: false, code: 'denied' };
          return doPassword();
        }
        case 'password-then-otp': {
          const pw = await doPassword();
          if (!pw.ok) return pw;
          const otp = await ask(OTP_PROMPT);
          return otp === want.otp ? { ok: true } : { ok: false, code: 'denied' };
        }
        case 'hostkey': {
          const a = await ask(
            "The authenticity of host 'gpu (10.0.0.1)' can't be established. Are you sure you want to continue connecting (yes/no/[fingerprint])?",
            'confirm',
          );
          if (a !== TRUST_HOST_KEY) return { ok: false, code: 'host_key' };
          return doPassword();
        }
        case 'hostkey-new': {
          const a = await ask(
            `The authenticity of host 'gpu (10.0.0.1)' can't be established.\nED25519 key fingerprint is ${HOST_KEY_FINGERPRINT}.\nThis key is not known by any other names.\nAre you sure you want to continue connecting (yes/no/[fingerprint])?`,
            'confirm',
          );
          if (a !== TRUST_HOST_KEY) return { ok: false, code: 'host_key' };
          return doPassword();
        }
        case 'hostkey-other': {
          const a = await ask(
            `The authenticity of host 'bastion (10.0.0.9)' can't be established.\nED25519 key fingerprint is ${HOST_KEY_FINGERPRINT}.\nAre you sure you want to continue connecting (yes/no/[fingerprint])?`,
            'confirm',
          );
          if (a !== TRUST_HOST_KEY) return { ok: false, code: 'host_key' };
          return doPassword();
        }
      }
    },
  } as unknown as Askpass;

  return {
    askpass,
    ssh: {
      server(m, o = {}) {
        mode = m;
        want = { password: o.password ?? '', passphrase: o.passphrase ?? '', otp: o.otp ?? '' };
        started = Promise.withResolvers<void>();
      },
      runs: () => runCount,
      lastTries: () => lastTriesVal,
      waitStarted: () => started.promise,
    },
  };
}

interface F {
  ssh: MockSSH;
  realSSH?: FakeSSH;
  vaultPath: string;
  token: string;
  call(method: string, path: string, body?: unknown, viewer?: boolean): Promise<{ status: number; json: any; text: string }>;
  /** What the hosts' dial asks when ssh could not authenticate. */
  auto(): Promise<boolean>;
  audited(): string;
  hub: ReturnType<typeof testHub>;
  machines: ReturnType<typeof testMachines>;
  /** The machines file's entries of the vault's file. */
  stored(): Array<{ machine: string; kind: string }>;
}

async function fixture(o: { controlDir?: string; passphrase?: boolean; other?: 'view' | 'operate'; real?: boolean } = {}): Promise<F> {
  const dir = tempDir('sshlogin-');
  const controlDir = o.controlDir ?? dir;
  const realSSH = o.real ? fakeSSH(tempDir('fakessh-')) : undefined;
  const mock = o.real ? undefined : fakeAskpass(controlDir !== '');
  const askpass = realSSH ? new Askpass({ dir: controlDir, ssh: realSSH.ssh }) : mock!.askpass;
  const ssh: MockSSH = realSSH
    ? {
        server: (m, opts) => realSSH.server(m, opts),
        runs: () => realSSH.runs(),
        lastTries: () => undefined,
        waitStarted: () => Promise.resolve(),
      }
    : mock!.ssh;
  const vaultPath = join(tempDir('vault-'), 'vault.json');
  const reg = Registry.open(join(tempDir('machines-'), 'machines.json'));
  reg.put(GPU);
  const machines = testMachines([localSpec(), GPU], { registry: reg });
  // Each hub has its own vault (a feature is set up once); the viewer's
  // only shows what a viewer is refused.
  const make = (level: 'admin' | 'operate' | 'view', path: string, ms: typeof machines) => {
    const vault = vaultFeature({ path, store: { kdf: { time: 1, memory: 8 << 10, threads: 1 } }, accessLog: { db: '' } });
    return testHub({
      features: [
        machinesFeature({
          home: () => '',
          controlDir,
          secrets: () => vault.ssh(),
          askpass,
          loginTiming: { promptTimeoutMs: 5000, loginTimeoutMs: 10_000, autoTimeoutMs: 10_000 },
        }),
        vault,
      ],
      machines: ms,
      level,
      settings: { 'plugins.vault.enabled': true },
    });
  };
  const hub = make('admin', vaultPath, machines);
  // The other hub's user: a viewer, or an operator (sharing the machines).
  const viewer =
    o.other === 'operate'
      ? make('operate', join(tempDir('vault-'), 'vault.json'), machines)
      : make('view', join(tempDir('vault-'), 'vault.json'), testMachines([localSpec(), GPU]));
  const f: F = {
    ssh,
    realSSH,
    vaultPath,
    token: '',
    hub,
    machines,
    async call(method, path, body, asViewer = false) {
      const res = await (asViewer ? viewer : hub).request(method, path, {
        body: body === undefined ? undefined : JSON.stringify(body),
        headers: { 'X-Vault-Session': f.token },
      });
      const text = await res.text();
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        json = text;
      }
      return { status: res.status, json, text };
    },
    auto: () => machines.storedLogin!(machines.get('gpu')!.spec(), new AbortController().signal),
    audited: () => hub.audit.text() + viewer.audit.text(),
    stored: () => (JSON.parse(readFileSync(vaultPath, 'utf8')).ssh ?? []) as Array<{ machine: string; kind: string }>,
  };
  if (o.passphrase !== false) {
    const r = await f.call('POST', '/api/p/vault/passphrase', { passphrase: PASS });
    expect(r.status).toBe(200);
    f.token = r.json.session;
  }
  return f;
}

/** Signs gpu in from a page: answers each prompt with answers' next. */
async function signIn(f: F, answers: Array<{ value: string; remember?: boolean }>) {
  const prompts: Array<{ kind: string; text: string; remember: boolean }> = [];
  let step = (await f.call('POST', '/api/m/gpu/auth/login', {})).json;
  for (const a of answers) {
    if (step.done) break;
    prompts.push(step.prompt);
    step = (await f.call('POST', '/api/m/gpu/auth/login', { login: step.login, value: a.value, remember: a.remember ?? false })).json;
  }
  return { prompts, done: step };
}

describe.skipIf(process.platform === 'win32')('saved ssh sign-in secrets', () => {
  test('kept once ssh authenticated, used once, and forgotten when refused', async () => {
    const f = await fixture();
    f.ssh.server('password', { password: SECRET });
    expect((await f.call('GET', '/api/m/gpu/auth/secret')).json).toEqual({ saved: null, secrets: [], vault: 'unlocked' });

    // Without "remember" nothing is kept.
    let r = await signIn(f, [{ value: SECRET }]);
    expect(r.prompts).toEqual([{ kind: 'password', text: PASSWORD_PROMPT, remember: true }]);
    expect(r.done).toEqual({ done: true, ok: true });
    expect(f.stored()).toEqual([]);

    // A refused answer is not kept either.
    r = await signIn(f, [{ value: 'wrong', remember: true }]);
    expect([r.done.ok, r.done.code, r.done.saved]).toEqual([false, 'denied', undefined]);
    expect(f.stored()).toEqual([]);

    r = await signIn(f, [{ value: SECRET, remember: true }]);
    expect(r.done).toEqual({ done: true, ok: true, saved: true });
    const st = (await f.call('GET', '/api/m/gpu/auth/secret')).json;
    expect([st.saved.kind, typeof st.saved.updated, st.vault]).toEqual(['password', 'string', 'unlocked']);
    expect(f.stored().map((e) => [e.machine, e.kind])).toEqual([['gpu', 'password']]);

    // The hub signs in with it, each use in the vault's access log.
    let runs = f.ssh.runs();
    expect(await f.auto()).toBe(true);
    expect(f.ssh.runs()).toBe(runs + 1);
    expect(f.ssh.lastTries()).toBe(1);
    const log = (await f.call('GET', '/api/p/vault/log')).json.log as Array<{ m: string; tool: string; result: string }>;
    expect(log.filter((a) => a.tool === 'ssh').map((a) => [a.m, a.result])).toEqual([['gpu', 'allowed']]);

    // The password changed on the machine: one attempt, then it is forgotten
    // and the next attempts start no ssh at all.
    f.ssh.server('password', { password: 'changed' });
    runs = f.ssh.runs();
    expect(await f.auto()).toBe(false);
    expect(f.ssh.runs()).toBe(runs + 1);
    expect(f.stored()).toEqual([]);
    expect(await f.auto()).toBe(false);
    expect(await f.auto()).toBe(false);
    expect(f.ssh.runs()).toBe(runs + 1);
    expect((await f.call('GET', '/api/m/gpu/auth/secret')).json.saved).toBeNull();

    // The secret is nowhere but sealed in the vault.
    const audited = f.audited();
    expect(audited).toContain('machine.ssh.login');
    expect(audited).toContain('machine.ssh.secret_saved');
    expect(audited).toContain('machine.ssh.secret_forgotten');
    for (const text of [audited, readFileSync(f.vaultPath, 'utf8')]) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain('wrong');
    }
  });

  test('a prompt the secret was not saved for is not answered with it', async () => {
    const f = await fixture();
    f.ssh.server('password', { password: SECRET });
    expect((await signIn(f, [{ value: SECRET, remember: true }])).done.saved).toBe(true);
    // The server now asks for a key's passphrase first, then the password:
    // only the password prompt gets the secret.
    f.ssh.server('key-then-password', { password: SECRET, passphrase: SECRET });
    expect(await f.auto()).toBe(true);
    // A host key question ends the attempt before any prompt: the secret was
    // not given, so it stays.
    f.ssh.server('hostkey', { password: SECRET });
    const runs = f.ssh.runs();
    expect(await f.auto()).toBe(false);
    expect(f.stored().length).toBe(1);
    // It was read but not given: only the uses that gave it are in the
    // access log, and the machine's next attempts leave ssh alone a while.
    expect(await f.auto()).toBe(false);
    expect(f.ssh.runs()).toBe(runs + 1);
    const log = (await f.call('GET', '/api/p/vault/log')).json.log as Array<{ tool: string }>;
    expect(log.filter((a) => a.tool === 'ssh').length).toBe(1);
    // A page's sign-in ends the wait.
    f.ssh.server('password', { password: SECRET });
    expect((await signIn(f, [{ value: SECRET }])).done.ok).toBe(true);
    expect(await f.auto()).toBe(true);
  });

  test("a key's passphrase and the password are kept together, each forgotten alone when wrong", async () => {
    const f = await fixture();
    // A wrong passphrase ssh asked for again is not kept: the answer after it is.
    f.ssh.server('key-then-password', { password: SECRET, passphrase: 'pp' });
    let r = await signIn(f, [
      { value: 'wrong', remember: true },
      { value: 'pp', remember: true },
    ]);
    expect(r.prompts.map((p) => [p.kind, p.remember])).toEqual([
      ['passphrase', true],
      ['passphrase', true],
    ]);
    expect(r.done).toEqual({ done: true, ok: true, saved: true });
    expect(f.stored().map((e) => e.kind)).toEqual(['passphrase']);
    // A server that wants both: both are kept, one of each kind.
    f.ssh.server('key-and-password', { password: SECRET, passphrase: 'pp' });
    r = await signIn(f, [
      { value: 'pp', remember: true },
      { value: SECRET, remember: true },
    ]);
    expect(r.done.saved).toBe(true);
    expect(
      f
        .stored()
        .map((e) => e.kind)
        .sort(),
    ).toEqual(['passphrase', 'password']);
    const st = (await f.call('GET', '/api/m/gpu/auth/secret')).json;
    expect(st.secrets.map((x: { kind: string }) => x.kind).sort()).toEqual(['passphrase', 'password']);
    expect(await f.auto()).toBe(true);
    // The password changed: the last one given goes, the passphrase stays.
    f.ssh.server('key-and-password', { password: 'changed', passphrase: 'pp' });
    expect(await f.auto()).toBe(false);
    expect(f.stored().map((e) => e.kind)).toEqual(['passphrase']);
    // The key's passphrase changed: ssh asks again, and it goes too.
    f.ssh.server('key-then-password', { password: SECRET, passphrase: 'new' });
    expect(await f.auto()).toBe(false);
    expect(f.stored()).toEqual([]);
    // One kind is forgotten from the page alone.
    f.ssh.server('key-and-password', { password: SECRET, passphrase: 'pp' });
    await signIn(f, [
      { value: 'pp', remember: true },
      { value: SECRET, remember: true },
    ]);
    expect((await f.call('DELETE', '/api/m/gpu/auth/secret?kind=password')).json).toEqual({ removed: true });
    expect(f.stored().map((e) => e.kind)).toEqual(['passphrase']);
    expect((await f.call('DELETE', '/api/m/gpu/auth/secret?kind=otp')).status).toBe(400);
  });

  test('a key never seen is trusted in the sign-in by an administrator only, by the key asked about', async () => {
    const f = await fixture({ other: 'operate' });
    f.ssh.server('hostkey-new', { password: SECRET });
    // An operator is told the question, with the key, and may not trust it.
    let step = (await f.call('POST', '/api/m/gpu/auth/login', {}, true)).json;
    expect(step.prompt).toEqual({
      kind: 'hostkey',
      text: expect.stringContaining('authenticity'),
      remember: false,
      host: 'gpu (10.0.0.1)',
      fingerprint: HOST_KEY_FINGERPRINT,
    });
    expect(step.may_accept).toBe(false);
    const refused = await f.call('POST', '/api/m/gpu/auth/login', { login: step.login, accept_host_key: HOST_KEY_FINGERPRINT }, true);
    expect([refused.status, refused.json.error]).toEqual([403, 'host_key_forbidden']);
    // An answer declines it: words never reach ssh's question.
    const declined = (await f.call('POST', '/api/m/gpu/auth/login', { login: step.login, value: 'yes' }, true)).json;
    expect([declined.done, declined.ok, declined.code]).toEqual([true, false, 'host_key']);

    // An administrator (a paired device as well as the app's own window)
    // may trust it, by the key asked about only.
    step = (await f.call('POST', '/api/m/gpu/auth/login', {})).json;
    expect(step.may_accept).toBe(true);
    const other = await f.call('POST', '/api/m/gpu/auth/login', { login: step.login, accept_host_key: `SHA256:${'x'.repeat(43)}` });
    expect([other.status, other.json.error]).toEqual([409, 'host_key_mismatch']);
    step = (await f.call('POST', '/api/m/gpu/auth/login', { login: step.login, accept_host_key: HOST_KEY_FINGERPRINT })).json;
    expect(step.prompt.kind).toBe('password');
    const done = (await f.call('POST', '/api/m/gpu/auth/login', { login: step.login, value: SECRET })).json;
    expect([done.done, done.ok]).toEqual([true, true]);
    // Who trusted it, and what, are in the audit log.
    const records = f.hub.audit.records();
    expect(records.find((r) => r.event === 'machine.ssh.hostkey_accepted')).toMatchObject({
      machine: 'gpu',
      host: 'gpu (10.0.0.1)',
      fingerprint: HOST_KEY_FINGERPRINT,
    });
    expect(records.find((r) => r.event === 'machine.ssh.login' && r.step === 'host_key' && r.status === 200)).toMatchObject({
      fingerprint: HOST_KEY_FINGERPRINT,
    });
    // A saved secret's sign-in never trusts a key.
    expect(f.audited().match(/hostkey_accepted/g)).toHaveLength(1);
  });

  test("a question about another host than the target's (a ProxyCommand's own ssh) is never asked", async () => {
    const f = await fixture();
    f.ssh.server('hostkey-other', { password: SECRET });
    const step = (await f.call('POST', '/api/m/gpu/auth/login', {})).json;
    expect([step.done, step.ok, step.code]).toEqual([true, false, 'host_key']);
  });

  test('one-time codes are never kept', async () => {
    const f = await fixture();
    f.ssh.server('password-then-otp', { password: SECRET, otp: '123456' });
    const r = await signIn(f, [
      { value: SECRET, remember: true },
      { value: '123456', remember: true },
    ]);
    expect(r.prompts).toEqual([
      { kind: 'password', text: PASSWORD_PROMPT, remember: true },
      { kind: 'other', text: OTP_PROMPT, remember: false },
    ]);
    expect(r.done).toEqual({ done: true, ok: true, saved: true });
    expect(f.stored().map((e) => e.kind)).toEqual(['password']);
    expect(readFileSync(f.vaultPath, 'utf8')).not.toContain('123456');
    // Alone the password does not sign in there: one attempt, then forgotten.
    const runs = f.ssh.runs();
    expect(await f.auto()).toBe(false);
    expect(await f.auto()).toBe(false);
    expect(f.ssh.runs()).toBe(runs + 1);
    expect(f.stored()).toEqual([]);
  });

  test('a locked vault gives and keeps nothing', async () => {
    const f = await fixture();
    f.ssh.server('password', { password: SECRET });
    expect((await signIn(f, [{ value: SECRET, remember: true }])).done.saved).toBe(true);
    expect((await f.call('POST', '/api/p/vault/lock', {})).status).toBe(200);
    const st = (await f.call('GET', '/api/m/gpu/auth/secret')).json;
    expect([st.saved.kind, st.vault]).toEqual(['password', 'locked']);
    const runs = f.ssh.runs();
    expect(await f.auto()).toBe(false);
    expect(f.ssh.runs()).toBe(runs);
    // The sign-in itself works as without the vault; the answer is not kept.
    const r = await signIn(f, [{ value: SECRET, remember: true }]);
    expect(r.done).toEqual({ done: true, ok: true, save_error: 'vault_locked' });
    // Forgetting needs no key.
    expect((await f.call('DELETE', '/api/m/gpu/auth/secret')).json).toEqual({ removed: true });
    expect((await f.call('DELETE', '/api/m/gpu/auth/secret')).json).toEqual({ removed: false });
    expect(f.stored()).toEqual([]);
  });

  test('a vault without a passphrase or switched off', async () => {
    const f = await fixture({ passphrase: false });
    f.ssh.server('password', { password: SECRET });
    expect((await f.call('GET', '/api/m/gpu/auth/secret')).json).toEqual({ saved: null, secrets: [], vault: 'setup' });
    expect((await signIn(f, [{ value: SECRET, remember: true }])).done).toEqual({ done: true, ok: true, save_error: 'no_passphrase' });
    f.hub.setSetting('plugins.vault.enabled', false);
    expect((await f.call('GET', '/api/m/gpu/auth/secret')).json).toEqual({ saved: null, secrets: [], vault: 'off' });
    expect((await signIn(f, [{ value: SECRET, remember: true }])).done).toEqual({ done: true, ok: true, save_error: 'plugin_disabled' });
    expect(await f.auto()).toBe(false);
  });

  test('a removed machine and a replaced target lose the secret', async () => {
    const f = await fixture();
    f.ssh.server('password', { password: SECRET });
    expect((await signIn(f, [{ value: SECRET, remember: true }])).done.saved).toBe(true);
    const next = (await f.call('PUT', '/api/m/gpu/target', { target: 'u@gpu2' })).json;
    expect(next.id).not.toBe('gpu');
    expect(f.stored()).toEqual([]);

    const g = await fixture();
    g.ssh.server('password', { password: SECRET });
    expect((await signIn(g, [{ value: SECRET, remember: true }])).done.saved).toBe(true);
    expect((await g.call('DELETE', '/api/m/gpu')).status).toBe(200);
    expect(g.stored()).toEqual([]);
  });

  test('who may sign in, ask and forget', async () => {
    const f = await fixture();
    f.ssh.server('password', { password: SECRET });
    expect((await signIn(f, [{ value: SECRET, remember: true }])).done.saved).toBe(true);
    for (const [method, path] of [
      ['GET', '/api/m/gpu/auth/secret'],
      ['DELETE', '/api/m/gpu/auth/secret'],
      ['POST', '/api/m/gpu/auth/login'],
      ['DELETE', '/api/m/gpu/auth/login'],
    ]) {
      const r = await f.call(method, path, method === 'POST' ? {} : undefined, true);
      expect([method, path, r.status, r.json.error]).toEqual([method, path, 403, 'forbidden']);
    }
    // Not the local machine; an answer to no sign-in; an oversized answer.
    expect((await f.call('POST', `/api/m/${LOCAL_ID}/auth/login`, {})).json.error).toBe('not_ssh');
    const gone = await f.call('POST', '/api/m/gpu/auth/login', { login: 'nope', value: 'x' });
    expect([gone.status, gone.json.error]).toEqual([409, 'login_gone']);
    expect((await f.call('POST', '/api/m/gpu/auth/login', { login: 'x', value: 'x'.repeat(5000) })).json.error).toBe('invalid');
    // A sign-in under way is ended by its page.
    f.ssh.server('hang');
    const started = f.call('POST', '/api/m/gpu/auth/login', {});
    await f.ssh.waitStarted();
    expect((await f.call('DELETE', '/api/m/gpu/auth/login')).json).toEqual({ cancelled: true });
    expect((await started).json).toEqual({ done: true, ok: false, code: 'cancelled' });
  });

  test('a hub whose ssh shares no connections offers none', async () => {
    const f = await fixture({ controlDir: '' });
    const r = await f.call('POST', '/api/m/gpu/auth/login', {});
    expect([r.status, r.json.error]).toEqual([501, 'ssh_login_unsupported']);
    expect(await f.auto()).toBe(false);
  });

  test('unlocking the vault wakes auth_required machines that have a saved SSH secret', async () => {
    const f = await fixture();
    f.ssh.server('password', { password: SECRET });
    expect((await signIn(f, [{ value: SECRET, remember: true }])).done.saved).toBe(true);
    // Lock the vault, place the machine in auth_required, and spy on wake().
    expect((await f.call('POST', '/api/p/vault/lock')).status).toBe(200);
    const m = f.machines.get('gpu')!;
    let woken = 0;
    const origState = m.state.bind(m);
    const origWake = m.wake.bind(m);
    m.state = () => ({ ...origState(), status: 'auth_required' });
    m.wake = () => {
      woken++;
      origWake();
    };
    const res = await f.call('POST', '/api/p/vault/session', { passphrase: PASS });
    expect(res.status).toBe(200);
    await new Promise<void>((r) => queueMicrotask(r));
    expect(woken).toBe(1);
  });

  extended('end-to-end with real Askpass subprocess and fakeSSH', async () => {
    const f = await fixture({ real: true });
    f.ssh.server('password', { password: SECRET });
    const r = await signIn(f, [{ value: SECRET, remember: true }]);
    expect(r.done).toEqual({ done: true, ok: true, saved: true });
    expect(await f.auto()).toBe(true);
    const args = f.realSSH!.args().join(' ');
    expect(args).toContain('NumberOfPasswordPrompts=1');
    expect(args).not.toContain(SECRET);
    // Real Askpass ownHost filtering refuses a host key question for another host.
    f.ssh.server('hostkey-other', { password: SECRET });
    const step = (await f.call('POST', '/api/m/gpu/auth/login', {})).json;
    expect([step.done, step.ok, step.code]).toEqual([true, false, 'host_key']);
  });
});

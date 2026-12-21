// The feature's routes and the machines' requests: the lock gate (passphrase
// unlock, brute-force backoff), MCP reads, the durable access log, biometric
// unlock entries (WebAuthn PRF and desktop Secure Enclave), the automatic lock,
// export and import, groups/presets/workspaceEnv, and remote hublink §6.8.
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { createECDH, createHash, createHmac, createCipheriv, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isoCBOR } from '../../../../backend/shared/vendor/webauthnHelpers.ts';
import { agentDialer, checkGuarded, running, sshSpec, testHub, testMachines, waitFor } from '../../../../backend/kernel/testing.ts';
import type { Spec } from '../../../../backend/kernel/machines/spec.ts';
import { openShared } from '../../../../backend/shared/store/index.ts';
import { readLine, type VaultResponse } from '../../../../backend/shared/proto/agentproto/index.ts';
import { REPO_ROOT } from '../../../../backend/shared/lib/repo.ts';
import { deriveSessionVerifyKey } from '../../../../backend/shared/proto/hublink/verify.ts';
import { hubDBBeside, Result } from '../accesslog.ts';
import { relayKey } from '../desktop.ts';
import { AgentSim, TestClient } from '../../../terminals/tests/fixtures/testing.ts';
import { FakeChatHost } from '../../../chat/tests/fixtures/testing.ts';
import { vaultPlugin, type VaultPlugin } from '../index.ts';
import type { VaultOptions } from '../vault.ts';

const PASS = 'correct horse';
const FAST = { time: 1, memory: 8 << 10, threads: 1 };
const ORIGIN = 'https://vault.example';
const HOST = 'vault.example';
const VERIFY_KEY = 'verify-key-of-this-launch-0123456789abcdef';
const MIN = 60_000;

/** The desktop shell's MAC of a nonce and its purpose. */
const mac = (nonce: string, p: string) => createHmac('sha256', VERIFY_KEY).update(`vault-proof\n${nonce}\n${p}\n\n`).digest('hex');
/** The desktop shell's relay of plain for additional data ad. */
const relay = (ad: string, plain: object) => {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', relayKey(VERIFY_KEY), iv).setAAD(Buffer.from(ad));
  const ct = Buffer.concat([c.update(JSON.stringify(plain)), c.final()]);
  return Buffer.concat([iv, ct, c.getAuthTag()]).toString('base64url');
};
/** The Secure Enclave key of the vectors, which the tests play. */
const enclaveVector = () => JSON.parse(readFileSync(join(REPO_ROOT, 'spec/vectors/vault-unlock/kek.json'), 'utf8')).enclave;

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
});

interface V {
  t: ReturnType<typeof testHub>;
  feat: VaultPlugin;
  dir: string;
  /** A request as the page on ORIGIN sends it. */
  call(method: string, path: string, body?: unknown, o?: { desktop?: boolean; origin?: string }): Promise<{ status: number; json: any }>;
  /** A request of machine m1's MCP server, from the process chain. */
  ask(req: object, process?: Array<{ pid: number; name?: string }>): Promise<VaultResponse>;
  log(): Promise<Array<Record<string, any>>>;
}

/** A vault feature in a hub of machines (m1 by default, whose agent asks
 * as ask does), with a passphrase set unless !setup. */
async function vault(o: VaultOptions = {}, setup = true, specs: Spec[] = [sshSpec('m1', 'u@box', 'box')]): Promise<V> {
  const dir = mkdtempSync(join(tmpdir(), 'tw-vault-'));
  dirs.push(dir);
  const dial = agentDialer();
  const machines = testMachines(specs, { dial });
  const opts: VaultOptions = {
    path: join(dir, 'vault.json'),
    ...o,
    store: { kdf: FAST, ...o.store },
  };
  const feat = vaultPlugin(opts);
  const t = testHub({
    catalog: [feat],
    machines,
    settings: { 'plugins.vault.enabled': true },
    guard: { allowedOrigins: [ORIGIN] },
  });
  stops.push(running(t.hub));
  await waitFor(specs[0].id, () => machines.get(specs[0].id)!.ready);
  const v: V = {
    t,
    feat,
    dir,
    async call(method, path, body, r = {}) {
      const res = await t.request(method, `/api/p/vault${path}`, {
        host: HOST,
        origin: r.origin ?? ORIGIN,
        desktop: r.desktop,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let json: unknown = text;
      try {
        json = JSON.parse(text);
      } catch {
        // the export's file is JSON too
      }
      return { status: res.status, json };
    },
    async ask(
      req,
      process = [
        { pid: 10, name: 'vault-mcp' },
        { pid: 9, name: 'claude' },
      ],
    ) {
      const conn = await dial.agents[0].open({ op: 'vault', process } as never);
      expect(await readLine(conn.reader)).toEqual({ ok: true });
      conn.stream.write(JSON.stringify(req) + '\n');
      return readLine<VaultResponse>(conn.reader);
    },
    async log() {
      return (await v.call('GET', '/log')).json.log;
    },
  };
  if (setup) {
    const r = await v.call('POST', '/passphrase', { passphrase: PASS });
    expect(r.status).toBe(200);
  }
  return v;
}

/** A WebAuthn credential (ES256) that makes the browser's answers. */
function credential(rpId = HOST, origin = ORIGIN) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const id = randomBytes(16);
  let count = 0;
  const sha = (b: Buffer | string) => createHash('sha256').update(b).digest();
  const authData = (attested: boolean) => {
    const c = Buffer.alloc(4);
    c.writeUInt32BE(++count);
    const parts = [sha(rpId), Buffer.from([0x05 | (attested ? 0x40 : 0)]), c];
    if (attested) {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(id.length);
      const cose = isoCBOR.encode(
        new Map<number, number | Uint8Array>([
          [1, 2],
          [3, -7],
          [-1, 1],
          [-2, Buffer.from(jwk.x!, 'base64url')],
          [-3, Buffer.from(jwk.y!, 'base64url')],
        ]),
      );
      parts.push(Buffer.alloc(16), len, id, Buffer.from(cose));
    }
    return Buffer.concat(parts);
  };
  const client = (type: string, challenge: string) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  const u = (b: Buffer) => b.toString('base64url');
  return {
    id: u(id),
    create(challenge: string) {
      return {
        clientDataJSON: u(client('webauthn.create', challenge)),
        authenticatorData: u(authData(true)),
        publicKey: u(publicKey.export({ format: 'der', type: 'spki' })),
        alg: -7,
      };
    },
    get(challenge: string, o: { type?: string } = {}) {
      const cd = client(o.type ?? 'webauthn.get', challenge);
      const ad = authData(false);
      return {
        credential: u(id),
        clientDataJSON: u(cd),
        authenticatorData: u(ad),
        signature: u(sign('sha256', Buffer.concat([ad, sha(cd)]), privateKey)),
      };
    },
    /** Its authenticator's counter set back (a copy of it). */
    rewind: () => void (count = 0),
  };
}

type Credential = { cred: ReturnType<typeof credential>; prf: string };

/** Adds a WebAuthn credential with PRF to the unlocked vault. */
async function addCredential(v: V): Promise<Credential> {
  const cred = credential();
  const prf = randomBytes(32).toString('base64url');
  const reg = await v.call('POST', '/proof', { for: 'register' });
  const r = await v.call('POST', '/authenticators', {
    kind: 'webauthn',
    label: 'Key',
    nonce: reg.json.nonce,
    ...cred.create(reg.json.nonce),
    assertion: cred.get(reg.json.nonce),
    prf,
    passphrase: PASS,
  });
  expect(r.status).toBe(200);
  return { cred, prf };
}

/** Unlocks the locked v with c's PRF output and an assertion of a
 * session's nonce. */
async function unlockByPRF(v: V, c: Credential) {
  const u = await v.call('POST', '/proof', { for: 'session' });
  return v.call('POST', '/unlock', {
    unlock: { nonce: u.json.nonce, prf: { credential: c.cred.id, output: c.prf }, assertion: c.cred.get(u.json.nonce) },
  });
}

/** Adds the desktop app's authenticator with an enclave entry, as its shell does. */
async function enrollDesktop(v: V): Promise<void> {
  const kv = enclaveVector();
  const desk = { desktop: true };
  const reg = await v.call('POST', '/proof', { for: 'register' }, desk);
  const r = await v.call(
    'POST',
    '/authenticators',
    {
      kind: 'desktop',
      label: 'Touch ID',
      passphrase: PASS,
      nonce: reg.json.nonce,
      mac: mac(reg.json.nonce, 'register'),
      relay: relay(`vault-relay\nregister\n${reg.json.nonce}\n`, {
        kind: 'enclave',
        install: 'install-0123456789ab',
        sePub: kv.sePub,
        blob: 'YmxvYg',
        shellSecret: kv.shellSecret,
      }),
    },
    desk,
  );
  expect(r.status).toBe(200);
}

describe('the lock gate', () => {
  test('once unlocked the vault is directly usable; locking refuses changes, reveals and the log with 409 vault_locked', async () => {
    const v = await vault({}, false);
    expect((await v.call('GET', '')).json.status).toEqual({ mode: '', locked: false, setup: true });
    expect((await v.call('POST', '/passphrase', { passphrase: 'short' })).json.error).toBe('weak_passphrase');
    const first = await v.call('POST', '/passphrase', { passphrase: PASS });
    expect(first.json.status).toMatchObject({ mode: 'passphrase', locked: false });
    expect(first.json.session).toBeUndefined();
    // A second "first" passphrase is refused: a change needs the old one.
    expect((await v.call('POST', '/passphrase', { passphrase: 'another one' })).json.error).toBe('has_passphrase');

    expect((await v.call('PUT', '/vars/TOKEN', { value: 's3cret', description: 'tok' })).json).toMatchObject({
      name: 'TOKEN',
      description: 'tok',
    });
    const list = await v.call('GET', '');
    expect(list.json).toMatchObject({
      status: { mode: 'passphrase', locked: false },
      variables: [{ name: 'TOKEN', description: 'tok' }],
      guard: { authenticators: [], desktop: false, webauthn: true },
    });
    expect(JSON.stringify(list.json)).not.toContain('s3cret');
    expect((await v.call('POST', '/vars/TOKEN/reveal')).json).toEqual({ value: 's3cret' });
    expect((await v.log())[0]).toMatchObject({ m: '', tool: 'reveal', names: ['TOKEN'], result: 'revealed' });

    // Locked: operations requiring the key return 409 vault_locked.
    expect((await v.call('POST', '/lock')).json).toMatchObject({ locked: true });
    expect((await v.call('GET', '')).json.guard).toBeNull();
    for (const [method, path, body] of [
      ['PUT', '/vars/TOKEN', { value: 'x' }],
      ['DELETE', '/vars/TOKEN', undefined],
      ['POST', '/vars/delete', { names: ['TOKEN'] }],
      ['POST', '/vars/TOKEN/reveal', undefined],
      ['GET', '/log', undefined],
      ['POST', '/export', { all: true, filePassphrase: 'export passphrase 12' }],
      ['POST', '/import/preview', { file: '{}', passphrase: 'x' }],
      ['POST', '/import', { file: '{}', passphrase: 'x', choices: [] }],
      ['POST', '/groups', { name: 'G' }],
      ['POST', '/presets', { name: 'P' }],
      ['PUT', '/workspaces/m1/ws-1', { presets: [] }],
      ['POST', '/proof', { for: 'register' }],
      ['POST', '/authenticators', { kind: 'desktop' }],
      ['DELETE', '/authenticators/abc', undefined],
    ] as const) {
      expect([method, path, await v.call(method, path, body)]).toMatchObject([
        method,
        path,
        { status: 409, json: { error: 'vault_locked' } },
      ]);
    }

    // Unlocking makes it directly usable again.
    const u = await v.call('POST', '/unlock', { passphrase: PASS });
    expect(u).toMatchObject({ status: 200, json: { status: { mode: 'passphrase', locked: false } } });
    expect((await v.call('POST', '/vars/TOKEN/reveal')).json).toEqual({ value: 's3cret' });
    expect((await v.call('DELETE', '/vars/TOKEN')).json).toEqual({ ok: true });

    // The audit names what changed, never a value or a passphrase.
    const audit = v.t.audit.text();
    expect(audit).toContain('"event":"vault.saved"');
    expect(audit).toContain('"event":"vault.unlocked"');
    expect(audit).not.toContain('s3cret');
    expect(audit).not.toContain(PASS);
  });

  test('wrong passphrases are slowed down', async () => {
    const v = await vault();
    await v.call('POST', '/lock');
    for (let i = 0; i < 4; i++)
      expect((await v.call('POST', '/unlock', { passphrase: 'wrong passphrase' })).json.error).toBe('wrong_passphrase');
    const r = await v.t.request('POST', '/api/p/vault/unlock', { host: HOST, origin: ORIGIN, body: JSON.stringify({ passphrase: PASS }) });
    expect([r.status, ((await r.json()) as { error: string }).error]).toEqual([429, 'wait']);
    expect(['1', '2']).toContain(r.headers.get('Retry-After')!);
  });

  test('a lock asked for during a passphrase unlock comes after it and locks the vault', async () => {
    let armed = false;
    let lock: Promise<unknown> | undefined;
    let v!: V;
    v = await vault({
      keyStep: () => {
        if (armed) lock ??= v.call('POST', '/lock');
      },
    });
    await v.call('POST', '/lock');
    armed = true;
    const u = await v.call('POST', '/unlock', { passphrase: PASS });
    armed = false;
    expect(u.status).toBe(200);
    await lock;
    expect((await v.call('GET', '')).json.status.locked).toBe(true);
  });

  test('several variables are deleted in one request, behind the lock gate', async () => {
    const v = await vault();
    for (const name of ['A', 'B', 'C']) await v.call('PUT', `/vars/${name}`, { value: `v-${name}` });
    await v.call('POST', '/lock');
    expect(await v.call('POST', '/vars/delete', { names: ['A', 'B'] })).toMatchObject({
      status: 409,
      json: { error: 'vault_locked' },
    });
    await v.call('POST', '/unlock', { passphrase: PASS });
    expect((await v.call('GET', '')).json.variables.map((x: { name: string }) => x.name)).toEqual(['A', 'B', 'C']);
    // A name that is not there (or named twice) is said, and the others go.
    const r = await v.call('POST', '/vars/delete', { names: ['A', 'NOPE', 'C', 'A'] });
    expect(r).toMatchObject({ status: 200, json: { deleted: ['A', 'C'], missing: ['NOPE'] } });
    expect((await v.call('GET', '')).json.variables.map((x: { name: string }) => x.name)).toEqual(['B']);
    // Each deletion is audited by name.
    const audit = v.t.audit.text();
    expect(audit.match(/"event":"vault\.deleted"/g)).toHaveLength(2);
    // Too many names, or none that parse, are refused whole.
    expect((await v.call('POST', '/vars/delete', { names: 'B' })).status).toBe(400);
    expect((await v.call('POST', '/vars/delete', { names: [] })).json).toEqual({ deleted: [], missing: [] });
    expect((await v.call('GET', '')).json.variables).toHaveLength(1);
  });

  test('routes that change state are guarded', async () => {
    const rw = await vault();
    const { problems, checked } = await checkGuarded(rw.t, { machine: 'm1' });
    expect(problems).toEqual([]);
    expect(checked.length).toBe(21);
  });
});

describe("machines' requests", () => {
  test('unlocked vault serves list, get and env directly and records the process chain; locked refuses reads', async () => {
    const v = await vault({ changedEveryMs: 1 });
    await v.call('PUT', '/vars/GH', { value: 'ghp_x', description: 'GitHub' });
    await v.call('PUT', '/vars/DB', { value: 'pw' });
    expect(await v.ask({ tool: 'list' })).toEqual({
      ok: true,
      variables: [{ name: 'DB' }, { name: 'GH', description: 'GitHub' }],
    });
    expect(await v.ask({ tool: 'get', names: ['GH'], client: 'claude' })).toEqual({ ok: true, values: { GH: 'ghp_x' } });
    const env = await v.ask({ tool: 'env', names: ['DB', 'GH', 'GH'] });
    expect(env).toEqual({ ok: true, values: { DB: 'pw', GH: 'ghp_x' }, run: { timeout: 120, max_timeout: 600, max_output: 64 << 10 } });
    expect((await v.ask({ tool: 'get', names: ['NOPE'] })).code).toBe('not_found');

    const results = (await v.log()).map((a) => a.result);
    expect(results).toEqual(['not_found', 'allowed', 'allowed', 'listed']);
    // Who asked comes from the agent's header, never from the request.
    expect((await v.log())[0].process).toEqual([
      { pid: 10, name: 'vault-mcp' },
      { pid: 9, name: 'claude' },
    ]);

    // Locked: list still works; get and env refuse with vault_locked.
    await v.call('POST', '/lock');
    expect((await v.ask({ tool: 'list' })).ok).toBe(true);
    expect((await v.ask({ tool: 'get', names: ['GH'] })).code).toBe('vault_locked');
    expect((await v.ask({ tool: 'env', names: ['DB'] })).code).toBe('vault_locked');
  });

  test('a release whose record cannot be written does not happen', async () => {
    const v = await vault();
    await v.call('PUT', '/vars/GH', { value: 'ghp_x' });
    expect((await v.ask({ tool: 'get', names: ['GH'] })).ok).toBe(true);
    // A newer hub migrated the log's tables: this one reads them and does
    // not write.
    const db = openShared(hubDBBeside(join(v.dir, 'vault.json')));
    db.run('UPDATE store_features SET version = 9 WHERE feature = ?', 'vault');
    db.close();
    const t = await vault({ path: join(v.dir, 'vault.json') }, false);
    await t.call('POST', '/unlock', { passphrase: PASS });
    expect(await t.ask({ tool: 'get', names: ['GH'] })).toMatchObject({ ok: false, code: 'log_failed' });
    expect((await t.call('POST', '/vars/GH/reveal')).json.error).toBe('log_failed');
    expect((await t.call('POST', '/export', { all: true, filePassphrase: 'export passphrase 12' })).json.error).toBe('log_failed');
    expect((await t.log()).map((a) => a.result).slice(0, 4)).toEqual(['log_failed', 'log_failed', 'log_failed', 'allowed']);
  });

  // The disk fails while a release's record is written: the MCP server
  // gets log_failed without values, a reveal answers 500 without the
  // value, the log and the audit record the failure and never the value;
  // refusals are still answered.
  test('a release whose record fails to be written: log_failed, and the value leaves in no answer, record or audit', async () => {
    const v = await vault();
    await v.call('PUT', '/vars/GH', { value: 's3cret' });
    expect((await v.ask({ tool: 'get', names: ['GH'] })).ok).toBe(true);
    const db = openShared(hubDBBeside(join(v.dir, 'vault.json')));
    db.run(`CREATE TRIGGER disk_fails AFTER INSERT ON vault_access BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
    db.close();
    const got = await v.ask({ tool: 'get', names: ['GH'] });
    expect(got).toEqual({ ok: false, code: 'log_failed', error: expect.any(String) });
    const rev = await v.call('POST', '/vars/GH/reveal');
    expect([rev.status, rev.json.error, rev.json.value]).toEqual([500, 'log_failed', undefined]);
    expect((await v.ask({ tool: 'get', names: ['NOPE'] })).code).toBe('not_found');
    expect((await v.log()).map((a) => a.result)).toEqual(['not_found', 'log_failed', 'log_failed', 'allowed']);
    const audit = v.t.audit.text();
    expect(audit).toContain('"result":"log_failed"');
    expect(audit).not.toContain('s3cret');
    expect(JSON.stringify(await v.log())).not.toContain('s3cret');
  });
});

describe('authenticators (unlock-only)', () => {
  test('a WebAuthn credential with PRF is added and unlocks the locked vault', async () => {
    const v = await vault();
    await v.call('PUT', '/vars/A', { value: 'a' });
    const cred = credential();
    const reg = await v.call('POST', '/proof', { for: 'register' });
    expect(reg.json).toMatchObject({ rpId: HOST, credentials: [], desktop: false, ttl: 120 });
    const prf = randomBytes(32).toString('base64url');
    const add = {
      kind: 'webauthn',
      label: 'Key',
      nonce: reg.json.nonce,
      ...cred.create(reg.json.nonce),
      assertion: cred.get(reg.json.nonce),
      prf,
    };
    expect((await v.call('POST', '/authenticators', { ...add, prf: '' })).json.error).toBe('prf_required');
    // Adding an authenticator requires the passphrase to derive the extractable key to wrap.
    expect((await v.call('POST', '/authenticators', add)).json.error).toBe('wrong_passphrase');
    const added = await v.call('POST', '/authenticators', { ...add, passphrase: PASS });
    expect(added.json.guard.authenticators).toMatchObject([{ kind: 'webauthn', label: 'Key', origin: ORIGIN, rpId: HOST }]);
    const prfSalt = reg.json.prfSalt;

    // Unlock proofs are only issued while locked.
    expect((await v.call('POST', '/proof', { for: 'session' })).status).toBe(400);

    // Locked: the PRF output for its salt, with the credential's assertion.
    await v.call('POST', '/lock');
    const u = await v.call('POST', '/proof', { for: 'session' });
    expect(u.json.prf).toEqual({ [cred.id]: prfSalt });
    expect((await v.call('GET', '')).json.unlock.ways).toEqual(['prf']);
    // An output that opens the wrap with an assertion that does not hold:
    // the output left the authenticator.
    const bad = await v.call('POST', '/unlock', {
      unlock: {
        nonce: u.json.nonce,
        prf: { credential: cred.id, output: prf },
        assertion: cred.get(u.json.nonce, { type: 'webauthn.create' }),
      },
    });
    expect(bad.json.error).toBe('vault_proof');
    expect(v.t.audit.text()).toContain('"reason":"prf_signature"');
    // A page of an origin the hub does not vouch for cannot unlock with WebAuthn.
    const uOrigin = await v.call('POST', '/proof', { for: 'session' });
    expect(
      (
        await v.call(
          'POST',
          '/unlock',
          { unlock: { nonce: uOrigin.json.nonce, prf: { credential: cred.id, output: prf }, assertion: cred.get(uOrigin.json.nonce) } },
          { origin: '' },
        )
      ).json.error,
    ).toBe('vault_proof');

    const u2 = await v.call('POST', '/proof', { for: 'session' });
    const unlocked = await v.call('POST', '/unlock', {
      unlock: { nonce: u2.json.nonce, prf: { credential: cred.id, output: prf }, assertion: cred.get(u2.json.nonce) },
    });
    expect(unlocked.json).toMatchObject({ status: { locked: false } });
    // Once unlocked by biometrics, the vault is directly usable (no session tiering).
    expect((await v.call('POST', '/vars/A/reveal')).json).toEqual({ value: 'a' });

    // A counter that does not grow is a copy of the authenticator.
    await v.call('POST', '/lock');
    cred.rewind();
    const u3 = await v.call('POST', '/proof', { for: 'session' });
    expect(
      (
        await v.call('POST', '/unlock', {
          unlock: { nonce: u3.json.nonce, prf: { credential: cred.id, output: prf }, assertion: cred.get(u3.json.nonce) },
        })
      ).json.error,
    ).toBe('vault_proof');

    // Unlock and remove the authenticator (removes its unlock entry too).
    await v.call('POST', '/unlock', { passphrase: PASS });
    const id = added.json.guard.authenticators[0].id;
    expect((await v.call('DELETE', `/authenticators/${id}`)).json.guard.authenticators).toEqual([]);
    expect(v.t.audit.text()).toContain('"event":"vault.unlock_removed"');
  });

  test("the desktop app's relay enrolls and unlocks the locked vault", async () => {
    const v = await vault({ verifyKey: VERIFY_KEY });
    await v.call('PUT', '/vars/A', { value: 'a' });
    const kv = enclaveVector();
    const desk = { desktop: true };
    const reg = await v.call('POST', '/proof', { for: 'register' }, desk);
    // What a nonce is for is the desktop shell's to read only.
    expect((await v.call('GET', `/proof/${reg.json.nonce}`)).status).toBe(404);
    const regPeek = await v.call('GET', `/proof/${reg.json.nonce}`, undefined, desk);
    expect(regPeek.json).toEqual({
      for: 'register',
      register: { challenge: expect.any(String) },
    });
    expect(Object.hasOwn(regPeek.json, 'answer')).toBe(false);
    const enroll = relay(`vault-relay\nregister\n${reg.json.nonce}\n`, {
      kind: 'enclave',
      install: 'install-0123456789ab',
      sePub: kv.sePub,
      blob: 'YmxvYg',
      shellSecret: kv.shellSecret,
    });
    // A browser cannot bring the shell's word.
    const asBrowser = await v.call('POST', '/authenticators', {
      kind: 'desktop',
      label: 'Touch ID',
      passphrase: PASS,
      nonce: reg.json.nonce,
      mac: mac(reg.json.nonce, 'register'),
      relay: enroll,
    });
    expect(asBrowser.json.error).toBe('vault_proof');
    const reg2 = await v.call('POST', '/proof', { for: 'register' }, desk);
    const added = await v.call(
      'POST',
      '/authenticators',
      {
        kind: 'desktop',
        label: 'Touch ID',
        passphrase: PASS,
        nonce: reg2.json.nonce,
        mac: mac(reg2.json.nonce, 'register'),
        relay: relay(`vault-relay\nregister\n${reg2.json.nonce}\n`, {
          kind: 'enclave',
          install: 'install-0123456789ab',
          sePub: kv.sePub,
          blob: 'YmxvYg',
          shellSecret: kv.shellSecret,
        }),
      },
      desk,
    );
    expect(added.json.guard.authenticators).toMatchObject([{ kind: 'desktop', label: 'Touch ID' }]);
    expect(added.json.unlock.ways).toContain('enclave');

    // Locked: the shell reads its entry and relays the ECDH secret.
    await v.call('POST', '/lock', undefined, desk);
    const u = await v.call('POST', '/proof', { for: 'session' }, desk);
    const [entry] = (await v.call('GET', `/proof/${u.json.nonce}`, undefined, desk)).json.unlock;
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(Buffer.from(kv.sePriv, 'base64url'));
    const z = ecdh.computeSecret(Buffer.from(entry.enclave.ephPub, 'base64url')).toString('base64url');
    const body = {
      unlock: {
        nonce: u.json.nonce,
        id: entry.id,
        relay: relay(`vault-relay\nsession\n${u.json.nonce}\n${entry.id}`, { z, shellSecret: kv.shellSecret }),
      },
    };
    expect((await v.call('POST', '/unlock', body)).json.error).toBe('vault_proof'); // not from the desktop client
    const u2 = await v.call('POST', '/proof', { for: 'session' }, desk);
    const body2 = {
      unlock: {
        nonce: u2.json.nonce,
        id: entry.id,
        relay: relay(`vault-relay\nsession\n${u2.json.nonce}\n${entry.id}`, { z, shellSecret: kv.shellSecret }),
      },
    };
    const ok = await v.call('POST', '/unlock', body2, desk);
    expect(ok.json).toMatchObject({ status: { locked: false } });
    expect((await v.call('POST', '/vars/A/reveal', undefined, desk)).json).toEqual({ value: 'a' });

    // The shell's word that its key is gone removes the entry.
    await v.call('POST', '/lock', undefined, desk);
    const u3 = await v.call('POST', '/proof', { for: 'session' }, desk);
    const gone = await v.call(
      'POST',
      '/unlock',
      {
        unlock: {
          nonce: u3.json.nonce,
          id: entry.id,
          relay: relay(`vault-relay\nsession\n${u3.json.nonce}\n${entry.id}`, { invalidated: true }),
        },
      },
      desk,
    );
    expect(gone.json.error).toBe('unlock_stale');
    expect(v.t.audit.text()).toContain('"reason":"invalidated"');
  });

  test('a lock asked for during an unlock by an authenticator comes after it and locks the vault', async () => {
    let armed = false;
    let lock: Promise<unknown> | undefined;
    let v!: V;
    v = await vault({
      keyStep: () => {
        if (armed) lock ??= v.call('POST', '/lock');
      },
    });
    const c = await addCredential(v);
    await v.call('POST', '/lock');
    armed = true;
    const u = await unlockByPRF(v, c);
    armed = false;
    expect(u.status).toBe(200);
    expect(lock).toBeDefined();
    await lock;
    expect((await v.call('GET', '')).json.status.locked).toBe(true);
  });

  // An authenticator and its unlock entry are one step for a lock: a lock
  // asked for between the guard's write and the entry's comes after both,
  // so an authenticator is never left without its entry.
  test('a lock asked for during an add comes after the authenticator and its unlock entry', async () => {
    for (const kind of ['webauthn', 'desktop']) {
      let lock: Promise<unknown> | undefined;
      let v!: V;
      v = await vault({ verifyKey: VERIFY_KEY, addStep: () => void (lock ??= v.call('POST', '/lock')) });
      await (kind === 'webauthn' ? addCredential(v) : enrollDesktop(v));
      expect([kind, lock === undefined]).toEqual([kind, false]);
      await lock;
      const lockedState = (await v.call('GET', '', undefined, { desktop: kind === 'desktop' })).json;
      expect([kind, lockedState.status.locked]).toEqual([kind, true]);
      expect(lockedState.unlock.ways).toEqual([kind === 'webauthn' ? 'prf' : 'enclave']);
      await v.call('POST', '/unlock', { passphrase: PASS });
      expect((await v.call('GET', '')).json.guard.authenticators).toMatchObject([{ kind }]);
    }
  });
});

describe('time', () => {
  test('an unused vault locks itself', async () => {
    const v = await vault({ autoLockMs: 25, lockCheckMs: 5 });
    await v.call('PUT', '/vars/A', { value: 'a' });
    expect((await v.call('GET', '')).json.autoLock).toMatchObject({ after: 0.025, lockAt: expect.any(String) });
    await waitFor('locked', () => v.t.audit.text().includes('"reason":"idle"'), 2000);
    expect((await v.call('GET', '')).json.status.locked).toBe(true);
    expect((await v.call('POST', '/vars/A/reveal')).json.error).toBe('vault_locked');
  });

  // The automatic lock counts by both clocks, whichever says longer: values
  // a machine reads are uses and lists are not; asleep past its time (the
  // monotonic clock stopped, the wall clock went on) the timer's next look
  // locks; a wall clock set back lengthens nothing.
  test('the automatic lock counts sleep (the wall clock) and never a clock set back (the monotonic one)', async () => {
    let wall = Date.parse('2026-11-20T10:00:00Z');
    let mono = 0;
    let monoReads = 0;
    const awake = (ms: number) => {
      wall += ms;
      mono += ms;
    };
    const v = await vault({
      store: { kdf: FAST, now: () => new Date(wall) },
      mono: () => {
        monoReads++;
        return mono;
      },
      autoLockMs: 10 * MIN,
      lockCheckMs: 5,
    });
    await v.call('PUT', '/vars/A', { value: 'a' });
    const locked = async () => (await v.call('GET', '')).json.status.locked as boolean;
    const idleLocks = () => v.t.audit.records().filter((r) => r.event === 'vault.locked' && r.reason === 'idle').length;
    const lockedSoon = async (prev: number) => {
      await waitFor('idle auto-lock', () => idleLocks() > prev, 2000);
      return locked();
    };
    const waitChecks = async (n = 2) => {
      const start = monoReads;
      await waitFor('auto-lock timer checked', () => monoReads >= start + n, 2000);
    };
    for (let i = 0; i < 3; i++) {
      awake(5 * MIN);
      expect((await v.ask({ tool: 'get', names: ['A'] })).ok).toBe(true);
    }
    awake(10 * MIN - 1000);
    expect((await v.ask({ tool: 'list' })).ok).toBe(true);
    await waitChecks();
    expect(await locked()).toBe(false);
    let prev = idleLocks();
    awake(1000);
    expect(await lockedSoon(prev)).toBe(true);
    expect(v.t.audit.text()).toContain('"reason":"idle"');

    // Asleep past it: the monotonic clock says 1 minute, the wall clock 11.
    await v.call('POST', '/unlock', { passphrase: PASS });
    prev = idleLocks();
    awake(MIN);
    wall += 10 * MIN;
    expect(await lockedSoon(prev)).toBe(true);

    // The wall clock set back two days, the monotonic one on by its time.
    await v.call('POST', '/unlock', { passphrase: PASS });
    wall -= 48 * 3600_000;
    await waitChecks();
    expect(await locked()).toBe(false);
    prev = idleLocks();
    awake(10 * MIN);
    expect(await lockedSoon(prev)).toBe(true);
  });

  // The time is a setting: a change shortens the time of an unlocked vault
  // but never lengthens it, and a longer one counts from the next unlock with
  // the passphrase. An unlock by an authenticator gets at most the time sealed
  // with the passphrase's window, whatever the setting says then or after.
  test("the automatic lock follows the setting: a change shortens an unlock, never lengthens it; an authenticator's unlock is capped by the time sealed with the window", async () => {
    const v = await vault();
    const setLockTime = (ms: number) => v.t.settings.set('vault.autoLock', '', ms / MIN);
    setLockTime(30 * MIN);
    const after = async () => (await v.call('GET', '')).json.autoLock.after * 1000;
    const withPassphrase = async () => {
      await v.call('POST', '/lock');
      await v.call('POST', '/unlock', { passphrase: PASS });
    };
    expect((await v.call('POST', '/autolock', { minutes: 0, passphrase: PASS })).status).toBe(404);

    await withPassphrase();
    expect(await after()).toBe(30 * MIN);
    for (const [set, want] of [
      [0, 30 * MIN], // never, set while unlocked
      [600 * MIN, 30 * MIN],
      [5 * MIN, 5 * MIN],
    ]) {
      setLockTime(set);
      expect([set, await after()]).toEqual([set, want]);
    }
    setLockTime(0);
    await withPassphrase();
    expect(await after()).toBe(0);

    // The window seals 30 minutes, at the unlock and again with the
    // passphrase that adds the credential.
    setLockTime(30 * MIN);
    await withPassphrase();
    const c = await addCredential(v);
    const byPRF = async () => {
      await v.call('POST', '/lock');
      const u = await unlockByPRF(v, c);
      expect(u.json).toMatchObject({ status: { locked: false } });
    };
    setLockTime(0);
    await byPRF();
    expect(await after()).toBe(30 * MIN); // never, set before the unlock
    setLockTime(600 * MIN);
    expect(await after()).toBe(30 * MIN);
    setLockTime(10 * MIN);
    expect(await after()).toBe(10 * MIN);
    await byPRF();
    expect(await after()).toBe(10 * MIN); // shorter at the unlock
    // Sealed never: the setting's time.
    setLockTime(0);
    await withPassphrase();
    setLockTime(15 * MIN);
    await byPRF();
    expect(await after()).toBe(15 * MIN);
  });
});

describe('export and import', () => {
  test('a file the hub seals carries values to another vault without re-entering the vault passphrase', async () => {
    const v = await vault();
    await v.call('PUT', '/vars/A', { value: 'a', description: 'desc A' });
    await v.call('PUT', '/vars/B', { value: 'b' });
    expect((await v.call('POST', '/export', { all: true, filePassphrase: 'short' })).json.error).toBe('weak_export_passphrase');
    const ex = await v.call('POST', '/export', { all: true, filePassphrase: 'file passphrase' });
    expect(ex.status).toBe(200);
    const file = JSON.stringify(ex.json);
    expect(file).not.toContain('"a"');
    expect((await v.log())[0]).toMatchObject({ tool: 'export', names: ['A', 'B'], result: 'exported' });

    const w = await vault();
    await w.call('PUT', '/vars/A', { value: 'old' });
    expect((await w.call('POST', '/import/preview', { file, passphrase: 'wrong passphrase' })).json.error).toBe('file_passphrase');
    const pre = await w.call('POST', '/import/preview', { file, passphrase: 'file passphrase' });
    expect(pre.json.variables).toEqual([
      { name: 'A', description: 'desc A', exists: true },
      { name: 'B', description: '', exists: false },
    ]);
    expect(JSON.stringify(pre.json)).not.toContain('"a"');
    const taken = await w.call('POST', '/import', {
      file,
      passphrase: 'file passphrase',
      choices: [
        { i: 0, action: 'import' },
        { i: 1, action: 'import' },
      ],
    });
    expect(taken.json).toMatchObject({ error: 'exists', name: 'A' });
    const imp = await w.call('POST', '/import', {
      file,
      passphrase: 'file passphrase',
      choices: [
        { i: 0, action: 'rename', as: 'A2' },
        { i: 1, action: 'import' },
      ],
    });
    expect(imp.json).toEqual({ imported: ['A2', 'B'] });
    expect((await w.call('POST', '/vars/A2/reveal')).json).toEqual({ value: 'a' });
    expect((await w.call('POST', '/vars/A/reveal')).json).toEqual({ value: 'old' });
  });

  test('legacy export-v1.json with machines and injectOnly imports cleanly', async () => {
    const testdata = join(import.meta.dir, '..', '..', 'tests', 'fixtures', 'testdata');
    const about = JSON.parse(readFileSync(join(testdata, 'vault-v3.about.json'), 'utf8'));
    const file = readFileSync(join(testdata, 'export-v1.json'), 'utf8');
    const w = await vault();
    const pre = await w.call('POST', '/import/preview', { file, passphrase: about.export.passphrase });
    expect(pre.status).toBe(200);
    expect(pre.json.variables).toEqual([
      { name: 'GITHUB_TOKEN', description: 'GitHub', exists: false },
      { name: 'OPENAI_KEY', description: '', exists: false },
    ]);
    const imp = await w.call('POST', '/import', {
      file,
      passphrase: about.export.passphrase,
      choices: [
        { i: 0, action: 'import' },
        { i: 1, action: 'import' },
      ],
    });
    expect(imp.json).toEqual({ imported: ['GITHUB_TOKEN', 'OPENAI_KEY'] });
    expect((await w.call('POST', '/vars/GITHUB_TOKEN/reveal')).json).toEqual({ value: 'ghp_secret' });
    expect((await w.call('POST', '/vars/OPENAI_KEY/reveal')).json).toEqual({ value: about.values.OPENAI_KEY });
  });
});

describe('groups, presets and workspace env injection routes', () => {
  test('CRUD routes, lock gate, and no secret values in audit', async () => {
    const v = await vault();
    const gRes = await v.call('POST', '/groups', { name: 'LLM', description: 'Model API keys' });
    expect(gRes.status).toBe(200);
    const gid = gRes.json.id as string;
    // A code several things share says what it is about (the UI's text).
    const again = await v.call('POST', '/groups', { name: 'LLM' });
    expect([again.status, again.json.error, again.json.subject]).toEqual([409, 'exists', 'group']);

    await v.call('PUT', '/vars/LLM_KEY', { value: 'super-secret-llm', group: gid });
    await v.call('PUT', '/vars/OTHER_KEY', { value: 'super-secret-other' });

    const pRes = await v.call('POST', '/presets', { name: 'Dev', description: 'Dev env', groups: [gid], variables: ['OTHER_KEY'] });
    expect(pRes.status).toBe(200);
    const pid = pRes.json.id as string;

    const linkRes = await v.call('PUT', '/workspaces/m1/ws-1', { presets: [pid] });
    expect(linkRes.status).toBe(200);
    expect(linkRes.json.link).toMatchObject({ machine: 'm1', workspace: 'ws-1', presets: [pid] });

    // GET / exposes metadata for groups, presets and workspaceLinks without values.
    const list = await v.call('GET', '');
    expect(list.json.groups).toMatchObject([{ id: gid, name: 'LLM', description: 'Model API keys' }]);
    expect(list.json.presets).toMatchObject([{ id: pid, name: 'Dev', groups: [gid], variables: ['OTHER_KEY'] }]);
    expect(list.json.workspaceLinks).toMatchObject([{ machine: 'm1', workspace: 'ws-1', presets: [pid] }]);
    expect(JSON.stringify(list.json)).not.toContain('super-secret');

    // Rename & delete group/preset routes.
    expect((await v.call('PUT', `/groups/${gid}`, { name: 'AI' })).json.name).toBe('AI');
    expect((await v.call('DELETE', `/groups/${gid}`)).status).toBe(200);
    expect((await v.call('DELETE', `/presets/${pid}`)).status).toBe(200);
    expect((await v.call('GET', '')).json.workspaceLinks).toEqual([]);

    // Audit log never leaks secret values.
    expect(v.t.audit.text()).not.toContain('super-secret');
  });

  test('a live terminal channel and chat use only the currently unlocked vault', async () => {
    const terms = new AgentSim();
    const chats = new FakeChatHost();
    const dial = agentDialer({ serve: (h, c) => (h.plugin === 'chat' ? chats.serve(h, c) : terms.serve(h, c)) });
    const dir = mkdtempSync(join(tmpdir(), 'vault-hot-'));
    dirs.push(dir);
    const machines = testMachines([sshSpec('x')], { dial });
    const t = testHub({
      catalog: [vaultPlugin({ path: join(dir, 'vault.json'), store: { kdf: FAST } })],
      machines,
      settings: { 'plugins.vault.enabled': true },
    });
    stops.push(running(t.hub));
    await t.hub.ready;
    await waitFor('connected', () => machines.get('x')!.ready);
    const client = await TestClient.open(t);
    const put = async (path: string, body: unknown, method = 'PUT') => {
      const res = await t.request(method, '/api/p/vault/' + path, { body: JSON.stringify(body) });
      const result = (await res.json()) as { id?: string };
      expect(res.status, path).toBe(200);
      return result;
    };
    let n = 0;
    const launch = async (expected?: string) => {
      const before = terms.stagedEnvs.length;
      const res = await client.call(++n, 'terminal.run', { workspace: 'ws-1', argv: ['sh'] });
      expect(res.result).toBeDefined();
      expect(terms.stagedEnvs.length - before).toBe(expected ? 1 : 0);
      if (expected) expect(terms.stagedEnvs.at(-1)!.env).toEqual({ API_KEY: expected });
      const chat = await t.request('POST', '/api/m/x/p/chat/new', {
        body: JSON.stringify({ kind: 'kimi', workspace: 'ws-1', cwd: '/work' }),
      });
      expect(chat.status, await chat.text()).toBe(200);
      expect(chats.requests.filter((q) => q.op === 'new').at(-1)!.env?.API_KEY).toBe(expected);
    };
    try {
      await client.ready();
      await put('passphrase', { passphrase: PASS }, 'POST');
      await put('vars/API_KEY', { value: 'first-value' });
      const preset = await put('presets', { name: 'Test', variables: ['API_KEY'] }, 'POST');
      await put('workspaces/x/ws-1', { presets: [preset.id] });
      await launch('first-value');
      await t.setSetting('plugins.vault.enabled', false);
      await launch();
      await t.setSetting('plugins.vault.enabled', true);
      await launch();
      await put('unlock', { passphrase: PASS }, 'POST');
      await put('vars/API_KEY', { value: 'second-value' });
      await launch('second-value');
      expect(t.audit.text()).not.toMatch(/first-value|second-value/);
    } finally {
      client.close();
    }
  });

  test('workspaceEnv: injects when unlocked, records access log, refuses when locked, disabled, or log fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vault-ws-'));
    dirs.push(dir);
    const feat = vaultPlugin({ path: join(dir, 'vault.json'), store: { kdf: FAST }, changedEveryMs: 1 });
    const t = testHub({
      catalog: [feat],
      machines: testMachines([sshSpec('m1', 'm1', 'gpu')]),
      settings: { 'plugins.vault.enabled': true },
      guard: { allowedOrigins: [ORIGIN] },
    });
    stops.push(running(t.hub));
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await t.request(method, `/api/p/vault${path}`, {
        host: HOST,
        origin: ORIGIN,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: r.status, json: (await r.json().catch(() => ({}))) as any };
    };
    await call('POST', '/passphrase', { passphrase: PASS });
    await call('PUT', '/vars/API_KEY', { value: 'val-1' });
    await call('PUT', '/vars/GONE_VAR', { value: 'val-2' });
    const pid = (await call('POST', '/presets', { name: 'Work', variables: ['API_KEY', 'GONE_VAR'] })).json.id as string;
    await call('PUT', '/workspaces/m1/ws-1', { presets: [pid] });
    await call('DELETE', '/vars/GONE_VAR');

    // Unlocked: resolves values and durably records Result.Injected in access log.
    const ok = await feat.workspaceEnv('m1', 'ws-1', 'terminal');
    expect(ok).toEqual({
      env: { API_KEY: 'val-1' },
      names: ['API_KEY'],
      presets: [pid],
      missing: ['GONE_VAR'],
      locked: false,
    });
    const log = (await call('GET', '/log')).json.log as any[];
    expect(log[0]).toMatchObject({ m: 'm1', tool: 'terminal', names: ['API_KEY'], result: 'injected' });

    // Locked: returns locked=true and empty env, records vault_locked.
    await call('POST', '/lock');
    const locked = await feat.workspaceEnv('m1', 'ws-1', 'chat');
    expect(locked).toEqual({ env: {}, names: [], presets: [pid], missing: [], locked: true });

    // Unlock again, then disable the vault plugin: refuses injection.
    await call('POST', '/unlock', { passphrase: PASS });
    await t.setSetting('plugins.vault.enabled', false);
    expect(await feat.workspaceEnv('m1', 'ws-1', 'terminal')).toEqual({
      env: {},
      names: [],
      presets: [],
      missing: [],
      locked: false,
    });
    await t.setSetting('plugins.vault.enabled', true);
    await call('POST', '/unlock', { passphrase: PASS });
    const log2 = (await call('GET', '/log')).json.log as any[];
    expect(log2.some((e) => e.tool === 'chat' && e.result === 'vault_locked')).toBe(true);

    // Access log write failure refuses release and wipes env.
    const db = openShared(hubDBBeside(join(dir, 'vault.json')));
    db.run(`CREATE TRIGGER ws_disk_fails AFTER INSERT ON vault_access BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
    db.close();
    const failed = await feat.workspaceEnv('m1', 'ws-1', 'terminal');
    expect(failed).toEqual({
      env: {},
      names: [],
      presets: [pid],
      missing: ['GONE_VAR'],
      locked: false,
      logFailed: true,
    });
  });
});

describe('remote hublink session verify key (PLAN.md §6.8)', () => {
  const macWith = (key: string, nonce: string, p: { for: string }) =>
    createHmac('sha256', key).update(`vault-proof\n${nonce}\n${p.for}\n\n`).digest('hex');

  const relayWith = (key: string, ad: string, plain: object) => {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', relayKey(key), iv).setAAD(Buffer.from(ad));
    const ct = Buffer.concat([c.update(JSON.stringify(plain)), c.final()]);
    return Buffer.concat([iv, ct, c.getAuthTag()]).toString('base64url');
  };

  test('accepts register and unlock relay under paired session verifyKey, rejects wrong purpose, wrong session key, and non-paired browser', async () => {
    // Headless remote hub: no built-in desktop launch verifyKey.
    const v = await vault({ verifyKey: '' });
    const sessionKeyA = deriveSessionVerifyKey(new Uint8Array(Buffer.alloc(32, 0xaa)));
    const sessionKeyB = deriveSessionVerifyKey(new Uint8Array(Buffer.alloc(32, 0xbb)));

    const callAs = async (
      method: string,
      path: string,
      body: unknown,
      peer: { deviceId?: string; verifyKey?: string; deviceClass?: 'desktop' | 'mobile'; user?: string },
    ) => {
      const isRemote = !!peer.deviceId;
      const host = isRemote ? 'remote-hub.hub.localhost' : HOST;
      const origin = isRemote ? 'https://remote-hub.hub.localhost' : ORIGIN;
      const res = await v.t.hub.fetch(
        new Request(`${origin}/api/p/vault${path}`, {
          method,
          headers: {
            Host: host,
            Origin: origin,
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        {
          desktop: false,
          remote: isRemote ? undefined : '127.0.0.1',
          user: peer.user ?? 'owner',
          deviceId: peer.deviceId,
          verifyKey: peer.verifyKey,
          deviceClass: peer.deviceClass ?? 'desktop',
        },
      );
      return { status: res.status, json: (await res.json()) as any };
    };

    const sessA = { deviceId: 'dev-a', verifyKey: sessionKeyA, deviceClass: 'desktop' as const };
    const sessB = { deviceId: 'dev-b', verifyKey: sessionKeyB, deviceClass: 'desktop' as const };
    const browser = { deviceId: 'dev-without-proof-key' };
    const mobile = { deviceId: 'dev-m', verifyKey: sessionKeyA, deviceClass: 'mobile' as const };

    expect((await callAs('PUT', '/vars/TOKEN', { value: 's3cr3t' }, sessA)).status).toBe(200);
    expect((await callAs('GET', '', undefined, mobile)).status).toBe(200);

    // 1. Enroll desktop authenticator + Secure Enclave unlock entry over remote session A.
    const regProof = await callAs('POST', '/proof', { for: 'register' }, sessA);
    expect(regProof.status).toBe(200);
    const regNonce = regProof.json.nonce as string;

    // Session B and plain browser cannot peek Session A's nonce.
    expect((await callAs('GET', `/proof/${regNonce}`, undefined, sessB)).status).toBe(404);
    expect((await callAs('GET', `/proof/${regNonce}`, undefined, browser)).status).toBe(404);
    expect((await callAs('GET', `/proof/${regNonce}`, undefined, sessA)).status).toBe(200);

    const enc = enclaveVector();
    const regRelay = relayWith(sessionKeyA, `vault-relay\nregister\n${regNonce}\n`, {
      kind: 'enclave',
      install: 'install-0123456789ab',
      sePub: enc.sePub,
      blob: 'YmxvYg',
      shellSecret: enc.shellSecret,
    });
    const addRes = await callAs(
      'POST',
      '/authenticators',
      {
        kind: 'desktop',
        label: 'Remote Touch ID',
        passphrase: PASS,
        nonce: regNonce,
        mac: macWith(sessionKeyA, regNonce, { for: 'register' }),
        relay: regRelay,
      },
      sessA,
    );
    expect(addRes.status).toBe(200);
    expect(addRes.json.guard.desktop).toBe(true);

    // 2. Lock vault and unlock via remote relay under sessionKeyA (rejecting sessionKeyB relay).
    expect((await callAs('POST', '/lock', {}, sessA)).status).toBe(200);

    // Browser gets desktop=false on locked proof request, and its nonce cannot be peeked or used by sessA.
    const brUnlockP = await callAs('POST', '/proof', { for: 'session' }, browser);
    expect(brUnlockP.status).toBe(200);
    expect(brUnlockP.json.desktop).toBe(false);
    expect((await callAs('GET', `/proof/${brUnlockP.json.nonce}`, undefined, sessA)).status).toBe(404);

    const unlockP1 = await callAs('POST', '/proof', { for: 'session' }, sessA);
    expect(unlockP1.status).toBe(200);
    expect(unlockP1.json.desktop).toBe(true);
    const peekUnlock = await callAs('GET', `/proof/${unlockP1.json.nonce}`, undefined, sessA);
    expect(peekUnlock.status).toBe(200);
    const entry = peekUnlock.json.unlock[0] as { id: string; enclave: { ephPub: string } };
    expect(entry).toBeDefined();

    // Compute real P-256 ECDH Z against the stored ephemeral public key.
    const se = createECDH('prime256v1');
    se.setPrivateKey(Buffer.from(enc.sePriv, 'base64url'));
    const z = se.computeSecret(Buffer.from(entry.enclave.ephPub, 'base64url')).toString('base64url');

    // Relay sealed under wrong session key (sessionKeyB) is rejected.
    const badRelay = relayWith(sessionKeyB, `vault-relay\nsession\n${unlockP1.json.nonce}\n${entry.id}`, {
      z,
      shellSecret: enc.shellSecret,
    });
    const badUnlock = await callAs('POST', '/unlock', { unlock: { nonce: unlockP1.json.nonce, id: entry.id, relay: badRelay } }, sessA);
    expect(badUnlock.status).toBe(401);
    expect(badUnlock.json.error).toBe('vault_proof');

    // Relay sealed under wrong purpose (register instead of session) is rejected.
    const unlockP2 = await callAs('POST', '/proof', { for: 'session' }, sessA);
    const wrongAdRelay = relayWith(sessionKeyA, `vault-relay\nregister\n${unlockP2.json.nonce}\n${entry.id}`, {
      z,
      shellSecret: enc.shellSecret,
    });
    const badUnlock2 = await callAs(
      'POST',
      '/unlock',
      { unlock: { nonce: unlockP2.json.nonce, id: entry.id, relay: wrongAdRelay } },
      sessA,
    );
    expect(badUnlock2.status).toBe(401);

    // Valid relay under sessionKeyA unlocks the remote vault!
    const unlockP3 = await callAs('POST', '/proof', { for: 'session' }, sessA);
    const goodRelay = relayWith(sessionKeyA, `vault-relay\nsession\n${unlockP3.json.nonce}\n${entry.id}`, {
      z,
      shellSecret: enc.shellSecret,
    });
    const okUnlock = await callAs('POST', '/unlock', { unlock: { nonce: unlockP3.json.nonce, id: entry.id, relay: goodRelay } }, sessA);
    expect(okUnlock.status).toBe(200);
    expect(okUnlock.json.status.locked).toBe(false);
    expect((await callAs('POST', '/vars/TOKEN/reveal', {}, sessA)).json).toEqual({ value: 's3cr3t' });
  });
});

describe('lock truncates in-flight releases', () => {
  test('MCP get and env withhold values when the vault locks (or locks and re-unlocks) during record', async () => {
    let lockMode: 'off' | 'lock' | 'relock' = 'off';
    let v!: V;
    v = await vault({
      record: async (_c, _event, _rec, next) => {
        const ok = await next();
        if (lockMode === 'lock') {
          lockMode = 'off';
          await v.call('POST', '/lock');
        } else if (lockMode === 'relock') {
          lockMode = 'off';
          await v.call('POST', '/lock');
          await v.call('POST', '/unlock', { passphrase: PASS });
        }
        return ok;
      },
    });
    await v.call('PUT', '/vars/TOKEN', { value: 's3cret-mcp' });

    lockMode = 'lock';
    const got = await v.ask({ tool: 'get', names: ['TOKEN'] });
    expect(got).toEqual({ ok: false, code: Result.VaultLocked, error: expect.any(String) });
    expect(JSON.stringify(got)).not.toContain('s3cret-mcp');

    await v.call('POST', '/unlock', { passphrase: PASS });
    const logAfterGet = await v.log();
    expect(logAfterGet).toHaveLength(1);
    expect(logAfterGet[0]).toMatchObject({ m: 'm1', tool: 'get', names: ['TOKEN'], result: Result.Allowed });

    // Locking and immediately re-unlocking inside record advances the unlock
    // generation, so the earlier decrypted env request is still withheld.
    lockMode = 'relock';
    const env = await v.ask({ tool: 'env', names: ['TOKEN'] });
    expect(env).toEqual({ ok: false, code: Result.VaultLocked, error: expect.any(String) });
    expect(env.values).toBeUndefined();
    expect(env.run).toBeUndefined();
    expect(JSON.stringify(env)).not.toContain('s3cret-mcp');

    const logAfterEnv = await v.log();
    expect(logAfterEnv).toHaveLength(2);
    expect(logAfterEnv[0]).toMatchObject({ m: 'm1', tool: 'env', names: ['TOKEN'], result: Result.Allowed });
  });

  test('UI reveal withholds the value when the vault locks during record', async () => {
    let armed = false;
    let v!: V;
    v = await vault({
      record: async (_c, _event, _rec, next) => {
        const ok = await next();
        if (armed) {
          armed = false;
          await v.call('POST', '/lock');
        }
        return ok;
      },
    });
    await v.call('PUT', '/vars/TOKEN', { value: 's3cret-reveal' });

    armed = true;
    const rev = await v.call('POST', '/vars/TOKEN/reveal');
    expect(rev).toMatchObject({ status: 409, json: { error: Result.VaultLocked } });
    expect(rev.json.value).toBeUndefined();
    expect(JSON.stringify(rev)).not.toContain('s3cret-reveal');

    await v.call('POST', '/unlock', { passphrase: PASS });
    const log = await v.log();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ m: '', tool: 'reveal', names: ['TOKEN'], result: Result.Revealed });
  });

  test('export withholds the file when the vault locks during record', async () => {
    let armed = false;
    let v!: V;
    v = await vault({
      record: async (_c, _event, _rec, next) => {
        const ok = await next();
        if (armed) {
          armed = false;
          await v.call('POST', '/lock');
        }
        return ok;
      },
    });
    await v.call('PUT', '/vars/TOKEN', { value: 's3cret-export' });

    armed = true;
    const ex = await v.call('POST', '/export', { all: true, filePassphrase: 'export passphrase 12' });
    expect(ex).toMatchObject({ status: 409, json: { error: Result.VaultLocked } });
    expect(ex.json.ciphertext).toBeUndefined();
    expect(ex.json.kdf).toBeUndefined();
    expect(JSON.stringify(ex)).not.toContain('s3cret-export');

    await v.call('POST', '/unlock', { passphrase: PASS });
    const log = await v.log();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ m: '', tool: 'export', names: ['TOKEN'], result: Result.Exported });
  });

  test('workspace preset injection withholds env when the vault locks during record', async () => {
    let armed = false;
    let v!: V;
    v = await vault({
      record: async (_c, _event, _rec, next) => {
        const ok = await next();
        if (armed) {
          armed = false;
          await v.call('POST', '/lock');
        }
        return ok;
      },
    });
    await v.call('PUT', '/vars/API_KEY', { value: 's3cret-ws' });
    const pid = (await v.call('POST', '/presets', { name: 'Work', variables: ['API_KEY'] })).json.id as string;
    await v.call('PUT', '/workspaces/m1/ws-1', { presets: [pid] });

    armed = true;
    const res = await v.feat.workspaceEnv('m1', 'ws-1', 'terminal');
    expect(res).toEqual({ presets: [pid], env: {}, names: [], missing: [], locked: true });
    expect(JSON.stringify(res)).not.toContain('s3cret-ws');

    await v.call('POST', '/unlock', { passphrase: PASS });
    const log = await v.log();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ m: 'm1', tool: 'terminal', names: ['API_KEY'], result: Result.Injected });
  });

  test('saved SSH login secret withholds the password when locked before or during record', async () => {
    let armed = false;
    let v!: V;
    v = await vault({
      record: async (_c, _event, _rec, next) => {
        const ok = await next();
        if (armed) {
          armed = false;
          await v.call('POST', '/lock');
        }
        return ok;
      },
    });
    const ssh = v.feat.ssh()!;
    await ssh.save('m1', 'u@box', { kind: 'password', prompt: 'u@box password: ', secret: 's3cret-ssh' });

    // 1. Vault locks during record inside take(): value is withheld, written record stays intact.
    const uses1 = await ssh.use('m1', 'u@box');
    expect(uses1).toHaveLength(1);
    armed = true;
    expect(await uses1[0].take()).toBeNull();

    await v.call('POST', '/unlock', { passphrase: PASS });
    const log1 = await v.log();
    expect(log1).toHaveLength(1);
    expect(log1[0]).toMatchObject({ m: 'm1', tool: 'ssh', result: Result.Allowed });

    // 2. Vault locks after use() decrypted the secret and before take() writes a record:
    // value is withheld and vault_locked is recorded.
    const uses2 = await ssh.use('m1', 'u@box');
    expect(uses2).toHaveLength(1);
    await v.call('POST', '/lock');
    expect(await uses2[0].take()).toBeNull();

    await v.call('POST', '/unlock', { passphrase: PASS });
    const log2 = await v.log();
    expect(log2).toHaveLength(2);
    expect(log2[0]).toMatchObject({ m: 'm1', tool: 'ssh', result: Result.VaultLocked });

    // 3. Vault locks and re-unlocks after use() decrypted: old generation still cannot deliver.
    const uses3 = await ssh.use('m1', 'u@box');
    expect(uses3).toHaveLength(1);
    await v.call('POST', '/lock');
    await v.call('POST', '/unlock', { passphrase: PASS });
    expect(await uses3[0].take()).toBeNull();

    const log3 = await v.log();
    expect(log3[0]).toMatchObject({ m: 'm1', tool: 'ssh', result: Result.VaultLocked });
  });
});

// The feature's routes and the machines' requests: the gate (sessions,
// passphrase checks slowed down), approvals, the access log,
// proofs and unlocks by WebAuthn credentials and the desktop app, Verify
// every Allow, exemptions, the automatic lock, export and import.
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { createECDH, createHash, createHmac, createCipheriv, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isoCBOR } from '../../../../backend/shared/vendor/webauthnHelpers.ts';
import {
  agentDialer,
  checkGuarded,
  running,
  sshSpec,
  testHub,
  testMachines,
  waitFor,
  type TestHub,
} from '../../../../backend/kernel/testing.ts';
import type { Spec } from '../../../../backend/kernel/machines/spec.ts';
import { openShared } from '../../../../backend/shared/store/index.ts';
import { readLine, type VaultResponse } from '../../../../backend/shared/proto/agentproto/index.ts';
import { REPO_ROOT } from '../../../../backend/shared/lib/repo.ts';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { deriveSessionVerifyKey } from '../../../../backend/shared/proto/hublink/verify.ts';
import { hubDBBeside } from '../accesslog.ts';
import { relayKey } from '../desktop.ts';
import { openExport, sealExport } from '../exportfile.ts';
import { vaultFeature } from '../index.ts';
import { Gate } from '../gate.ts';
import { PendingRequests } from '../ops/requests.ts';
import { Store } from '../store.ts';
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
  t: TestHub;
  dir: string;
  /** The feature's options: a test changes autoLockMs as a user would the
   * setting it stands in for. */
  opts: VaultOptions;
  token: string;
  /** A request as the page on ORIGIN sends it, with its session. */
  call(
    method: string,
    path: string,
    body?: unknown,
    o?: { desktop?: boolean; token?: string; origin?: string },
  ): Promise<{ status: number; json: any }>;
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
    approvalTimeoutMs: 2000,
    ...o,
    store: { kdf: FAST, ...o.store },
  };
  const t = testHub({
    features: [vaultFeature(opts)],
    machines,
    settings: { 'plugins.vault.enabled': true },
    guard: { allowedOrigins: [ORIGIN] },
  });
  stops.push(running(t.hub));
  await waitFor(specs[0].id, () => machines.get(specs[0].id)!.ready);
  const v: V = {
    t,
    dir,
    opts,
    token: '',
    async call(method, path, body, r = {}) {
      const res = await t.request(method, `/api/p/vault${path}`, {
        host: HOST,
        origin: r.origin ?? ORIGIN,
        desktop: r.desktop,
        body: body === undefined ? undefined : JSON.stringify(body),
        headers: { 'X-Vault-Session': r.token ?? v.token },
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
    v.token = r.json.session;
  }
  return v;
}

/** The id of the first request waiting for an answer. */
async function firstRequest(v: V): Promise<string> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const id = (await v.call('GET', '/requests')).json.requests[0]?.id;
    if (id) return id;
    await new Promise((r) => setTimeout(r, 0));
  }
  throw new Error('no request');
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

/** Adds a WebAuthn credential with PRF in v's passphrase session. */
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
  return v.call('POST', '/session', {
    unlock: { nonce: u.json.nonce, prf: { credential: c.cred.id, output: c.prf }, assertion: c.cred.get(u.json.nonce) },
  });
}

/** Adds the desktop app's authenticator with an enclave entry, as its shell
 * does, in v's passphrase session. */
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

describe('the gate', () => {
  test('a passphrase opens a session; the gate stands before changes, reveals and the log', async () => {
    const v = await vault({}, false);
    expect((await v.call('GET', '')).json.status).toEqual({ mode: '', locked: false, setup: true });
    expect((await v.call('POST', '/passphrase', { passphrase: 'short' })).json.error).toBe('weak_passphrase');
    const first = await v.call('POST', '/passphrase', { passphrase: PASS });
    v.token = first.json.session;
    expect(first.json.status.mode).toBe('passphrase');
    // A second "first" passphrase is refused: a change needs the old one.
    expect((await v.call('POST', '/passphrase', { passphrase: 'another one' })).json.error).toBe('has_passphrase');

    const none = { token: 'nope' };
    expect(await v.call('PUT', '/vars/TOKEN', { value: 's3cret' }, none)).toMatchObject({ status: 401, json: { error: 'vault_session' } });
    expect((await v.call('PUT', '/vars/TOKEN', { value: 's3cret', machines: ['m1'] })).json).toMatchObject({
      name: 'TOKEN',
      machines: ['m1'],
    });
    const list = await v.call('GET', '');
    expect(list.json).toMatchObject({ session: true, sessionProof: false, variables: [{ name: 'TOKEN' }] });
    expect(JSON.stringify(list.json)).not.toContain('s3cret');
    expect((await v.call('GET', '', undefined, none)).json.guard).toEqual({ authenticators: [], desktop: false, webauthn: true });
    expect((await v.call('POST', '/vars/TOKEN/reveal', undefined, none)).status).toBe(401);
    expect((await v.call('GET', '/log', undefined, none)).status).toBe(401);
    expect((await v.call('POST', '/vars/TOKEN/reveal')).json).toEqual({ value: 's3cret' });
    expect((await v.log())[0]).toMatchObject({ m: '', tool: 'reveal', names: ['TOKEN'], result: 'revealed' });

    // Locked: every session ends, nothing is revealed, the passphrase opens it.
    expect((await v.call('POST', '/lock')).json).toMatchObject({ locked: true });
    expect((await v.call('POST', '/vars/TOKEN/reveal')).json.error).toBe('vault_session');
    const s = await v.call('POST', '/session', { passphrase: PASS });
    v.token = s.json.session;
    expect((await v.call('POST', '/vars/TOKEN/reveal')).json).toEqual({ value: 's3cret' });
    expect((await v.call('DELETE', '/vars/TOKEN')).json).toEqual({ ok: true });

    // The audit names what changed, never a value or a passphrase.
    const audit = v.t.audit.text();
    expect(audit).toContain('"event":"vault.saved"');
    expect(audit).toContain('"event":"denied.vault_session"');
    expect(audit).not.toContain('s3cret');
    expect(audit).not.toContain(PASS);
  });

  test('wrong passphrases are slowed down, across pages', async () => {
    const v = await vault();
    for (let i = 0; i < 4; i++)
      expect((await v.call('POST', '/session', { passphrase: 'wrong passphrase' })).json.error).toBe('wrong_passphrase');
    const r = await v.t.request('POST', '/api/p/vault/session', { host: HOST, origin: ORIGIN, body: JSON.stringify({ passphrase: PASS }) });
    expect([r.status, ((await r.json()) as { error: string }).error]).toEqual([429, 'wait']);
    expect(['1', '2']).toContain(r.headers.get('Retry-After')!);
  });

  test('a lock asked for during a passphrase check comes after its session, and ends it', async () => {
    let lock: Promise<unknown> | undefined;
    let v!: V;
    v = await vault({
      keyStep: () => {
        if (v?.token) lock ??= v.call('POST', '/lock');
      },
    });
    const s = await v.call('POST', '/session', { passphrase: PASS });
    expect(s.status).toBe(200);
    await lock;
    expect((await v.call('GET', '', undefined, { token: s.json.session })).json).toMatchObject({
      session: false,
      status: { locked: true },
    });
  });

  test('several variables are deleted in one request, behind the gate', async () => {
    const v = await vault();
    for (const name of ['A', 'B', 'C']) await v.call('PUT', `/vars/${name}`, { value: `v-${name}` });
    // Without a session nothing goes.
    expect(await v.call('POST', '/vars/delete', { names: ['A', 'B'] }, { token: 'nope' })).toMatchObject({
      status: 401,
      json: { error: 'vault_session' },
    });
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
    expect(checked.length).toBe(26);
  });
});

describe("machines' requests", () => {
  test('machines listed read at once; others ask; inject-only goes to commands only', async () => {
    const v = await vault({ changedEveryMs: 1 });
    await v.call('PUT', '/vars/GH', { value: 'ghp_x', machines: ['m1'], description: 'GitHub' });
    await v.call('PUT', '/vars/DB', { value: 'pw', machines: ['*'], injectOnly: true });
    await v.call('PUT', '/vars/ASK', { value: 'asked' });
    expect(await v.ask({ tool: 'list' })).toEqual({
      ok: true,
      variables: [
        { name: 'ASK', approval: true },
        { name: 'DB', inject_only: true },
        { name: 'GH', description: 'GitHub' },
      ],
    });
    expect(await v.ask({ tool: 'get', names: ['GH'], client: 'claude' })).toEqual({ ok: true, values: { GH: 'ghp_x' } });
    expect((await v.ask({ tool: 'get', names: ['DB'] })).code).toBe('inject_only');
    const env = await v.ask({ tool: 'env', names: ['DB', 'GH', 'GH'] });
    expect(env).toEqual({ ok: true, values: { DB: 'pw', GH: 'ghp_x' }, run: { timeout: 120, max_timeout: 600, max_output: 64 << 10 } });
    expect((await v.ask({ tool: 'get', names: ['NOPE'] })).code).toBe('not_found');

    // Asking: once, always, deny, as the user answers.
    const answer = async (a: string) => v.call('POST', `/requests/${await firstRequest(v)}`, { answer: a });
    let got = v.ask({ tool: 'get', names: ['ASK'] });
    expect((await answer('once')).json).toEqual({ ok: true });
    expect(await got).toEqual({ ok: true, values: { ASK: 'asked' } });
    got = v.ask({ tool: 'get', names: ['ASK'] });
    expect((await answer('deny')).json).toEqual({ ok: true });
    expect((await got).code).toBe('denied');
    got = v.ask({ tool: 'get', names: ['ASK'] });
    expect((await answer('always')).status).toBe(200);
    expect(await got).toEqual({ ok: true, values: { ASK: 'asked' } });
    expect((await v.call('GET', '')).json.variables.find((x: { name: string }) => x.name === 'ASK').machines).toEqual(['m1']);

    const results = (await v.log()).map((a) => a.result);
    expect(results).toEqual(['approved_always', 'denied', 'approved', 'not_found', 'allowed', 'inject_only', 'allowed', 'listed']);
    // Who asked comes from the agent's header, never from the request.
    expect((await v.log())[0].process).toEqual([
      { pid: 10, name: 'vault-mcp' },
      { pid: 9, name: 'claude' },
    ]);
  });

  test('one prompt releases only its remaining callers and resolves once', async () => {
    const store = Store.open(join(tempDir('vault-requests-'), 'vault.json'), { kdf: FAST });
    await store.setPassphrase(PASS, { days: 1, autoLockMs: MIN });
    await store.set('ASK', { value: 'x' });
    const events: unknown[] = [];
    const results: string[] = [];
    const queue = new PendingRequests({
      ctx: { broadcast: (data) => events.push(data), logger: () => {} },
      gate: new Gate(() => ({ wall: 0, mono: 0 })),
      stopped: () => false,
      approvalTimeout: () => MIN,
      open: () => store,
      touch: () => {},
      runLimits: () => ({ timeout: 1, max_timeout: 1, max_output: 1 }),
      record: async (_c, _event, record) => {
        results.push(record.result);
        return true;
      },
    });
    stops.push(async () => queue.cancel());
    const ask = (caller: AbortController) => queue.handle('m1', { tool: 'get', names: ['ASK'] }, [], caller.signal);
    const a = new AbortController();
    const b = new AbortController();
    const left = ask(a);
    const waiting = ask(b);
    // Without a parent process the exemption checks resolve immediately.
    await Promise.resolve();
    const [request] = queue.pending();
    expect(events).toEqual([{ type: 'request', request }]);
    a.abort();
    expect(queue.answerRequest(request.id, 'once')).toBe(request);
    expect(queue.answerRequest(request.id, 'always')).toBeUndefined();
    expect(await left).toMatchObject({ ok: false, code: 'denied' });
    expect(await waiting).toEqual({ ok: true, values: { ASK: 'x' } });
    expect(results).toEqual(['cancelled', 'approved']);
    expect(events.slice(1)).toEqual([{ type: 'resolved', id: request.id, answer: 'once' }]);

    const last = ask(b);
    await Promise.resolve();
    const [next] = queue.pending();
    b.abort();
    expect(queue.answerRequest(next.id, 'always')).toBeUndefined();
    expect((await last).code).toBe('denied');
    expect(events.slice(2)).toEqual([
      { type: 'request', request: next },
      { type: 'resolved', id: next.id, answer: 'deny' },
    ]);
    expect(store.get('ASK')?.machines).toEqual([]);
  });

  test('an expired request refuses a late answer before the timer runs, and a locked vault refuses reads', async () => {
    let mono = 0;
    const v = await vault({ approvalTimeoutMs: MIN, mono: () => mono });
    await v.call('PUT', '/vars/ASK', { value: 'x' });
    const waiting = v.ask({ tool: 'get', names: ['ASK'] });
    const id = await firstRequest(v);
    mono += MIN;
    expect((await v.call('POST', `/requests/${id}`, { answer: 'once' })).status).toBe(404);
    expect((await waiting).code).toBe('denied');
    expect((await v.log())[0].result).toBe('expired');
    await v.call('POST', '/lock');
    expect((await v.ask({ tool: 'get', names: ['ASK'] })).code).toBe('vault_locked');
    // A list works while locked.
    expect((await v.ask({ tool: 'list' })).ok).toBe(true);
  });

  test('a release whose record cannot be written does not happen', async () => {
    const v = await vault();
    await v.call('PUT', '/vars/GH', { value: 'ghp_x', machines: ['m1'] });
    expect((await v.ask({ tool: 'get', names: ['GH'] })).ok).toBe(true);
    // A newer hub migrated the log's tables: this one reads them and does
    // not write.
    const db = openShared(hubDBBeside(join(v.dir, 'vault.json')));
    db.run('UPDATE store_features SET version = 9 WHERE feature = ?', 'vault');
    db.close();
    const t = await vault({ path: join(v.dir, 'vault.json') }, false);
    v.token = (await t.call('POST', '/session', { passphrase: PASS })).json.session;
    t.token = v.token;
    expect(await t.ask({ tool: 'get', names: ['GH'] })).toMatchObject({ ok: false, code: 'log_failed' });
    expect((await t.call('POST', '/vars/GH/reveal')).json.error).toBe('log_failed');
    expect((await t.log()).map((a) => a.result).slice(0, 3)).toEqual(['log_failed', 'log_failed', 'allowed']);
  });

  // The disk fails while a release's record is written: the MCP server
  // gets log_failed without values, a reveal answers 500 without the
  // value, the log and the audit record the failure and never the value;
  // refusals are still answered.
  test('a release whose record fails to be written: log_failed, and the value leaves in no answer, record or audit', async () => {
    const v = await vault();
    await v.call('PUT', '/vars/GH', { value: 's3cret', machines: ['m1'] });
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

  test('an exempt app reads without asking while unlocked', async () => {
    const v = await vault();
    await v.call('PUT', '/vars/ASK', { value: 'x' });
    expect((await v.call('POST', '/exempt', { app: 'claude', machines: ['m1'] })).json.error).toBe('passphrase_required');
    expect((await v.call('POST', '/exempt', { app: 'bash', machines: ['m1'], passphrase: PASS })).json.error).toBe('app_generic');
    expect((await v.call('POST', '/exempt', { app: 'claude', machines: ['m1'], passphrase: PASS })).json.guard.exempt).toHaveLength(1);
    expect(await v.ask({ tool: 'get', names: ['ASK'] })).toEqual({ ok: true, values: { ASK: 'x' } });
    expect((await v.log())[0].result).toBe('exempted');
    // Another app asks; denying needs no session.
    const other = v.ask({ tool: 'get', names: ['ASK'] }, [
      { pid: 1, name: 'mcp' },
      { pid: 2, name: 'codex' },
    ]);
    expect((await v.call('POST', `/requests/${await firstRequest(v)}`, { answer: 'deny' }, { token: '' })).json).toEqual({ ok: true });
    expect((await other).code).toBe('denied');
    // A removed machine's exemptions go with it.
    v.t.hub.forget('m1');
    let exempt: unknown[] = [1];
    const deadline = Date.now() + 2000;
    while (exempt.length && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 0));
      exempt = (await v.call('GET', '')).json.guard.exempt;
    }
    expect(exempt).toEqual([]);
  });
});

describe('authenticators', () => {
  test('a WebAuthn credential with PRF is added, proves, and unlocks', async () => {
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
    // It takes the passphrase in its own request.
    expect((await v.call('POST', '/authenticators', add)).json.error).toBe('wrong_passphrase');
    const added = await v.call('POST', '/authenticators', { ...add, passphrase: PASS });
    expect(added.json.guard.authenticators).toMatchObject([{ kind: 'webauthn', label: 'Key', origin: ORIGIN, rpId: HOST, unlock: true }]);
    const prfSalt = reg.json.prfSalt;

    // A proof opens a session of the unlocked vault, marked as a proof's:
    // what guards the vault takes the passphrase.
    const p = await v.call('POST', '/proof', { for: 'session' });
    expect(p.json.credentials).toEqual([cred.id]);
    const s = await v.call('POST', '/session', { proof: { nonce: p.json.nonce, ...cred.get(p.json.nonce) } });
    expect(s.json).toMatchObject({ proof: true });
    expect((await v.call('POST', '/proof', { for: 'register' }, { token: s.json.session })).json.error).toBe('vault_passphrase');
    // A page of an origin the hub does not vouch for proves nothing.
    const q = await v.call('POST', '/proof', { for: 'session' });
    expect(
      (await v.call('POST', '/session', { proof: { nonce: q.json.nonce, ...cred.get(q.json.nonce) } }, { origin: '' })).json.error,
    ).toBe('vault_proof');

    // Locked: the PRF output for its salt, with the credential's assertion.
    await v.call('POST', '/lock');
    const u = await v.call('POST', '/proof', { for: 'session' });
    expect(u.json.prf).toEqual({ [cred.id]: prfSalt });
    expect((await v.call('GET', '', undefined, { token: '' })).json.unlock.ways).toEqual(['prf']);
    // An output that opens the wrap with an assertion that does not hold:
    // the output left the authenticator.
    const bad = await v.call('POST', '/session', {
      unlock: {
        nonce: u.json.nonce,
        prf: { credential: cred.id, output: prf },
        assertion: cred.get(u.json.nonce, { type: 'webauthn.create' }),
      },
    });
    expect(bad.json.error).toBe('vault_proof');
    expect(v.t.audit.text()).toContain('"reason":"prf_signature"');
    const u2 = await v.call('POST', '/proof', { for: 'session' });
    const unlocked = await v.call('POST', '/session', {
      unlock: { nonce: u2.json.nonce, prf: { credential: cred.id, output: prf }, assertion: cred.get(u2.json.nonce) },
    });
    expect(unlocked.json).toMatchObject({ proof: true, status: { locked: false } });
    expect((await v.call('POST', '/vars/A/reveal', undefined, { token: unlocked.json.session })).json).toEqual({ value: 'a' });
    // A counter that does not grow is a copy of the authenticator.
    cred.rewind();
    const c2 = await v.call('POST', '/proof', { for: 'session' });
    expect((await v.call('POST', '/session', { proof: { nonce: c2.json.nonce, ...cred.get(c2.json.nonce) } })).json.error).toBe(
      'vault_proof',
    );

    // Removing it, in a session the passphrase opened, removes its entry.
    const id = added.json.guard.authenticators[0].id;
    expect((await v.call('DELETE', `/authenticators/${id}`, undefined, { token: unlocked.json.session })).json.error).toBe(
      'vault_passphrase',
    );
    v.token = (await v.call('POST', '/session', { passphrase: PASS })).json.session;
    expect((await v.call('DELETE', `/authenticators/${id}`)).json.guard.authenticators).toEqual([]);
    expect(v.t.audit.text()).toContain('"event":"vault.unlock_removed"');
  });

  test("the desktop app's MAC proves, and its relay enrolls and unlocks", async () => {
    const v = await vault({ verifyKey: VERIFY_KEY });
    await v.call('PUT', '/vars/A', { value: 'a' });
    const kv = enclaveVector();
    const desk = { desktop: true };
    const reg = await v.call('POST', '/proof', { for: 'register' }, desk);
    // What a nonce is for is the desktop shell's to read only.
    expect((await v.call('GET', `/proof/${reg.json.nonce}`)).status).toBe(404);
    expect((await v.call('GET', `/proof/${reg.json.nonce}`, undefined, desk)).json).toMatchObject({
      for: 'register',
      register: { challenge: expect.any(String) },
    });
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
    expect(added.json.guard.authenticators).toMatchObject([{ kind: 'desktop', label: 'Touch ID', unlock: true }]);

    // A MAC of this nonce and purpose opens a session; of another, nothing.
    const p = await v.call('POST', '/proof', { for: 'session' }, desk);
    expect(p.json.desktop).toBe(true);
    expect((await v.call('POST', '/session', { proof: { nonce: p.json.nonce, mac: mac(p.json.nonce, 'answer') } }, desk)).json.error).toBe(
      'vault_proof',
    );
    const p2 = await v.call('POST', '/proof', { for: 'session' }, desk);
    expect(
      (await v.call('POST', '/session', { proof: { nonce: p2.json.nonce, mac: mac(p2.json.nonce, 'session') } }, desk)).json.proof,
    ).toBe(true);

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
    expect((await v.call('POST', '/session', body)).json.error).toBe('vault_proof'); // not from the desktop client
    const u2 = await v.call('POST', '/proof', { for: 'session' }, desk);
    const body2 = {
      unlock: {
        nonce: u2.json.nonce,
        id: entry.id,
        relay: relay(`vault-relay\nsession\n${u2.json.nonce}\n${entry.id}`, { z, shellSecret: kv.shellSecret }),
      },
    };
    const ok = await v.call('POST', '/session', body2, desk);
    expect(ok.json).toMatchObject({ proof: true, status: { locked: false } });

    // The shell's word that its key is gone removes the entry.
    await v.call('POST', '/lock', undefined, desk);
    const u3 = await v.call('POST', '/proof', { for: 'session' }, desk);
    const gone = await v.call(
      'POST',
      '/session',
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

  // Installing the key is one step with its session: a lock asked for
  // while an authenticator's unlock runs waits for it and its session, then
  // ends both, so the vault is not left unlocked after the lock nor locked
  // with a session open.
  test('a lock asked for during an unlock by an authenticator comes after it and its session, and ends them', async () => {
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
    expect([u.status, typeof u.json.session]).toEqual([200, 'string']);
    expect(lock).toBeDefined();
    await lock;
    expect((await v.call('GET', '', undefined, { token: u.json.session })).json).toMatchObject({
      session: false,
      status: { locked: true },
    });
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
      expect([kind, (await v.call('GET', '', undefined, { token: '' })).json.status.locked]).toEqual([kind, true]);
      v.token = (await v.call('POST', '/session', { passphrase: PASS })).json.session;
      expect((await v.call('GET', '')).json.guard.authenticators).toMatchObject([{ kind, unlock: true }]);
    }
  });

  test('where every Allow is verified, a session lets nothing out', async () => {
    const v = await vault();
    await v.call('PUT', '/vars/A', { value: 'a' });
    expect((await v.call('POST', '/guard', { verifyEachAllow: true })).json.guard.verifyEachAllow).toBe(true);
    expect((await v.call('POST', '/vars/A/reveal')).json.error).toBe('vault_proof');
    expect((await v.call('PUT', '/vars/A', { machines: ['m1'] })).json.error).toBe('vault_proof');
    // Narrowing is no Allow.
    expect((await v.call('PUT', '/vars/A', { description: 'd' })).status).toBe(200);
    expect((await v.call('POST', '/vars/A/reveal', { passphrase: PASS })).json).toEqual({ value: 'a' });
    const got = v.ask({ tool: 'get', names: ['A'] });
    const id = await firstRequest(v);
    expect((await v.call('POST', `/requests/${id}`, { answer: 'once' })).json.error).toBe('vault_proof');
    expect((await v.call('POST', `/requests/${id}`, { answer: 'once', passphrase: PASS })).json).toEqual({ ok: true });
    expect((await got).ok).toBe(true);
    // Ending the rule takes the passphrase.
    expect((await v.call('POST', '/guard', { verifyEachAllow: false })).json.error).toBe('wrong_passphrase');
    expect((await v.call('POST', '/guard', { verifyEachAllow: false, passphrase: PASS })).json.guard.verifyEachAllow).toBe(false);
  });
});

describe('time', () => {
  test('an unused vault locks itself, ending every session', async () => {
    const v = await vault({ autoLockMs: 25, lockCheckMs: 5 });
    await v.call('PUT', '/vars/A', { value: 'a' });
    expect((await v.call('GET', '')).json.autoLock).toMatchObject({ after: 0.025, lockAt: expect.any(String) });
    await waitFor('locked', () => v.t.audit.text().includes('"reason":"idle"'), 2000);
    expect((await v.call('GET', '', undefined, { token: '' })).json.status.locked).toBe(true);
    expect((await v.call('POST', '/vars/A/reveal')).json.error).toBe('vault_session');
  });

  test('sessions count sleep (the wall clock) and never a clock set back (the monotonic one)', async () => {
    let wall = Date.parse('2026-11-20T10:00:00Z');
    let mono = 0;
    const v = await vault({ store: { kdf: FAST, now: () => new Date(wall) }, mono: () => mono });
    wall += 29 * 60_000;
    expect((await v.call('GET', '')).json.session).toBe(true);
    wall -= 3600_000; // set back: the monotonic clock still counts
    mono += 31 * 60_000;
    expect((await v.call('GET', '')).json.session).toBe(false);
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
    await v.call('PUT', '/vars/A', { value: 'a', machines: ['m1'] });
    const locked = async () => (await v.call('GET', '', undefined, { token: '' })).json.status.locked as boolean;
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
    v.token = (await v.call('POST', '/session', { passphrase: PASS })).json.session;
    prev = idleLocks();
    awake(MIN);
    wall += 10 * MIN;
    expect(await lockedSoon(prev)).toBe(true);

    // The wall clock set back two days, the monotonic one on by its time.
    v.token = (await v.call('POST', '/session', { passphrase: PASS })).json.session;
    wall -= 48 * 3600_000;
    await waitChecks();
    expect(await locked()).toBe(false);
    prev = idleLocks();
    awake(10 * MIN);
    expect(await lockedSoon(prev)).toBe(true);
  });

  // The time is a setting, which programs change without the gate: a
  // change shortens the time of an unlocked vault but never lengthens it,
  // and a longer one counts from the next unlock with the passphrase. An
  // unlock by an authenticator gets at most the time sealed with the
  // passphrase's window, whatever the setting says then or after. No page
  // sets a time of its own.
  test("the automatic lock follows the setting: a change shortens an unlock, never lengthens it; an authenticator's unlock is capped by the time sealed with the window", async () => {
    const v = await vault({ autoLockMs: 30 * MIN });
    const o = v.opts;
    const after = async () => (await v.call('GET', '')).json.autoLock.after * 1000;
    const withPassphrase = async () => {
      await v.call('POST', '/lock');
      v.token = (await v.call('POST', '/session', { passphrase: PASS })).json.session;
    };
    expect((await v.call('POST', '/autolock', { minutes: 0, passphrase: PASS })).status).toBe(404);

    await withPassphrase();
    expect(await after()).toBe(30 * MIN);
    for (const [set, want] of [
      [0, 30 * MIN], // never, set while unlocked
      [600 * MIN, 30 * MIN],
      [5 * MIN, 5 * MIN],
    ]) {
      o.autoLockMs = set;
      expect([set, await after()]).toEqual([set, want]);
    }
    o.autoLockMs = 0;
    await withPassphrase();
    expect(await after()).toBe(0);

    // The window seals 30 minutes, at the unlock and again with the
    // passphrase that adds the credential.
    o.autoLockMs = 30 * MIN;
    await withPassphrase();
    const c = await addCredential(v);
    const byPRF = async () => {
      await v.call('POST', '/lock');
      const u = await unlockByPRF(v, c);
      expect(u.json).toMatchObject({ proof: true, status: { locked: false } });
      v.token = u.json.session;
    };
    o.autoLockMs = 0;
    await byPRF();
    expect(await after()).toBe(30 * MIN); // never, set before the unlock
    o.autoLockMs = 600 * MIN;
    expect(await after()).toBe(30 * MIN);
    o.autoLockMs = 10 * MIN;
    expect(await after()).toBe(10 * MIN);
    await byPRF();
    expect(await after()).toBe(10 * MIN); // shorter at the unlock
    // Sealed never: the setting's time.
    o.autoLockMs = 0;
    await withPassphrase();
    o.autoLockMs = 15 * MIN;
    await byPRF();
    expect(await after()).toBe(15 * MIN);
  });
});

describe('export and import', () => {
  test('a file the hub seals carries values to another vault, its machines mapped by target', async () => {
    const v = await vault();
    await v.call('PUT', '/vars/A', { value: 'a', machines: ['m1', 'gone'] });
    await v.call('PUT', '/vars/B', { value: 'b', injectOnly: true, machines: ['*'] });
    expect((await v.call('POST', '/export', { all: true, passphrase: PASS, filePassphrase: 'short' })).json.error).toBe(
      'weak_export_passphrase',
    );
    expect(
      (await v.call('POST', '/export', { all: true, passphrase: 'wrong passphrase', filePassphrase: 'file passphrase' })).json.error,
    ).toBe('wrong_passphrase');
    const ex = await v.call('POST', '/export', { all: true, passphrase: PASS, filePassphrase: 'file passphrase' });
    expect(ex.status).toBe(200);
    const file = JSON.stringify(ex.json);
    expect(file).not.toContain('"a"');
    expect((await v.log())[0]).toMatchObject({ tool: 'export', names: ['A', 'B'], result: 'exported' });

    const w = await vault();
    await w.call('PUT', '/vars/A', { value: 'old' });
    expect((await w.call('POST', '/import/preview', { file, passphrase: 'wrong passphrase' })).json.error).toBe('file_passphrase');
    const pre = await w.call('POST', '/import/preview', { file, passphrase: 'file passphrase' });
    expect(pre.json.variables).toEqual([
      { name: 'A', description: '', injectOnly: false, machines: ['m1'], unknown: ['gone'], exists: true },
      { name: 'B', description: '', injectOnly: true, machines: ['*'], exists: false },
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

  // An id alone need not name the same machine on another hub: an ssh
  // machine maps only when the file names it with the kind and target of
  // this hub's machine of that id, so the file's devbox does not let this
  // hub's devbox, another host, read without asking; a file written
  // before targets were recorded maps none.
  test('an import maps an ssh machine of another target to none, and a file without targets maps none', async () => {
    const FILE = 'file passphrase';
    const v = await vault({}, true, [sshSpec('devbox', 'devbox', 'devbox'), sshSpec('m1', 'me@gpu', 'gpu')]);
    await v.call('PUT', '/vars/A', { value: 'v', machines: ['devbox', 'm1'] });
    const file = JSON.stringify((await v.call('POST', '/export', { all: true, passphrase: PASS, filePassphrase: FILE })).json);
    const e = await openExport(Buffer.from(file), FILE);
    expect(e.machines).toEqual([
      { id: 'devbox', label: 'devbox', kind: 'ssh', target: 'devbox' },
      { id: 'm1', label: 'gpu', kind: 'ssh', target: 'me@gpu' },
    ]);
    const untargeted = (await sealExport({ ...e, machines: e.machines.map(({ id, label }) => ({ id, label })) }, FILE, FAST)).toString();

    const w = await vault({}, true, [sshSpec('devbox', 'me@elsewhere', 'devbox'), sshSpec('m1', 'me@gpu', 'gpu')]);
    const preview = async (f: string) => (await w.call('POST', '/import/preview', { file: f, passphrase: FILE })).json.variables[0];
    expect(await preview(file)).toMatchObject({ machines: ['m1'], unknown: ['devbox'] });
    expect(await preview(untargeted)).toMatchObject({ machines: [], unknown: ['devbox', 'm1'] });
    const imp = await w.call('POST', '/import', { file, passphrase: FILE, choices: [{ i: 0, action: 'import' }] });
    expect(imp.json).toEqual({ imported: ['A'] });
    expect((await w.call('GET', '')).json.variables).toMatchObject([{ name: 'A', machines: ['m1'] }]);
  });
});

describe('groups, presets and workspace env injection routes', () => {
  test('CRUD routes, session gate, verifyEachAllow widening, and no secret values in audit', async () => {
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

    // Without a session, mutations are refused.
    expect((await v.call('POST', '/groups', { name: 'NoAuth' }, { token: '' })).status).toBe(401);
    expect((await v.call('POST', '/presets', { name: 'NoAuth' }, { token: '' })).status).toBe(401);
    expect((await v.call('PUT', '/workspaces/m1/ws-1', { presets: [] }, { token: '' })).status).toBe(401);

    // verifyEachAllow guards widening of workspace links, linked presets, and group moves into linked presets.
    expect((await v.call('POST', '/guard', { verifyEachAllow: true })).status).toBe(200);
    await v.call('PUT', '/vars/THIRD_KEY', { value: 'super-secret-third' });
    expect((await v.call('PUT', '/workspaces/m1/ws-2', { presets: [pid] })).json.error).toBe('vault_proof');
    expect((await v.call('PUT', '/workspaces/m1/ws-2', { presets: [pid], passphrase: PASS })).status).toBe(200);
    expect((await v.call('PUT', `/presets/${pid}`, { variables: ['OTHER_KEY', 'THIRD_KEY'] })).json.error).toBe('vault_proof');
    expect((await v.call('PUT', `/presets/${pid}`, { variables: ['OTHER_KEY', 'THIRD_KEY'], passphrase: PASS })).status).toBe(200);
    expect((await v.call('POST', '/groups/assign', { names: ['THIRD_KEY'], group: gid })).json.error).toBe('vault_proof');
    expect((await v.call('POST', '/groups/assign', { names: ['THIRD_KEY'], group: gid, passphrase: PASS })).status).toBe(200);
    // Creating a new variable directly into a linked group needs passphrase (not POST /proof, which 404s for non-existent vars).
    expect((await v.call('PUT', '/vars/FOURTH_KEY', { value: 'super-secret-fourth', group: gid })).json.error).toBe('vault_proof');
    expect((await v.call('PUT', '/vars/FOURTH_KEY', { value: 'super-secret-fourth', group: gid, passphrase: PASS })).status).toBe(200);
    // Deleting a variable referenced by a linked preset, then renaming an unlinked variable
    // or creating a new variable with that referenced name, also requires fresh verification.
    expect((await v.call('DELETE', '/vars/OTHER_KEY')).status).toBe(200);
    expect((await v.call('PUT', '/vars/UNLINKED_KEY', { value: 'super-secret-unlinked' })).status).toBe(200);
    expect((await v.call('PUT', '/vars/UNLINKED_KEY', { to: 'OTHER_KEY' })).json.error).toBe('vault_proof');
    expect((await v.call('PUT', '/vars/UNLINKED_KEY', { to: 'OTHER_KEY', passphrase: PASS })).status).toBe(200);
    expect((await v.call('DELETE', '/vars/OTHER_KEY')).status).toBe(200);
    expect((await v.call('PUT', '/vars/OTHER_KEY', { value: 'super-secret-recreated' })).json.error).toBe('vault_proof');
    expect((await v.call('PUT', '/vars/OTHER_KEY', { value: 'super-secret-recreated', passphrase: PASS })).status).toBe(200);
    // Narrowing / unlinking requires no extra passphrase.
    expect((await v.call('PUT', '/workspaces/m1/ws-2', { presets: [] })).status).toBe(200);

    // Rename & delete group/preset routes.
    expect((await v.call('PUT', `/groups/${gid}`, { name: 'AI' })).json.name).toBe('AI');
    expect((await v.call('DELETE', `/groups/${gid}`)).status).toBe(200);
    expect((await v.call('DELETE', `/presets/${pid}`)).status).toBe(200);
    expect((await v.call('GET', '')).json.workspaceLinks).toEqual([]);

    // Audit log never leaks secret values.
    expect(v.t.audit.text()).not.toContain('super-secret');
  });

  test('concurrent modifications cannot bypass verifyEachAllow across presets, links, groups, vars or guard', async () => {
    let hook: ((op: string) => void | Promise<void>) | undefined;
    const v = await vault({ store: { beforeLock: (op) => hook?.(op) } });

    const gid = (await v.call('POST', '/groups', { name: 'Backend' })).json.id as string;
    await v.call('PUT', '/vars/SAFE_KEY', { value: 'safe-1' });
    await v.call('PUT', '/vars/RACE_SECRET', { value: 'race-secret-val' });
    await v.call('PUT', '/vars/GROUP_MEMBER', { value: 'member-val', group: gid });
    const pid = (await v.call('POST', '/presets', { name: 'Prod', variables: ['SAFE_KEY'] })).json.id as string;
    expect((await v.call('POST', '/guard', { verifyEachAllow: true })).status).toBe(200);

    // 1. Unverified preset widening racing with a verified workspace link:
    // preset is unlinked when PUT /presets/:id enters the route, then linked before #mu.
    hook = async (op) => {
      if (op !== 'updatePreset') return;
      hook = undefined;
      expect((await v.call('PUT', '/workspaces/m1/ws-race', { presets: [pid], passphrase: PASS })).status).toBe(200);
    };
    const presetRace = await v.call('PUT', `/presets/${pid}`, { variables: ['SAFE_KEY', 'RACE_SECRET'] });
    expect([presetRace.status, presetRace.json.error]).toEqual([401, 'vault_proof']);
    expect((await v.call('GET', '')).json.presets.find((p: any) => p.id === pid).variables).toEqual(['SAFE_KEY']);

    // 2. Unverified workspace link racing with concurrent unlink:
    // ws-race is linked when unverified PUT /workspaces enters the route, then unlinked before #mu.
    hook = async (op) => {
      if (op !== 'setWorkspacePresets') return;
      hook = undefined;
      expect((await v.call('PUT', '/workspaces/m1/ws-race', { presets: [] })).status).toBe(200);
    };
    const relinkRace = await v.call('PUT', '/workspaces/m1/ws-race', { presets: [pid] });
    expect([relinkRace.status, relinkRace.json.error]).toEqual([401, 'vault_proof']);
    expect((await v.call('GET', '')).json.workspaceLinks).toEqual([]);

    // Re-link ws-race with passphrase for group & variable races.
    expect((await v.call('PUT', '/workspaces/m1/ws-race', { presets: [pid], passphrase: PASS })).status).toBe(200);

    // 3. Unverified group assignment racing with linking that group into the active preset.
    hook = async (op) => {
      if (op !== 'assignGroup') return;
      hook = undefined;
      expect((await v.call('PUT', `/presets/${pid}`, { variables: ['SAFE_KEY'], groups: [gid], passphrase: PASS })).status).toBe(200);
    };
    const assignRace = await v.call('POST', '/groups/assign', { names: ['RACE_SECRET'], group: gid });
    expect([assignRace.status, assignRace.json.error]).toEqual([401, 'vault_proof']);
    expect((await v.call('GET', '')).json.variables.find((x: any) => x.name === 'RACE_SECRET').group).toBeUndefined();

    // 4. Unverified no-op group assignment racing with concurrent removal from the linked group.
    hook = async (op) => {
      if (op !== 'assignGroup') return;
      hook = undefined;
      expect((await v.call('POST', '/groups/assign', { names: ['GROUP_MEMBER'], group: '' })).status).toBe(200);
    };
    const reassignRace = await v.call('POST', '/groups/assign', { names: ['GROUP_MEMBER'], group: gid });
    expect([reassignRace.status, reassignRace.json.error]).toEqual([401, 'vault_proof']);
    expect((await v.call('GET', '')).json.variables.find((x: any) => x.name === 'GROUP_MEMBER').group).toBeUndefined();

    // 5. Unverified PUT /vars/CREATED_LATE { machines: ['m1'] } (started before CREATED_LATE existed)
    // racing with creation of CREATED_LATE (machines: []).
    hook = async (op) => {
      if (op !== 'set') return;
      hook = undefined;
      expect((await v.call('PUT', '/vars/CREATED_LATE', { value: 'late-secret', machines: [] })).status).toBe(200);
    };
    const createWidenRace = await v.call('PUT', '/vars/CREATED_LATE', { machines: ['m1'] });
    expect([createWidenRace.status, createWidenRace.json.error]).toEqual([401, 'vault_proof']);
    expect((await v.call('GET', '')).json.variables.find((x: any) => x.name === 'CREATED_LATE').machines).toEqual([]);

    // 6. Unverified reveal and MCP request approval racing with enabling verifyEachAllow.
    expect((await v.call('POST', '/guard', { verifyEachAllow: false, passphrase: PASS })).status).toBe(200);
    hook = async (op) => {
      if (op !== 'value') return;
      hook = undefined;
      expect((await v.call('POST', '/guard', { verifyEachAllow: true })).status).toBe(200);
    };
    const revealRace = await v.call('POST', '/vars/RACE_SECRET/reveal');
    expect([revealRace.status, revealRace.json.error]).toEqual([401, 'vault_proof']);

    expect((await v.call('POST', '/guard', { verifyEachAllow: false, passphrase: PASS })).status).toBe(200);
    const pendingAsk = v.ask({ tool: 'get', names: ['RACE_SECRET'] });
    const reqId = await firstRequest(v);
    hook = async (op) => {
      if (op !== 'authorizeAllow') return;
      hook = undefined;
      expect((await v.call('POST', '/guard', { verifyEachAllow: true })).status).toBe(200);
    };
    const allowRace = await v.call('POST', `/requests/${reqId}`, { answer: 'always' });
    expect([allowRace.status, allowRace.json.error]).toEqual([401, 'vault_proof']);
    expect((await v.call('POST', `/requests/${reqId}`, { answer: 'deny' })).status).toBe(200);
    expect((await pendingAsk).ok).toBe(false);

    // 7. Parallel Promise.all burst: unlinking + unverified preset widening + unverified group assign.
    hook = undefined;
    const p2 = (await v.call('POST', '/presets', { name: 'Burst', variables: ['SAFE_KEY'] })).json.id as string;
    const [rLink, rEdit] = await Promise.all([
      v.call('PUT', '/workspaces/m1/ws-burst', { presets: [p2], passphrase: PASS }),
      v.call('PUT', `/presets/${p2}`, { variables: ['SAFE_KEY', 'RACE_SECRET'] }),
    ]);
    expect(rLink.status).toBe(200);
    // Either rEdit ran before p2 was linked (so rLink's passphrase authorized linking p2 as-is),
    // or rLink acquired #mu first and rEdit was rejected with 401 vault_proof while Argon2id ran!
    if (rEdit.status !== 200) expect(rEdit.json.error).toBe('vault_proof');
  });

  test('workspaceEnv: injects when unlocked, records access log, refuses when locked, disabled, or log fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vault-ws-'));
    dirs.push(dir);
    const feat = vaultFeature({ path: join(dir, 'vault.json'), store: { kdf: FAST }, changedEveryMs: 1 });
    const t = testHub({
      features: [feat],
      machines: testMachines([sshSpec('m1', 'm1', 'gpu')]),
      settings: { 'plugins.vault.enabled': true },
      guard: { allowedOrigins: [ORIGIN] },
    });
    const call = async (method: string, path: string, body?: unknown, token?: string) => {
      const r = await t.request(method, `/api/p/vault${path}`, {
        host: HOST,
        origin: ORIGIN,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...(token ? { headers: { 'X-Vault-Session': token } } : {}),
      });
      return { status: r.status, json: (await r.json().catch(() => ({}))) as any };
    };
    const tok = (await call('POST', '/passphrase', { passphrase: PASS })).json.session as string;
    await call('PUT', '/vars/API_KEY', { value: 'val-1' }, tok);
    await call('PUT', '/vars/GONE_VAR', { value: 'val-2' }, tok);
    const pid = (await call('POST', '/presets', { name: 'Work', variables: ['API_KEY', 'GONE_VAR'] }, tok)).json.id as string;
    await call('PUT', '/workspaces/m1/ws-1', { presets: [pid] }, tok);
    await call('DELETE', '/vars/GONE_VAR', undefined, tok);

    // Unlocked: resolves values and durably records Result.Injected in access log.
    const ok = await feat.workspaceEnv('m1', 'ws-1', 'terminal');
    expect(ok).toEqual({
      env: { API_KEY: 'val-1' },
      names: ['API_KEY'],
      presets: [pid],
      missing: ['GONE_VAR'],
      locked: false,
    });
    const log = (await call('GET', '/log', undefined, tok)).json.log as any[];
    expect(log[0]).toMatchObject({ m: 'm1', tool: 'terminal', names: ['API_KEY'], result: 'injected' });

    // Locked: returns locked=true and empty env, records vault_locked.
    await call('POST', '/lock', undefined, tok);
    const locked = await feat.workspaceEnv('m1', 'ws-1', 'chat');
    expect(locked).toEqual({ env: {}, names: [], presets: [pid], missing: [], locked: true });

    // Unlock again, then disable the vault plugin: refuses injection.
    const tok2 = (await call('POST', '/session', { passphrase: PASS })).json.session as string;
    t.settings['plugins.vault.enabled'] = false;
    expect(await feat.workspaceEnv('m1', 'ws-1', 'terminal')).toEqual({
      env: {},
      names: [],
      presets: [],
      missing: [],
      locked: false,
    });
    t.settings['plugins.vault.enabled'] = true;
    const log2 = (await call('GET', '/log', undefined, tok2)).json.log as any[];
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
  const macWith = (key: string, nonce: string, p: { for: string; request?: string; answer?: string }) =>
    createHmac('sha256', key)
      .update(`vault-proof\n${nonce}\n${p.for}\n${p.request ?? ''}\n${p.answer ?? ''}`)
      .digest('hex');

  const relayWith = (key: string, ad: string, plain: object) => {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', relayKey(key), iv).setAAD(Buffer.from(ad));
    const ct = Buffer.concat([c.update(JSON.stringify(plain)), c.final()]);
    return Buffer.concat([iv, ct, c.getAuthTag()]).toString('base64url');
  };

  test('accepts proof and relay under paired session verifyKey, rejects wrong purpose, wrong session key, and non-paired browser', async () => {
    // Headless remote hub: no built-in desktop launch verifyKey.
    const v = await vault({ verifyKey: '' });
    const sessionKeyA = deriveSessionVerifyKey(new Uint8Array(Buffer.alloc(32, 0xaa)));
    const sessionKeyB = deriveSessionVerifyKey(new Uint8Array(Buffer.alloc(32, 0xbb)));

    const callAs = async (
      method: string,
      path: string,
      body: unknown,
      peer: { deviceId?: string; verifyKey?: string; deviceClass?: 'desktop' | 'mobile'; user?: string },
      token = v.token,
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
            'X-Vault-Session': token,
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

    // Add a variable and enable strict mode.
    expect((await callAs('PUT', '/vars/TOKEN', { value: 's3cr3t', machines: ['m1'] }, sessA)).status).toBe(200);
    expect((await callAs('POST', '/guard', { verifyEachAllow: true }, sessA)).status).toBe(200);

    expect((await callAs('GET', '', undefined, mobile)).status).toBe(200);

    // 2. Enroll desktop authenticator + Secure Enclave unlock entry over remote session A.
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

    // 3. Reveal proof: wrong purpose & wrong session key rejected; valid sessionKeyA proof accepted.
    const badPurposeP = await callAs('POST', '/proof', { for: 'reveal', request: 'TOKEN' }, sessA);
    const badPurposeRes = await callAs(
      'POST',
      '/vars/TOKEN/reveal',
      { proof: { nonce: badPurposeP.json.nonce, mac: macWith(sessionKeyA, badPurposeP.json.nonce, { for: 'session' }) } },
      sessA,
    );
    expect(badPurposeRes.status).toBe(401);
    expect(badPurposeRes.json.error).toBe('vault_proof');

    const wrongKeyP = await callAs('POST', '/proof', { for: 'reveal', request: 'TOKEN' }, sessA);
    const wrongKeyRes = await callAs(
      'POST',
      '/vars/TOKEN/reveal',
      { proof: { nonce: wrongKeyP.json.nonce, mac: macWith(sessionKeyB, wrongKeyP.json.nonce, { for: 'reveal', request: 'TOKEN' }) } },
      sessA,
    );
    expect(wrongKeyRes.status).toBe(401);
    expect(wrongKeyRes.json.error).toBe('vault_proof');

    const crossSessP = await callAs('POST', '/proof', { for: 'reveal', request: 'TOKEN' }, sessA);
    const crossSessRes = await callAs(
      'POST',
      '/vars/TOKEN/reveal',
      { proof: { nonce: crossSessP.json.nonce, mac: macWith(sessionKeyB, crossSessP.json.nonce, { for: 'reveal', request: 'TOKEN' }) } },
      sessB,
    );
    expect(crossSessRes.status).toBe(401);

    // Browser-issued nonce (sessionKey === undefined) MUST fail closed for paired hublink desktop sessions.
    const browserRevealP = await callAs('POST', '/proof', { for: 'reveal', request: 'TOKEN' }, browser);
    expect(browserRevealP.status).toBe(200);
    expect((await callAs('GET', `/proof/${browserRevealP.json.nonce}`, undefined, sessA)).status).toBe(404);
    const hijackBrowserRes = await callAs(
      'POST',
      '/vars/TOKEN/reveal',
      {
        proof: {
          nonce: browserRevealP.json.nonce,
          mac: macWith(sessionKeyA, browserRevealP.json.nonce, { for: 'reveal', request: 'TOKEN' }),
        },
      },
      sessA,
    );
    expect(hijackBrowserRes.status).toBe(401);
    expect(hijackBrowserRes.json.error).toBe('vault_proof');

    const okRevealP = await callAs('POST', '/proof', { for: 'reveal', request: 'TOKEN' }, sessA);
    const okReveal = await callAs(
      'POST',
      '/vars/TOKEN/reveal',
      { proof: { nonce: okRevealP.json.nonce, mac: macWith(sessionKeyA, okRevealP.json.nonce, { for: 'reveal', request: 'TOKEN' }) } },
      sessA,
    );
    expect(okReveal.status).toBe(200);
    expect(okReveal.json.value).toBe('s3cr3t');

    // 4. Lock vault and unlock via remote relay under sessionKeyA (rejecting sessionKeyB relay).
    expect((await callAs('POST', '/lock', {}, sessA)).status).toBe(200);

    // Browser gets desktop=false on locked proof request, and its nonce cannot be peeked or used by sessA.
    const brUnlockP = await callAs('POST', '/proof', { for: 'session' }, browser, '');
    expect(brUnlockP.status).toBe(200);
    expect(brUnlockP.json.desktop).toBe(false);
    expect((await callAs('GET', `/proof/${brUnlockP.json.nonce}`, undefined, sessA, '')).status).toBe(404);

    const unlockP1 = await callAs('POST', '/proof', { for: 'session' }, sessA, '');
    expect(unlockP1.status).toBe(200);
    expect(unlockP1.json.desktop).toBe(true);
    const peekUnlock = await callAs('GET', `/proof/${unlockP1.json.nonce}`, undefined, sessA, '');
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
    const badUnlock = await callAs(
      'POST',
      '/session',
      { unlock: { nonce: unlockP1.json.nonce, id: entry.id, relay: badRelay } },
      sessA,
      '',
    );
    expect(badUnlock.status).toBe(401);
    expect(badUnlock.json.error).toBe('vault_proof');

    // Relay sealed under wrong purpose (register instead of session) is rejected.
    const unlockP2 = await callAs('POST', '/proof', { for: 'session' }, sessA, '');
    const wrongAdRelay = relayWith(sessionKeyA, `vault-relay\nregister\n${unlockP2.json.nonce}\n${entry.id}`, {
      z,
      shellSecret: enc.shellSecret,
    });
    const badUnlock2 = await callAs(
      'POST',
      '/session',
      { unlock: { nonce: unlockP2.json.nonce, id: entry.id, relay: wrongAdRelay } },
      sessA,
      '',
    );
    expect(badUnlock2.status).toBe(401);

    // Valid relay under sessionKeyA unlocks the remote vault!
    const unlockP3 = await callAs('POST', '/proof', { for: 'session' }, sessA, '');
    const goodRelay = relayWith(sessionKeyA, `vault-relay\nsession\n${unlockP3.json.nonce}\n${entry.id}`, {
      z,
      shellSecret: enc.shellSecret,
    });
    const okUnlock = await callAs(
      'POST',
      '/session',
      { unlock: { nonce: unlockP3.json.nonce, id: entry.id, relay: goodRelay } },
      sessA,
      '',
    );
    expect(okUnlock.status).toBe(200);
    expect(okUnlock.json.proof).toBe(true);
    expect(okUnlock.json.status.locked).toBe(false);
  });
});

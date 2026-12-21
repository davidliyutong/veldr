import { afterAll, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createECDH, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO_ROOT } from '../../../../backend/shared/lib/repo.ts';
import { hooks } from '../../../../backend/shared/host/userfile.ts';
import { deriveSessionVerifyKey, SESSION_VERIFY_KEY_INFO } from '../../../../backend/shared/proto/hublink/verify.ts';
import { b64, derive, htmlSafeJSON, seal, unb64 } from '../crypto.ts';
import { desktopOf, proofMessage, relayKey } from '../desktop.ts';
import { openExport, sealExport } from '../exportfile.ts';
import { KIND_DESKTOP, KIND_WEBAUTHN, Store, type Window } from '../store.ts';
import { enclaveKEK, helloKEK, helloKeyName, MAX_DESKTOP_UNLOCKS, prfKEK, type UnlockEntry } from '../unlock.ts';

const dirs: string[] = [];
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), 'tw-vault-'));
  dirs.push(d);
  return d;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const u = (s: string) => Buffer.from(s, 'base64url');
const testdata = join(import.meta.dir, '..', '..', 'tests', 'fixtures', 'testdata');
const about = JSON.parse(readFileSync(join(testdata, 'vault-v3.about.json'), 'utf8'));
const FAST = { time: 1, memory: 8 << 10, threads: 1 };
const WINDOW: Window = { days: 14, autoLockMs: 3600_000 };

/** The vault of format 3 (testdata), in a temporary directory, at the
 * time it was made plus ms. */
function savedVault(ms = 0): Store {
  return savedVaultWithPath(ms).s;
}

function savedVaultWithPath(ms = 0): { s: Store; path: string } {
  const path = join(temp(), 'vault.json');
  copyFileSync(join(testdata, 'vault-v3.json'), path);
  const now = Date.parse(about.now) + ms;
  return { s: Store.open(path, { kdf: FAST, now: () => new Date(now) }), path };
}

describe('vectors', () => {
  const v = JSON.parse(readFileSync(join(REPO_ROOT, 'spec/vectors/vault-unlock/kek.json'), 'utf8'));
  test('KEKs', () => {
    const e = v.enclave;
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(u(e.sePriv));
    expect(ecdh.computeSecret(u(e.ephPub)).equals(u(e.z))).toBe(true);
    expect(enclaveKEK(u(e.z), u(e.shellSecret), u(e.ephPub), u(e.sePub)).equals(u(e.kek))).toBe(true);
    expect(helloKEK(u(v.hello.signature), u(v.hello.shellSecret), u(v.hello.challenge)).equals(u(v.hello.kek))).toBe(true);
    expect(prfKEK(u(v.prf.output), u(v.prf.salt)).equals(u(v.prf.kek))).toBe(true);
  });

  test('relays', () => {
    const r = JSON.parse(readFileSync(join(REPO_ROOT, 'spec/vectors/vault-unlock/relay.json'), 'utf8'));
    expect(relayKey(r.verifyKey).equals(u(r.relayKey))).toBe(true);
    const d = desktopOf(r.verifyKey)!;
    for (const x of r.relays) {
      expect(d.relay(x.ad, u(x.relay))?.toString()).toBe(x.plaintext);
      expect(d.relay(x.ad + 'x', u(x.relay))).toBeNull();
    }
    expect(desktopOf('')).toBeUndefined();

    // Session-derived verify key vectors for remote hublink sessions (PLAN.md §6.8).
    const s = r.sessionDerived;
    expect(s.verifyKeyInfo).toBe(SESSION_VERIFY_KEY_INFO);
    const derived = deriveSessionVerifyKey(new Uint8Array(Buffer.from(s.handshakeHashHex, 'hex')));
    expect(derived).toBe(s.verifyKey);
    expect(relayKey(derived).equals(u(s.relayKey))).toBe(true);
    const sd = desktopOf(derived)!;
    const other = desktopOf(r.verifyKey)!;
    for (const p of s.proofs) {
      const msg = proofMessage(p.nonce, p.purpose);
      expect(msg.toString('utf8')).toBe(p.message);
      const mac = Buffer.from(p.mac, 'hex');
      expect(sd.proof(msg, mac)).toBe(true);
      // Reject wrong purpose and wrong session key.
      expect(sd.proof(proofMessage(p.nonce, { for: p.purpose.for === 'session' ? 'register' : 'session' }), mac)).toBe(false);
      expect(other.proof(msg, mac)).toBe(false);
    }
    for (const x of s.relays) {
      expect(sd.relay(x.ad, u(x.relay))?.toString()).toBe(x.plaintext);
      expect(sd.relay(x.ad + 'x', u(x.relay))).toBeNull();
      expect(other.relay(x.ad, u(x.relay))).toBeNull();
    }
  });
});

describe('files an earlier release wrote', () => {
  test('the passphrase opens them: Argon2id, legacy v3 values, guard, and untouched legacy ciphertexts survive writes', async () => {
    const { s, path } = savedVaultWithPath();
    expect(s.status()).toEqual({ mode: 'passphrase', locked: true, passphraseSet: '2026-11-20T10:00:00.123456789Z' });
    await expect(s.value('GITHUB_TOKEN')).rejects.toMatchObject({ code: 'vault_locked' });
    await expect(s.unlock('wrong passphrase', WINDOW)).rejects.toMatchObject({ code: 'wrong_passphrase', status: 403 });
    await s.unlock(about.passphrase, WINDOW);
    for (const [n, v] of Object.entries(about.values)) expect(await s.value(n)).toBe(v as string);
    const g = await s.guard();
    expect(g.authenticators?.map((a) => a.kind)).toEqual(['webauthn', 'desktop']);
    expect(s.unlockEntries().map((e) => e.kind)).toEqual(['prf', 'enclave']);

    // Adding another variable and saving to disk must NOT invalidate untouched legacy ciphertexts.
    await s.set('NEW_VAR', { value: 'fresh-value' });
    const afterAdd = JSON.parse(readFileSync(path, 'utf8'));
    const rawNew = afterAdd.entries.find((e: { name: string }) => e.name === 'NEW_VAR');
    const rawGithub = afterAdd.entries.find((e: { name: string }) => e.name === 'GITHUB_TOKEN');
    const rawOpenai = afterAdd.entries.find((e: { name: string }) => e.name === 'OPENAI_KEY');
    expect(rawNew.machines).toBeUndefined();
    expect(rawNew.injectOnly).toBeUndefined();
    expect(rawGithub.machines).toEqual(['m1', 'local']);
    expect(rawOpenai.machines).toEqual(['*']);
    expect(rawOpenai.injectOnly).toBe(true);

    // Reopen from disk: all legacy entries and the new entry decrypt cleanly.
    const reopened = Store.open(path, { kdf: FAST, now: () => new Date(Date.parse(about.now)) });
    await reopened.unlock(about.passphrase, WINDOW);
    for (const [n, v] of Object.entries(about.values)) expect(await reopened.value(n)).toBe(v as string);
    expect(await reopened.value('NEW_VAR')).toBe('fresh-value');

    // Editing a legacy entry re-seals it under the clean AD and drops its legacy fields.
    await reopened.set('OPENAI_KEY', { description: 'updated' });
    const afterEdit = JSON.parse(readFileSync(path, 'utf8'));
    const editedOpenai = afterEdit.entries.find((e: { name: string }) => e.name === 'OPENAI_KEY');
    expect(editedOpenai.machines).toBeUndefined();
    expect(editedOpenai.injectOnly).toBeUndefined();
    expect(await reopened.value('OPENAI_KEY')).toBe(about.values.OPENAI_KEY);

    // Rekeying (changePassphrase) re-seals all remaining legacy entries under the clean AD.
    await reopened.changePassphrase(about.passphrase, 'new passphrase 2', WINDOW);
    const afterRekey = JSON.parse(readFileSync(path, 'utf8'));
    for (const entry of afterRekey.entries) {
      expect(entry.machines).toBeUndefined();
      expect(entry.injectOnly).toBeUndefined();
    }
    const finalStore = Store.open(path, { kdf: FAST, now: () => new Date(Date.parse(about.now)) });
    await finalStore.unlock('new passphrase 2', WINDOW);
    for (const [n, v] of Object.entries(about.values)) expect(await finalStore.value(n)).toBe(v as string);
    expect(await finalStore.value('NEW_VAR')).toBe('fresh-value');
  });

  test('synthesized pre-change v3 ciphertexts (injectOnly true and false, with or without field) decrypt and survive disk writes', async () => {
    const path = join(temp(), 'vault.json');
    const s = Store.open(path, { kdf: FAST });
    await s.setPassphrase(PASS, WINDOW);
    await s.set('CLEAN', { value: 'clean-v' });
    await s.lock();

    // Synthesize pre-change v3 ciphertexts using the exact old AD format:
    // htmlSafeJSON({ v: 3, name, machines: sortByUTF8(machines), injectOnly }).
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    const key = await derive(PASS, raw.kdf, false);
    const oldAd = (name: string, machines: string[], injectOnly: boolean) =>
      htmlSafeJSON({ v: 3, name, machines: [...machines].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))), injectOnly });
    const now = new Date().toISOString();
    raw.entries.push(
      {
        name: 'LEGACY_TRUE',
        description: '',
        machines: ['m2', 'm1'],
        injectOnly: true,
        value: await seal(key, Buffer.from('secret-true'), oldAd('LEGACY_TRUE', ['m2', 'm1'], true)),
        created: now,
        updated: now,
      },
      {
        name: 'LEGACY_TRUE_NO_FIELD',
        description: '',
        machines: ['*'],
        // injectOnly omitted on disk, but ciphertext was sealed with injectOnly: true
        value: await seal(key, Buffer.from('secret-true-omitted'), oldAd('LEGACY_TRUE_NO_FIELD', ['*'], true)),
        created: now,
        updated: now,
      },
      {
        name: 'LEGACY_FALSE',
        description: '',
        machines: ['local', 'm1'],
        injectOnly: false,
        value: await seal(key, Buffer.from('secret-false'), oldAd('LEGACY_FALSE', ['local', 'm1'], false)),
        created: now,
        updated: now,
      },
    );
    writeFileSync(path, JSON.stringify(raw));

    const t = Store.open(path, { kdf: FAST });
    await t.unlock(PASS, WINDOW);
    expect(await t.value('CLEAN')).toBe('clean-v');
    expect(await t.value('LEGACY_TRUE')).toBe('secret-true');
    expect(await t.value('LEGACY_TRUE_NO_FIELD')).toBe('secret-true-omitted');
    expect(await t.value('LEGACY_FALSE')).toBe('secret-false');

    // Adding and deleting unrelated variables preserves all legacy ciphertexts across restarts.
    await t.set('ADDED', { value: 'added-v' });
    await t.delete('CLEAN');
    const reopened = Store.open(path, { kdf: FAST });
    await reopened.unlock(PASS, WINDOW);
    expect(await reopened.value('ADDED')).toBe('added-v');
    expect(await reopened.value('LEGACY_TRUE')).toBe('secret-true');
    expect(await reopened.value('LEGACY_TRUE_NO_FIELD')).toBe('secret-true-omitted');
    expect(await reopened.value('LEGACY_FALSE')).toBe('secret-false');
  });

  test('its unlock entries unlock: prf and enclave', async () => {
    const w = about.webauthn;
    const prf = s0();
    const e = prf.unlockEntries().find((x) => x.kind === 'prf')!;
    const win = await prf.unlockWith(e.id, prfKEK(u(w.prfOutput), u(w.prfSalt)), 14);
    expect(win).toEqual({ days: 14, autoLockMs: 30 * 60_000 });
    expect(await prf.value('GITHUB_TOKEN')).toBe('ghp_secret');
    expect((await prf.guard()).authenticators?.[0].lastUsed).toBeDefined();

    const enc = s0();
    const ee = enc.unlockEntries().find((x) => x.kind === 'enclave')!;
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(u(about.enclave.sePriv));
    const z = ecdh.computeSecret(unb64(ee.enclave!.ephPub));
    await expect(enc.unlockWith(ee.id, Buffer.alloc(32, 1), 14)).rejects.toMatchObject({ code: 'vault_proof', why: 'wrap' });
    await enc.unlockWith(ee.id, enclaveKEK(z, u(about.enclave.shellSecret), unb64(ee.enclave!.ephPub), unb64(ee.enclave!.sePub)), 14);
    expect(await enc.value('OPENAI_KEY')).toBe(about.values.OPENAI_KEY);

    function s0() {
      return savedVault(3600_000);
    }
  });

  test("an unlock entry opens only within the passphrase's window", async () => {
    const w = about.webauthn;
    const late = savedVault(15 * 86400_000);
    const e = late.unlockEntries().find((x) => x.kind === 'prf')!;
    await expect(late.unlockWith(e.id, prfKEK(u(w.prfOutput), u(w.prfSalt)), 14)).rejects.toMatchObject({ code: 'passphrase_due' });
    expect(late.status().locked).toBe(true);
    // The setting shortens the window, never lengthens it.
    const short = savedVault(3 * 86400_000);
    await expect(short.unlockWith(e.id, prfKEK(u(w.prfOutput), u(w.prfSalt)), 2)).rejects.toMatchObject({ code: 'passphrase_due' });
    const before = savedVault(-1000);
    await expect(before.unlockWith(e.id, prfKEK(u(w.prfOutput), u(w.prfSalt)), 14)).rejects.toMatchObject({ code: 'passphrase_due' });
    await before.forgetPassphrase();
    expect(before.passphraseDue()).toBeNull();
  });

  test('the export file opens (ignoring legacy machines/injectOnly), and one sealed now opens again', async () => {
    const b = readFileSync(join(testdata, 'export-v1.json'));
    await expect(openExport(b, 'wrong passphrase!!')).rejects.toMatchObject({ code: 'file_passphrase' });
    const e = await openExport(b, about.export.passphrase);
    expect(e.variables.map((v) => [v.name, v.value])).toEqual([
      ['GITHUB_TOKEN', 'ghp_secret'],
      ['OPENAI_KEY', about.values.OPENAI_KEY],
    ]);
    await expect(sealExport(e, 'too short', FAST)).rejects.toMatchObject({ code: 'weak_export_passphrase' });
    const again = await sealExport(e, 'another passphrase', FAST);
    expect((await openExport(again, 'another passphrase')).variables).toEqual(e.variables);
    // Its derivation is bound: changed, the file does not open.
    const f = JSON.parse(again.toString());
    f.kdf.time = 2;
    await expect(openExport(Buffer.from(JSON.stringify(f)), 'another passphrase')).rejects.toMatchObject({ code: 'file_passphrase' });
    f.version = 2;
    await expect(openExport(Buffer.from(JSON.stringify(f)), 'another passphrase')).rejects.toMatchObject({ code: 'file_version' });
    f.version = 1;
    f.kdf.memory = 1;
    await expect(openExport(Buffer.from(JSON.stringify(f)), 'another passphrase')).rejects.toMatchObject({ code: 'bad_file' });
    await expect(openExport(Buffer.from('{}'), 'x')).rejects.toMatchObject({ code: 'bad_file' });
  });
});

describe('the store', () => {
  const fresh = async () => {
    const path = join(temp(), 'vault.json');
    const s = Store.open(path, { kdf: FAST });
    await s.setPassphrase('correct horse', WINDOW);
    return { s, path };
  };

  test('values are bound to their name', async () => {
    const { s, path } = await fresh();
    await s.set('TOKEN', { value: 'v1' });
    await s.set('OTHER', { value: 'v2' });
    const f = JSON.parse(readFileSync(path, 'utf8'));
    [f.entries[1].value, f.entries[0].value] = [f.entries[0].value, f.entries[1].value];
    writeFileSync(path, JSON.stringify(f));
    const t = Store.open(path, { kdf: FAST });
    await t.unlock('correct horse', WINDOW);
    await expect(t.value('TOKEN')).rejects.toMatchObject({ code: 'corrupt' });
    await expect(t.value('OTHER')).rejects.toMatchObject({ code: 'corrupt' });
    // A passphrase change fails on them and leaves the vault as it was.
    await expect(t.changePassphrase('correct horse', 'new passphrase', WINDOW)).rejects.toMatchObject({ code: 'corrupt' });
    await t.lock();
    await t.unlock('correct horse', WINDOW);
  });

  test('a lock forgets the key; a new passphrase seals everything again and ends the unlock entries', async () => {
    const { s, path } = await fresh();
    await s.set('A', { value: 'a', description: 'd' });
    await s.set('A', { to: 'B' });
    expect(s.get('B')).toMatchObject({ name: 'B', description: 'd' });
    await s.lock();
    expect(s.status().locked).toBe(true);
    await expect(s.value('B')).rejects.toMatchObject({ code: 'vault_locked' });
    await expect(s.set('B', { value: 'x' })).rejects.toMatchObject({ code: 'vault_locked' });
    await expect(s.changePassphrase('wrong one!', 'new passphrase', WINDOW)).rejects.toMatchObject({ code: 'wrong_passphrase' });
    await s.updateGuard(() => {}).catch(() => {});
    await s.unlock('correct horse', WINDOW);
    await s.updateGuard((g) => {
      g.authenticators = [
        {
          id: 'w',
          kind: 'webauthn',
          label: '',
          origin: 'http://localhost:1',
          rpId: 'localhost',
          credential: b64(Buffer.from('c')),
          created: 'x',
        },
      ];
    });
    await s.addPRF('w', 'http://localhost:1', 'localhost', Buffer.from('c'), Buffer.alloc(32, 2), Buffer.alloc(32, 3), 'correct horse');
    await expect(
      s.addPRF('w', 'http://localhost:1', 'localhost', Buffer.from('c'), Buffer.alloc(32, 2), Buffer.alloc(32, 3), 'wrong passphrase'),
    ).rejects.toMatchObject({
      code: 'wrong_passphrase',
    });
    expect(s.unlockEntries()).toHaveLength(1);
    await s.changePassphrase('correct horse', 'new passphrase', WINDOW);
    expect(s.unlockEntries()).toHaveLength(0);
    expect(await s.guard()).toEqual({});
    const t = Store.open(path, { kdf: FAST });
    await t.unlock('new passphrase', WINDOW);
    expect(await t.value('B')).toBe('a');
    expect(await s.value('B')).toBe('a');
  });

  test('a passphrase-made entry wraps the key the passphrase gives', async () => {
    const { s, path } = await fresh();
    await s.set('A', { value: 'a' });
    await s.updateGuard((g) => {
      g.authenticators = [
        {
          id: 'w',
          kind: 'webauthn',
          label: '',
          origin: 'http://localhost:1',
          rpId: 'localhost',
          credential: b64(Buffer.from('c')),
          created: 'x',
        },
      ];
    });
    const e = await s.addPRF(
      'w',
      'http://localhost:1',
      'localhost',
      Buffer.from('c'),
      Buffer.alloc(32, 2),
      Buffer.alloc(32, 3),
      'correct horse',
    );
    // The hub's next start opens the file again and unlocks with the entry.
    const t = Store.open(path, { kdf: FAST });
    await t.unlockWith(e.id, prfKEK(Buffer.alloc(32, 3), Buffer.alloc(32, 2)), 14);
    expect(await t.value('A')).toBe('a');
    // An entry whose authenticator left the guard is removed at its use.
    await t.updateGuard((g) => {
      g.authenticators = [];
    });
    expect(t.unlockEntries()).toHaveLength(0);
  });

  test('removed machines drop their workspace links, also while locked', async () => {
    const { s, path } = await fresh();
    await s.set('A', { value: 'a' });
    const p = await s.createPreset({ name: 'P', variables: ['A'] });
    await s.setWorkspacePresets('m1', 'ws1', [p.id]);
    await s.setWorkspacePresets('m2', 'ws2', [p.id]);
    await s.lock();
    expect(await s.forgetMachine('m1')).toBe(true);
    expect(s.listWorkspaceLinks().map((l) => l.machine)).toEqual(['m2']);
    expect(JSON.parse(readFileSync(path, 'utf8')).forgotten).toEqual(['m1']);
    await s.unlock('correct horse', WINDOW);
    expect(JSON.parse(readFileSync(path, 'utf8')).forgotten).toBeUndefined();
    expect(s.listWorkspaceLinks().map((l) => l.machine)).toEqual(['m2']);
    expect((await s.resolveWorkspaceEnv('m2', 'ws2')).env).toEqual({ A: 'a' });
  });

  test('other versions, damaged files and derivations out of bounds do not open', () => {
    const d = temp();
    const at = (content: unknown) => {
      const p = join(d, `v${Math.random()}.json`);
      writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content));
      return p;
    };
    const kdf = { salt: b64(Buffer.alloc(16)), time: 1, memory: 8192, threads: 1 };
    const check = { nonce: 'AAAAAAAAAAAAAAAA', ciphertext: 'AA==' };
    const broken = at('{"ssh": [private-marker]}');
    expect(() => Store.open(broken)).toThrow(expect.objectContaining({ code: 'invalid', message: `${broken}: invalid: malformed JSON` }));
    expect(() => Store.open(at({ version: 2, mode: 'passphrase', kdf, check, entries: [] }))).toThrow(
      expect.objectContaining({ code: 'version' }),
    );
    expect(() => Store.open(at({ version: 3, mode: 'keychain', entries: [] }))).toThrow(expect.objectContaining({ code: 'version' }));
    expect(() => Store.open(at({ version: 3, entries: [{ name: 'A' }] }))).toThrow(expect.objectContaining({ code: 'invalid' }));
    expect(() => Store.open(at({ version: 3, mode: 'passphrase', kdf: { ...kdf, memory: 64 }, check }))).toThrow(
      expect.objectContaining({ code: 'invalid' }),
    );
    // Fields this version does not know are kept.
    const p = at({ version: 1, future: { x: 1 } });
    const s = Store.open(p, { kdf: FAST });
    expect(s.status()).toEqual({ mode: '', locked: false, setup: true });
    return s.setPassphrase('correct horse', WINDOW).then(() => expect(JSON.parse(readFileSync(p, 'utf8')).future).toEqual({ x: 1 }));
  });

  // Each sealed content's additional data is one text that tells it apart:
  // a value's is the JSON of its version and name; the guard, the check and
  // the passphrase's window have their own, so none opens in the place of
  // another or of a value.
  test("additional data is one text per content: values, the guard, the check and the window do not open in each other's place", async () => {
    const f = await withAuthenticators();
    const { s, path } = f;
    await s.set('A', { value: 'x' });
    await s.set('B', { value: 'y' });
    const { e, kek } = await f.prf();
    await s.lock();

    /** A copy of the vault's file changed by edit, opened. */
    const copy = (edit: (raw: any) => void = () => {}) => {
      const raw = JSON.parse(readFileSync(path, 'utf8'));
      const byName = (n: string) => raw.entries.find((x: { name: string }) => x.name === n);
      edit(Object.assign(raw, { A: byName('A'), B: byName('B') }));
      delete raw.A;
      delete raw.B;
      const p = join(temp(), 'vault.json');
      writeFileSync(p, JSON.stringify(raw));
      return Store.open(p, { kdf: FAST });
    };
    const unlocked = async (edit: (raw: any) => void) => {
      const t = copy(edit);
      await t.unlock(PASS, WINDOW);
      return t;
    };
    const corrupt = { code: 'corrupt' };

    // As it was, everything opens.
    const same = copy();
    await same.unlockWith(e.id, Buffer.from(kek), 14);
    expect([await same.value('A'), await same.value('B'), (await same.guard()).authenticators?.length]).toEqual(['x', 'y', 2]);

    // Swapping ciphertexts between names fails.
    await expect((await unlocked((r) => (r.A.value = r.B.value))).value('A')).rejects.toMatchObject(corrupt);
    // The guard, the check and the window as a value, and a value as the guard.
    for (const from of ['guard', 'check', 'passphraseAt'])
      await expect((await unlocked((r) => (r.A.value = r[from]))).value('A')).rejects.toMatchObject(corrupt);
    await expect((await unlocked((r) => (r.guard = r.A.value))).guard()).rejects.toMatchObject(corrupt);
    await expect((await unlocked((r) => (r.guard = r.check))).guard()).rejects.toMatchObject(corrupt);
    // The window as the check tells no passphrase; the guard as the window
    // lets no authenticator unlock.
    await expect(copy((r) => (r.check = r.passphraseAt)).unlock(PASS, WINDOW)).rejects.toMatchObject({ code: 'wrong_passphrase' });
    const t = copy((r) => (r.passphraseAt = r.guard));
    await expect(t.unlockWith(e.id, Buffer.from(kek), 14)).rejects.toMatchObject({ code: 'passphrase_due' });
    expect(t.status().locked).toBe(true);
  });
});

const PASS = 'correct horse';
const INSTALL = 'install-0123456789';
const ORIGIN = 'https://localhost:8080';
const RPID = 'localhost';
const DESK = 'd1';
const WEB = 'w1';
const CRED = Buffer.from([1, 2, 3, 4]);

/** A vault with a variable and, in its guard, the desktop authenticator and
 * a WebAuthn credential, whose unlock entries it adds as the hub does
 * (the test plays the Secure Enclave, the Hello key and the credential's
 * PRF) with the KEK each would give again. */
async function withAuthenticators() {
  const path = join(temp(), 'vault.json');
  const s = Store.open(path, { kdf: FAST });
  await s.setPassphrase(PASS, WINDOW);
  await s.set('KEY', { value: 'secret' });
  await s.updateGuard((g) => {
    g.authenticators = [
      { id: DESK, kind: KIND_DESKTOP, label: 'Desktop', created: 'x' },
      {
        id: WEB,
        kind: KIND_WEBAUTHN,
        label: 'Key',
        origin: ORIGIN,
        rpId: RPID,
        credential: b64(CRED),
        publicKey: b64(Buffer.from('spki')),
        created: 'x',
      },
    ];
  });
  type Added = { e: UnlockEntry; kek: Buffer };
  const f = {
    path,
    s,
    /** Another start of the hub: the file opened again, locked. */
    reopen(): Store {
      return (f.s = Store.open(path, { kdf: FAST }));
    },
    async enclave(install = INSTALL): Promise<Added> {
      const se = createECDH('prime256v1');
      se.generateKeys();
      const shell = randomBytes(32);
      const e = await f.s.addEnclave(DESK, install, Buffer.from(`blob of ${install}`), se.getPublicKey(), shell, PASS);
      const eph = unb64(e.enclave!.ephPub);
      return { e, kek: enclaveKEK(se.computeSecret(eph), shell, eph, se.getPublicKey()) };
    },
    async hello(install = INSTALL): Promise<Added> {
      const [challenge, sig, shell] = [randomBytes(32), randomBytes(256), randomBytes(32)];
      const e = await f.s.addHello(DESK, install, helloKeyName(install), challenge, Buffer.from('rsa public key'), sig, shell, PASS);
      return { e, kek: helloKEK(sig, shell, challenge) };
    },
    async prf(): Promise<Added> {
      const [salt, out] = [randomBytes(32), randomBytes(32)];
      const e = await f.s.addPRF(WEB, ORIGIN, RPID, CRED, salt, out, PASS);
      return { e, kek: prfKEK(out, salt) };
    },
    /** An unlock with a copy of kek (the store wipes what it is given). */
    unlock: (id: string, kek: Buffer) => f.s.unlockWith(id, Buffer.from(kek), 14),
  };
  return f;
}

/** Edits the vault's file at path as a program (or another build) would. */
function editFile(path: string, fn: (raw: any) => void): void {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  fn(raw);
  writeFileSync(path, JSON.stringify(raw));
}

/** The code a call fails with (some throw before they return a promise),
 * "ok" when it does not. */
const codeOf = (p: Promise<unknown> | (() => unknown)) =>
  (typeof p === 'function' ? Promise.resolve().then(p) : p).then(
    () => 'ok',
    (e: { code?: string }) => e.code,
  );

describe('unlock entries', () => {
  test('each kind unlocks after a lock and another start', async () => {
    for (const kind of ['enclave', 'hello', 'prf'] as const) {
      const f = await withAuthenticators();
      const { e, kek } = await f[kind]();
      f.reopen();
      expect([kind, f.s.status().locked]).toEqual([kind, true]);
      await f.unlock(e.id, kek);
      expect([kind, await f.s.value('KEY')]).toEqual([kind, 'secret']);
    }
  });

  // The wrap's additional data binds every member of the entry: an entry
  // edited in any of them does not open (vault_proof), and one no longer
  // well formed, or of another kind's parameters, is dropped when the file
  // is read (unlock_stale). Either way the vault stays locked.
  test('an edited entry does not open: refused, or dropped when malformed', async () => {
    const flip = (o: Record<string, string>, k: string) => {
      const b = unb64(o[k]);
      b[b.length - 1] ^= 1;
      o[k] = b64(b);
    };
    const otherPoint = () => {
      const k = createECDH('prime256v1');
      k.generateKeys();
      return b64(k.getPublicKey());
    };
    const edits: Array<[string, 'enclave' | 'hello' | 'prf', (e: any) => void, string]> = [
      ['enclave install', 'enclave', (e) => (e.enclave.install = 'install-9999999999'), 'vault_proof'],
      ['enclave blob', 'enclave', (e) => flip(e.enclave, 'blob'), 'vault_proof'],
      ['enclave sePub', 'enclave', (e) => (e.enclave.sePub = otherPoint()), 'vault_proof'],
      ['enclave ephPub', 'enclave', (e) => (e.enclave.ephPub = otherPoint()), 'vault_proof'],
      ['enclave sePub off the curve', 'enclave', (e) => flip(e.enclave, 'sePub'), 'unlock_stale'],
      ['hello keyName', 'hello', (e) => (e.hello.keyName = 'other'), 'unlock_stale'],
      ['hello challenge', 'hello', (e) => flip(e.hello, 'challenge'), 'vault_proof'],
      ['hello publicKey', 'hello', (e) => flip(e.hello, 'publicKey'), 'vault_proof'],
      ['prf origin', 'prf', (e) => (e.prf.origin = 'https://evil.example'), 'vault_proof'],
      ['prf rpId', 'prf', (e) => (e.prf.rpId = 'evil.example'), 'vault_proof'],
      ['prf credential', 'prf', (e) => flip(e.prf, 'credential'), 'vault_proof'],
      ['prf salt', 'prf', (e) => flip(e.prf, 'salt'), 'vault_proof'],
      ['authenticator', 'prf', (e) => (e.authenticator = DESK), 'vault_proof'],
      ['kind', 'hello', (e) => (e.kind = 'enclave'), 'unlock_stale'],
      ['check', 'prf', (e) => (e.check = '0'.repeat(64)), 'unlock_stale'],
      ['wrapped', 'prf', (e) => flip(e.wrapped, 'ciphertext'), 'vault_proof'],
      ['wrapped nonce', 'enclave', (e) => flip(e.wrapped, 'nonce'), 'vault_proof'],
      ["another kind's parameters", 'prf', (e) => (e.hello = { install: INSTALL }), 'unlock_stale'],
    ];
    const bases: Record<'enclave' | 'hello' | 'prf', { json: string; id: string; kek: Buffer }> = {} as never;
    for (const kind of ['enclave', 'hello', 'prf'] as const) {
      const f = await withAuthenticators();
      const { e, kek } = await f[kind]();
      await f.s.lock();
      bases[kind] = { json: readFileSync(f.path, 'utf8'), id: e.id, kek };
    }
    for (const [name, kind, edit, want] of edits) {
      const base = bases[kind];
      const raw = JSON.parse(base.json);
      edit(raw.unlock[0]);
      const p = join(temp(), 'vault.json');
      writeFileSync(p, JSON.stringify(raw));
      const s = Store.open(p, { kdf: FAST });
      expect([name, await codeOf(s.unlockWith(base.id, Buffer.from(base.kek), 14)), s.status().locked]).toEqual([name, want, true]);
    }
  });

  // An older build keeps the members it does not know (the entries, the
  // window) as they are, so its writes leave them usable; a new passphrase
  // drops every entry, and one an older build set leaves entries of another
  // check, which are dropped when the file is read and gone at the next
  // write.
  test("an older build's write keeps the entries; a new passphrase ends them, also one an older build set", async () => {
    const f = await withAuthenticators();
    const { e, kek } = await f.prf();
    const desk = await f.enclave();
    // The older build deleted a variable and wrote the rest as it read it.
    editFile(f.path, (raw) => (raw.entries = []));
    f.reopen();
    expect(f.s.unlockEntries().map((x) => x.id)).toEqual([e.id, desk.e.id]);
    expect(f.s.passphraseDue()).not.toBeNull();
    await f.unlock(e.id, kek);
    await f.s.removeUnlock(desk.e.id);
    expect(await codeOf(f.s.removeUnlock(desk.e.id))).toBe('not_found');
    expect(await codeOf(f.s.removeUnlock('../x'))).toBe('not_found');

    const before = JSON.parse(readFileSync(f.path, 'utf8')).unlock;
    await f.s.changePassphrase(PASS, 'battery staple', WINDOW);
    expect(f.s.unlockEntries()).toEqual([]);
    expect(readFileSync(f.path, 'utf8')).not.toContain('"unlock"');
    // The older build's change: the new check, the old entries kept.
    editFile(f.path, (raw) => (raw.unlock = before));
    f.reopen();
    expect(f.s.unlockEntries()).toEqual([]);
    expect(await codeOf(f.unlock(e.id, kek))).toBe('unlock_stale');
    await f.s.unlock('battery staple', WINDOW);
    await f.s.set('NEW', { value: 'n' });
    expect(readFileSync(f.path, 'utf8')).not.toContain('"unlock"');
  });

  // Adding an entry checks its input and the guard: its authenticator must
  // be there, of the entry's kind (the credential's for prf, with its
  // origin); one entry per install of the desktop app (of either kind, a
  // new one replaces it), at most 4 installs; one per credential; nothing
  // is added while locked.
  test('entries are bounded: one per install, at most 4, one per credential; their input and authenticator are checked', async () => {
    const f = await withAuthenticators();
    const s = f.s;
    const se = createECDH('prime256v1');
    se.generateKeys();
    const pub = se.getPublicKey();
    const shell = randomBytes(32);
    const offCurve = Buffer.from(pub);
    offCurve[64] ^= 1;
    const b = Buffer.from('b');
    const r = () => randomBytes(32);
    const invalid: Record<string, () => Promise<unknown>> = {
      install: () => s.addEnclave(DESK, 'short', b, pub, shell, PASS),
      'off the curve': () => s.addEnclave(DESK, INSTALL, b, offCurve, shell, PASS),
      compressed: () => s.addEnclave(DESK, INSTALL, b, pub.subarray(0, 33), shell, PASS),
      'no blob': () => s.addEnclave(DESK, INSTALL, Buffer.alloc(0), pub, shell, PASS),
      'big blob': () => s.addEnclave(DESK, INSTALL, Buffer.alloc((4 << 10) + 1), pub, shell, PASS),
      shell: () => s.addEnclave(DESK, INSTALL, b, pub, shell.subarray(0, 31), PASS),
      keyName: () => s.addHello(DESK, INSTALL, 'other', r(), Buffer.from('k'), Buffer.from('s'), shell, PASS),
      challenge: () => s.addHello(DESK, INSTALL, helloKeyName(INSTALL), randomBytes(16), Buffer.from('k'), Buffer.from('s'), shell, PASS),
      signature: () => s.addHello(DESK, INSTALL, helloKeyName(INSTALL), r(), Buffer.from('k'), Buffer.alloc((1 << 10) + 1), shell, PASS),
      publicKey: () => s.addHello(DESK, INSTALL, helloKeyName(INSTALL), r(), Buffer.alloc(0), Buffer.from('s'), shell, PASS),
      output: () => s.addPRF(WEB, ORIGIN, RPID, CRED, r(), randomBytes(31), PASS),
      salt: () => s.addPRF(WEB, ORIGIN, RPID, CRED, randomBytes(8), r(), PASS),
      origin: () => s.addPRF(WEB, 'o'.repeat(513), RPID, CRED, r(), r(), PASS),
      rpId: () => s.addPRF(WEB, ORIGIN, 'a\nb', CRED, r(), r(), PASS),
      credential: () => s.addPRF(WEB, ORIGIN, RPID, Buffer.alloc(1024), r(), r(), PASS),
      'no authenticator': () => s.addPRF('', ORIGIN, RPID, CRED, r(), r(), PASS),
    };
    for (const [name, add] of Object.entries(invalid)) expect([name, await codeOf(add)]).toEqual([name, 'invalid']);
    const notFound: Record<string, () => Promise<unknown>> = {
      'another authenticator': () => s.addPRF('nope', ORIGIN, RPID, CRED, r(), r(), PASS),
      'the desktop one as a credential': () => s.addPRF(DESK, ORIGIN, RPID, CRED, r(), r(), PASS),
      'another credential': () => s.addPRF(WEB, ORIGIN, RPID, Buffer.from([9]), r(), r(), PASS),
      'another origin': () => s.addPRF(WEB, 'https://other', RPID, CRED, r(), r(), PASS),
      'a credential as the desktop one': () => s.addEnclave(WEB, INSTALL, b, pub, shell, PASS),
    };
    for (const [name, add] of Object.entries(notFound)) expect([name, await codeOf(add)]).toEqual([name, 'not_found']);
    expect(s.unlockEntries()).toEqual([]);

    // One per install: a new one replaces it, also of the other kind.
    const first = await f.enclave();
    const second = await f.enclave();
    expect(s.unlockEntries().map((x) => x.id)).toEqual([second.e.id]);
    expect(first.e.id).not.toBe(second.e.id);
    const hello = await f.hello();
    expect(s.unlockEntries().map((x) => x.id)).toEqual([hello.e.id]);
    // At most 4 installs; one of them is still replaced at the bound.
    for (const c of 'abc'.slice(0, MAX_DESKTOP_UNLOCKS - 1)) await f.enclave(INSTALL + c);
    expect(await codeOf(s.addEnclave(DESK, INSTALL + 'z', b, pub, shell, PASS))).toBe('invalid');
    expect(await codeOf(s.addEnclave(DESK, INSTALL, b, pub, shell, PASS))).toBe('ok');
    // One per credential.
    const p1 = await f.prf();
    const p2 = await f.prf();
    const list = s.unlockEntries();
    expect(list).toHaveLength(MAX_DESKTOP_UNLOCKS + 1);
    expect(list.some((x) => x.id === p1.e.id)).toBe(false);
    // What the store hands out are copies.
    list.at(-1)!.prf!.salt = b64(Buffer.alloc(32));
    await s.lock();
    await f.unlock(p2.e.id, p2.kek);
    expect(await codeOf(f.unlock(second.e.id, second.kek))).toBe('unlock_stale');
    // Locked, nothing is added.
    await s.lock();
    expect(await codeOf(s.addPRF(WEB, ORIGIN, RPID, CRED, r(), r(), PASS))).toBe('vault_locked');
    expect(await codeOf(f.unlock('nope', p2.kek))).toBe('unlock_stale');
  });
});

describe('groups, presets and workspace links', () => {
  test('groups: create, rename, assign, bulk move, and delete falls back to ungrouped', async () => {
    const path = join(temp(), 'vault.json');
    const s = Store.open(path, { kdf: FAST });
    await s.setPassphrase(PASS, WINDOW);

    const g1 = await s.createGroup({ name: 'Cloud', description: 'Cloud API keys' });
    const g2 = await s.createGroup({ name: 'Database' });
    expect(s.listGroups().map((g) => g.name)).toEqual(['Cloud', 'Database']);
    expect(await codeOf(s.createGroup({ name: 'cloud' }))).toBe('exists');
    expect(await codeOf(s.createGroup({ name: '   ' }))).toBe('invalid');
    expect(await codeOf(s.createGroup({ name: 'a\nb' }))).toBe('invalid');

    const renamed = await s.updateGroup(g1.id, { name: 'AWS', description: 'AWS creds' });
    expect(renamed).toMatchObject({ id: g1.id, name: 'AWS', description: 'AWS creds' });
    expect(await codeOf(s.updateGroup(g1.id, { name: 'database' }))).toBe('exists');

    // Assign on set and bulk assign.
    await s.set('AWS_KEY', { value: 'ak', group: g1.id });
    await s.set('DB_URL', { value: 'pg' });
    expect(s.get('AWS_KEY')?.group).toBe(g1.id);
    expect(s.get('DB_URL')?.group).toBeUndefined();
    expect(await codeOf(s.set('BAD_G', { value: 'x', group: 'nope' }))).toBe('not_found');

    await s.assignGroup(['AWS_KEY', 'DB_URL'], g2.id);
    expect(s.get('AWS_KEY')?.group).toBe(g2.id);
    expect(s.get('DB_URL')?.group).toBe(g2.id);

    // Atomic bulk assign fails cleanly on unknown variable or unknown group.
    expect(await codeOf(s.assignGroup(['AWS_KEY', 'MISSING'], g1.id))).toBe('not_found');
    expect(s.get('AWS_KEY')?.group).toBe(g2.id);
    expect(await codeOf(s.assignGroup(['AWS_KEY'], 'no-such-group'))).toBe('not_found');

    // Deleting a group leaves its variables intact as ungrouped and drops the group from presets.
    const preset = await s.createPreset({ name: 'Backend', groups: [g2.id], variables: ['AWS_KEY'] });
    await s.deleteGroup(g2.id);
    expect(s.listGroups().map((g) => g.id)).toEqual([g1.id]);
    expect(s.get('AWS_KEY')?.group).toBeUndefined();
    expect(s.get('DB_URL')?.group).toBeUndefined();
    expect(await s.value('AWS_KEY')).toBe('ak');
    expect(s.getPreset(preset.id)?.groups).toEqual([]);
    expect(s.getPreset(preset.id)?.variables).toEqual(['AWS_KEY']);

    // Ungroup via set(..., { group: '' }).
    await s.set('AWS_KEY', { group: g1.id });
    expect(s.get('AWS_KEY')?.group).toBe(g1.id);
    await s.set('AWS_KEY', { group: '' });
    expect(s.get('AWS_KEY')?.group).toBeUndefined();
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test('presets, workspace links, rename/delete tracking, locked state, and tamper fail-closed', async () => {
    const path = join(temp(), 'vault.json');
    const s = Store.open(path, { kdf: FAST });
    await s.setPassphrase(PASS, WINDOW);

    const g = await s.createGroup({ name: 'OpenAI' });
    await s.set('OPENAI_API_KEY', { value: 'sk-1', group: g.id });
    await s.set('EXTRA_TOKEN', { value: 'tok-2' });
    await s.set('TO_DELETE', { value: 'gone-3' });

    const p1 = await s.createPreset({ name: 'AI Dev', description: 'AI tools', groups: [g.id], variables: ['EXTRA_TOKEN', 'TO_DELETE'] });
    const p2 = await s.createPreset({ name: 'Overlap', variables: ['OPENAI_API_KEY'] });
    expect(await codeOf(s.createPreset({ name: 'ai dev' }))).toBe('exists');
    expect(await codeOf(s.createPreset({ name: 'BadGroup', groups: ['nope'] }))).toBe('not_found');

    await s.setWorkspacePresets('m1', 'ws-1', [p1.id, p2.id]);
    expect(s.presetLinked(p1.id)).toBe(true);
    expect(s.groupInLinkedPreset(g.id)).toBe(true);
    expect(s.getWorkspaceLink('m1', 'ws-1')?.presets).toEqual([p1.id, p2.id]);

    // Rename variable updates preset reference automatically.
    await s.set('EXTRA_TOKEN', { to: 'EXTRA_RENAMED' });
    expect(s.getPreset(p1.id)?.variables).toEqual(['EXTRA_RENAMED', 'TO_DELETE']);

    // Delete variable leaves preset intact and resolution reports missing while injecting the rest.
    await s.delete('TO_DELETE');
    const resolved = await s.resolveWorkspaceEnv('m1', 'ws-1');
    expect(resolved).toEqual({
      env: { OPENAI_API_KEY: 'sk-1', EXTRA_RENAMED: 'tok-2' },
      names: ['OPENAI_API_KEY', 'EXTRA_RENAMED'],
      presets: [p1.id, p2.id],
      missing: ['TO_DELETE'],
      locked: false,
    });

    // Locked vault returns locked=true and never decrypts values.
    await s.lock();
    expect(await s.resolveWorkspaceEnv('m1', 'ws-1')).toEqual({
      env: {},
      names: [],
      presets: [p1.id, p2.id],
      missing: [],
      locked: true,
    });
    // Unlinked workspace returns empty, locked=false even while vault is locked.
    expect(await s.resolveWorkspaceEnv('m1', 'ws-unlinked')).toEqual({
      env: {},
      names: [],
      presets: [],
      missing: [],
      locked: false,
    });

    // Reopen + changePassphrase re-seals #policy so resolution keeps working.
    const reopened = Store.open(path, { kdf: FAST });
    await reopened.unlock(PASS, WINDOW);
    await reopened.changePassphrase(PASS, 'new strong passphrase', WINDOW);
    const afterRekey = Store.open(path, { kdf: FAST });
    await afterRekey.unlock('new strong passphrase', WINDOW);
    expect((await afterRekey.resolveWorkspaceEnv('m1', 'ws-1')).env).toEqual({
      OPENAI_API_KEY: 'sk-1',
      EXTRA_RENAMED: 'tok-2',
    });

    // Deleting a preset removes it from workspace links; empty workspace links are dropped.
    await afterRekey.deletePreset(p2.id);
    expect(afterRekey.getWorkspaceLink('m1', 'ws-1')?.presets).toEqual([p1.id]);
    await afterRekey.setWorkspacePresets('m1', 'ws-2', [p1.id]);
    await afterRekey.forgetMachine('m1');
    expect(afterRekey.listWorkspaceLinks()).toEqual([]);

    // Tamper tests: editing cleartext links, presets, or entry.group on disk fails closed as corrupt.
    await afterRekey.setWorkspacePresets('m2', 'ws-t', [p1.id]);
    const snapshot = readFileSync(path, 'utf8');

    for (const [label, tamper] of [
      [
        'tampered workspaceLinks',
        (raw: any) =>
          (raw.workspaceLinks = [
            { machine: 'm2', workspace: 'ws-t', presets: [p1.id], updated: 'x' },
            { machine: 'm2', workspace: 'ws-evil', presets: [p1.id], updated: 'x' },
          ]),
      ],
      ['tampered preset variables', (raw: any) => raw.presets[0].variables.push('INJECTED')],
      ['tampered entry group', (raw: any) => (raw.entries.find((e: any) => e.name === 'EXTRA_RENAMED').group = g.id)],
      ['stripped policy seal', (raw: any) => delete raw.policy],
    ] as const) {
      writeFileSync(path, snapshot);
      editFile(path, tamper);
      const t = Store.open(path, { kdf: FAST });
      await t.unlock('new strong passphrase', WINDOW);
      // Resolution and every policy-writing mutation (including rekey) must fail closed
      // and never re-seal tampered cleartext under #policy.
      expect([label, 'resolve', await codeOf(t.resolveWorkspaceEnv('m2', 'ws-t'))]).toEqual([label, 'resolve', 'corrupt']);
      expect([label, 'set', await codeOf(t.set('OTHER', { value: 'v' }))]).toEqual([label, 'set', 'corrupt']);
      expect([label, 'createPreset', await codeOf(t.createPreset({ name: 'Extra', variables: ['EXTRA_RENAMED'] }))]).toEqual([
        label,
        'createPreset',
        'corrupt',
      ]);
      expect([label, 'assignGroup', await codeOf(t.assignGroup(['EXTRA_RENAMED'], g.id))]).toEqual([label, 'assignGroup', 'corrupt']);
      expect([label, 'setWorkspacePresets', await codeOf(t.setWorkspacePresets('m2', 'ws-other', [p1.id]))]).toEqual([
        label,
        'setWorkspacePresets',
        'corrupt',
      ]);
      expect([
        label,
        'importVariables',
        await codeOf(t.importVariables([{ name: 'IMP', value: 'v', description: '', created: '', overwrite: false }])),
      ]).toEqual([label, 'importVariables', 'corrupt']);
      expect([label, 'changePassphrase', await codeOf(t.changePassphrase('new strong passphrase', 'another strong pass', WINDOW))]).toEqual(
        [label, 'changePassphrase', 'corrupt'],
      );
      expect([label, 'delete grouped', await codeOf(t.delete('OPENAI_API_KEY'))]).toEqual([label, 'delete grouped', 'corrupt']);
      // Resolution must still fail closed after every attempted mutation.
      expect([label, 'still corrupt', await codeOf(t.resolveWorkspaceEnv('m2', 'ws-t'))]).toEqual([label, 'still corrupt', 'corrupt']);
    }

    // Deleting a grouped variable requires an unlocked vault so #policy stays in sync;
    // deleting an ungrouped variable still works while locked and leaves #policy intact.
    writeFileSync(path, snapshot);
    const lockedStore = Store.open(path, { kdf: FAST });
    expect(await codeOf(lockedStore.delete('OPENAI_API_KEY'))).toBe('vault_locked');
    await lockedStore.delete('EXTRA_RENAMED');
    await lockedStore.unlock('new strong passphrase', WINDOW);
    expect(await lockedStore.resolveWorkspaceEnv('m2', 'ws-t')).toEqual({
      env: { OPENAI_API_KEY: 'sk-1' },
      names: ['OPENAI_API_KEY'],
      presets: [p1.id],
      missing: ['EXTRA_RENAMED', 'TO_DELETE'],
      locked: false,
    });
  });
});

describe('the file changed on disk', () => {
  // The hub is the one of its namespace on its host, so the file changes
  // under it only by hand or from a backup: a write over a file changed
  // since the store read or wrote it is refused (vault_changed) and leaves
  // the file as it is, a file that no longer opens included; a store opened
  // again (the hub's next start) takes it.
  test('a write over a changed file is refused', async () => {
    const path = join(temp(), 'vault.json');
    const a = Store.open(path, { kdf: FAST });
    await a.setPassphrase('correct horse', WINDOW);
    await a.set('A', { value: 'a' });
    const meanwhile = () => {
      const f = JSON.parse(readFileSync(path, 'utf8'));
      f.elsewhere = true;
      writeFileSync(path, JSON.stringify(f));
    };
    await expect(a.updateGuard(() => meanwhile())).rejects.toMatchObject({ code: 'vault_changed', status: 409 });
    await expect(a.set('B', { value: 'b' })).rejects.toMatchObject({ code: 'vault_changed' });
    expect(JSON.parse(readFileSync(path, 'utf8')).elsewhere).toBe(true);
    expect(a.list().map((i) => i.name)).toEqual(['A']);
    const again = Store.open(path, { kdf: FAST });
    await again.unlock('correct horse', WINDOW);
    await again.set('B', { value: 'b' });
    expect(
      Store.open(path)
        .list()
        .map((i) => i.name),
    ).toEqual(['A', 'B']);

    // Simulate another editor publishing during the flush of our staged file.
    const sync = hooks.syncFile;
    try {
      hooks.syncFile = (fd, file) => {
        sync(fd, file);
        writeFileSync(path, '{');
      };
      await expect(again.set('C', { value: 'c' })).rejects.toMatchObject({ code: 'vault_changed', status: 409 });
    } finally {
      hooks.syncFile = sync;
    }
    expect(readFileSync(path, 'utf8')).toBe('{');
    expect(again.get('C')).toBeUndefined();
  });

  test('reloadIfLocked reloads external disk replacements while locked, never while unlocked', async () => {
    const dir = temp();
    const path = join(dir, 'vault.json');
    const backup = join(dir, 'backup.json');

    const writer = Store.open(backup, { kdf: FAST });
    await writer.setPassphrase('correct horse', WINDOW);
    await writer.set('FROM_BACKUP', { value: 'restored' });
    await writer.lock();

    const live = Store.open(path, { kdf: FAST });
    expect(live.status().setup).toBe(true);

    // A restore can preserve both the length and the modification time.
    const time = new Date('2026-01-01T12:00:00Z');
    writeFileSync(path, readFileSync(backup, 'utf8').replace('FROM_BACKUP', 'OLD_CONTENT'));
    for (const file of [path, backup]) utimesSync(file, time, time);
    expect(await live.reloadIfLocked()).toBe(true);
    expect(live.list().map((i) => i.name)).toEqual(['OLD_CONTENT']);
    renameSync(backup, path);
    expect(await live.reloadIfLocked()).toBe(true);
    expect(live.list().map((i) => i.name)).toEqual(['FROM_BACKUP']);
    expect(await live.reloadIfLocked()).toBe(false);

    // Unlocked: external edit is NEVER loaded over an active master key.
    await live.unlock('correct horse', WINDOW);
    const edited = JSON.parse(readFileSync(path, 'utf8'));
    edited.elsewhere = true;
    writeFileSync(path, JSON.stringify(edited));
    expect(await live.reloadIfLocked()).toBe(false);
    await expect(live.set('NEW_VAR', { value: 'x' })).rejects.toMatchObject({ code: 'vault_changed' });
  });

  test.skipIf(process.platform === 'win32')(
    'refuses symlinked vault files (including same-inode swaps) and tightens 0644 permissions on open',
    async () => {
      const dir = temp();
      const path = join(dir, 'vault.json');
      const store = Store.open(path, { kdf: FAST });
      await store.setPassphrase('correct horse', WINDOW);
      await store.set('SECRET', { value: 'val' });
      await store.lock();

      // Opening tightens loose permissions to 0600.
      chmodSync(path, 0o644);
      const reopened = Store.open(path, { kdf: FAST });
      expect(statSync(path).mode & 0o777).toBe(0o600);

      // Move vault.json aside and replace with a symlink pointing to the exact same inode.
      const moved = join(dir, 'moved-vault.json');
      renameSync(path, moved);
      symlinkSync(moved, path);

      expect(() => Store.open(path, { kdf: FAST })).toThrow();
      await expect(reopened.reloadIfLocked()).rejects.toThrow();

      // Unlocked write must also refuse overwriting a symlink.
      await store.unlock('correct horse', WINDOW);
      await expect(store.set('ANOTHER', { value: 'v2' })).rejects.toThrow();
      expect(readFileSync(moved, 'utf8')).not.toContain('ANOTHER');
    },
  );
});

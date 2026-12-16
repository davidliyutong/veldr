// Saved ssh sign-in secrets in the vault's store: one per machine and kind,
// sealed under the key with the machine, its target and the kind, listed
// but never given while locked, gone with their machine, and following a
// new passphrase.
import { describe, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from '../../../../../backend/shared/testdata/tempdir.ts';
import { Store, type Window } from '../../store.ts';

const FAST = { time: 1, memory: 8 << 10, threads: 1 };
const WINDOW: Window = { days: 14, autoLockMs: 0 };
const PASS = 'correct horse';
const SECRET = 'hunter2-of-the-gpu-box';
const PROMPT = "u@gpu's password:";

async function vault(): Promise<{ s: Store; path: string }> {
  const path = join(tempDir('vault-ssh-'), 'vault.json');
  const s = Store.open(path, { kdf: FAST });
  await s.setPassphrase(PASS, WINDOW);
  return { s, path };
}

const code = async (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'ok',
    (e) => (e as { code?: string }).code ?? String(e),
  );

describe('saved ssh secrets', () => {
  test('sealed in the file, read back only with the key and for the same target', async () => {
    const { s: initial, path } = await vault();
    const info = await initial.setSSH('gpu', 'u@gpu', { kind: 'password', prompt: PROMPT, secret: SECRET });
    expect([info.machine, info.kind]).toEqual(['gpu', 'password']);
    const text = readFileSync(path, 'utf8');
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(PROMPT);
    expect(JSON.parse(text).ssh.map((e: { machine: string; target: string; kind: string }) => [e.machine, e.target, e.kind])).toEqual([
      ['gpu', 'u@gpu', 'password'],
    ]);
    expect(await initial.sshSecrets('gpu', 'u@gpu')).toEqual([{ kind: 'password', prompt: PROMPT, secret: SECRET }]);
    // Another target under the id, another machine: nothing.
    expect(await initial.sshSecrets('gpu', 'u@other')).toEqual([]);
    expect(await initial.sshSecrets('cpu', 'u@gpu')).toEqual([]);

    // Another kind is kept beside it: one per machine and kind.
    const KEY = "Enter passphrase for key '/k':";
    await initial.setSSH('gpu', 'u@gpu', { kind: 'passphrase', prompt: KEY, secret: 'pp' });
    const s = Store.open(path, { kdf: FAST });
    await s.unlock(PASS, WINDOW);
    expect(s.listSSH().map((e) => [e.machine, e.kind])).toEqual([
      ['gpu', 'password'],
      ['gpu', 'passphrase'],
    ]);
    expect((await s.sshSecrets('gpu', 'u@gpu')).map((x) => x.secret)).toEqual([SECRET, 'pp']);
    // The same kind again replaces it; one of them is forgotten alone.
    await s.setSSH('gpu', 'u@gpu', { kind: 'password', prompt: PROMPT, secret: 'new' });
    expect((await s.sshSecrets('gpu', 'u@gpu')).map((x) => [x.kind, x.secret])).toEqual([
      ['passphrase', 'pp'],
      ['password', 'new'],
    ]);
    expect(await s.deleteSSH('gpu', 'password')).toBe(true);
    expect(s.listSSH().map((e) => e.kind)).toEqual(['passphrase']);
    // A new target drops what was kept for the old one.
    await s.setSSH('gpu', 'u@gpu2', { kind: 'password', prompt: PROMPT, secret: 'x' });
    expect(s.listSSH().map((e) => [e.kind, e.machine])).toEqual([['password', 'gpu']]);
  });

  test('an unrelated edit preserves unrecognized and duplicate sealed rows without exposing them', async () => {
    const { s, path } = await vault();
    await s.setSSH('gpu', 'u@gpu', { kind: 'password', prompt: PROMPT, secret: SECRET });
    const file = JSON.parse(readFileSync(path, 'utf8'));
    const first = file.ssh[0];
    file.ssh.push(
      { ...first, kind: 'future', metadata: { v: 2 }, value: { ...first.value, scheme: 'other' } },
      { ...first, value: { nonce: 'broken', ciphertext: 'unreadable' } },
      { ...first, target: 'u@other', kind: 'passphrase' },
    );
    const original = JSON.stringify(file.ssh);
    writeFileSync(path, JSON.stringify(file), { mode: 0o600 });
    const reopened = Store.open(path, { kdf: FAST });
    expect(reopened.listSSH().map((e) => e.kind)).toEqual(['password']);
    await reopened.unlock(PASS, WINDOW);
    expect((await reopened.sshSecrets('gpu', 'u@gpu')).map((e) => e.kind)).toEqual(['password']);
    expect(await reopened.sshSecrets('gpu', 'u@other')).toEqual([]);
    await reopened.set('SAMPLE', { value: 'value', machines: [] });
    expect(JSON.stringify(JSON.parse(readFileSync(path, 'utf8')).ssh) === original).toBe(true);
    await reopened.forgetMachine('gpu');
    expect(JSON.parse(readFileSync(path, 'utf8')).ssh).toBeUndefined();
  });

  test('a locked vault lists and forgets but neither gives nor keeps', async () => {
    const { s, path } = await vault();
    await s.setSSH('gpu', 'u@gpu', { kind: 'password', prompt: PROMPT, secret: SECRET });
    await s.lock();
    expect(s.listSSH().map((e) => e.machine)).toEqual(['gpu']);
    expect(await code(s.sshSecrets('gpu', 'u@gpu'))).toBe('vault_locked');
    expect(await code(s.setSSH('cpu', 'u@cpu', { kind: 'password', prompt: PROMPT, secret: 'x' }))).toBe('vault_locked');
    // Read from the file again (a restart): still there, still locked.
    const again = Store.open(path, { kdf: FAST });
    expect(again.listSSH().map((e) => e.machine)).toEqual(['gpu']);
    expect(await code(again.sshSecrets('gpu', 'u@gpu'))).toBe('vault_locked');
    await again.unlock(PASS, WINDOW);
    expect((await again.sshSecrets('gpu', 'u@gpu'))[0]?.secret).toBe(SECRET);
    await again.lock();
    expect(await again.deleteSSH('gpu')).toBe(true);
    expect(await again.deleteSSH('gpu')).toBe(false);
    expect(again.listSSH()).toEqual([]);
    expect(JSON.parse(readFileSync(path, 'utf8')).ssh).toBeUndefined();
  });

  test('a vault without a passphrase keeps none; invalid ones are refused', async () => {
    const s = Store.open(join(tempDir('vault-ssh-'), 'vault.json'), { kdf: FAST });
    expect(await code(s.setSSH('gpu', 'u@gpu', { kind: 'password', prompt: PROMPT, secret: SECRET }))).toBe('no_passphrase');
    const { s: v } = await vault();
    const bad = (m: string, t: string, secret: string, kind = 'password') =>
      code((async () => v.setSSH(m, t, { kind: kind as 'password', prompt: PROMPT, secret }))());
    expect(await bad('', 'u@gpu', 'x')).toBe('invalid');
    expect(await bad('gpu', '', 'x')).toBe('invalid');
    expect(await bad('gpu', 'u@gpu', '')).toBe('invalid');
    expect(await bad('gpu', 'u@gpu', 'x'.repeat((4 << 10) + 1))).toBe('invalid');
    expect(await bad('gpu', 'u@gpu', 'x', 'otp')).toBe('invalid');
    expect(v.listSSH()).toEqual([]);
  });

  test('a ciphertext moved to another machine or target does not open', async () => {
    const { s, path } = await vault();
    await s.setSSH('gpu', 'u@gpu', { kind: 'password', prompt: PROMPT, secret: SECRET });
    for (const edit of [{ machine: 'cpu' }, { target: 'u@evil' }, { kind: 'passphrase' }]) {
      const f = JSON.parse(readFileSync(path, 'utf8'));
      Object.assign(f.ssh[0], edit);
      const p = join(tempDir('vault-ssh-'), 'vault.json');
      writeFileSync(p, JSON.stringify(f), { mode: 0o600 });
      const t = Store.open(p, { kdf: FAST });
      await t.unlock(PASS, WINDOW);
      const e = t.listSSH()[0];
      expect(await code(t.sshSecrets(e.machine, f.ssh[0].target))).toBe('corrupt');
    }
  });

  test('a removed machine loses its secret, locked or not', async () => {
    const { s } = await vault();
    await s.setSSH('gpu', 'u@gpu', { kind: 'password', prompt: PROMPT, secret: SECRET });
    await s.setSSH('cpu', 'u@cpu', { kind: 'password', prompt: PROMPT, secret: 'other' });
    await s.forgetMachine('gpu');
    expect(s.listSSH().map((e) => e.machine)).toEqual(['cpu']);
    await s.lock();
    await s.forgetMachine('cpu');
    expect(s.listSSH()).toEqual([]);
  });

  test('a new passphrase seals them again', async () => {
    const { s, path } = await vault();
    await s.setSSH('gpu', 'u@gpu', { kind: 'password', prompt: PROMPT, secret: SECRET });
    const before = JSON.parse(readFileSync(path, 'utf8')).ssh[0].value.ciphertext;
    await s.changePassphrase(PASS, 'another passphrase', WINDOW);
    expect(JSON.parse(readFileSync(path, 'utf8')).ssh[0].value.ciphertext).not.toBe(before);
    const again = Store.open(path, { kdf: FAST });
    expect(await code(again.unlock(PASS, WINDOW))).toBe('wrong_passphrase');
    await again.unlock('another passphrase', WINDOW);
    expect((await again.sshSecrets('gpu', 'u@gpu'))[0]?.secret).toBe(SECRET);
  });
});

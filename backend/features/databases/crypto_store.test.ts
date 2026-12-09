import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discard } from '#shared/lib/log.ts';
import { isLocalHubPathDenied } from '#kernel/access/hubstate.ts';
import { testMachines, localSpec } from '#kernel/testing.ts';
import { loadOrCreateHubKey, openCredentials, sealCredentials } from './crypto.ts';
import { ConnectionStore } from './store.ts';

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'db-store-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('database credential encryption', () => {
  test('seals and opens credentials with HKDF-SHA256 + AES-256-GCM + AAD binding', () => {
    const key = randomBytes(32);
    const aad = {
      id: 'db_0123456789abcdef',
      engine: 'postgres' as const,
      host: 'db.internal',
      port: 5432,
      database: 'app',
      username: 'alice',
    };
    const sealed = sealCredentials(key, { password: 'super-secret-password', authSource: 'admin' }, aad);
    expect(JSON.stringify(sealed)).not.toContain('super-secret-password');
    expect(openCredentials(key, sealed, aad)).toEqual({ password: 'super-secret-password', authSource: 'admin' });

    // Random salt & nonce produce distinct ciphertexts for identical input.
    const sealed2 = sealCredentials(key, { password: 'super-secret-password', authSource: 'admin' }, aad);
    expect(sealed2.ciphertext).not.toBe(sealed.ciphertext);

    // Wrong key fails authentication.
    expect(() => openCredentials(randomBytes(32), sealed, aad)).toThrow(/decrypted/);

    // Tampering with endpoint metadata (AAD) fails authentication.
    expect(() => openCredentials(key, sealed, { ...aad, host: 'evil.example' })).toThrow(/decrypted/);
    expect(() => openCredentials(key, sealed, { ...aad, port: 5433 })).toThrow(/decrypted/);
    expect(() => openCredentials(key, sealed, { ...aad, engine: 'mysql' })).toThrow(/decrypted/);

    // Tampering with ciphertext fails authentication.
    const rawCt = Buffer.from(sealed.ciphertext, 'base64');
    rawCt[0] ^= 0xff;
    expect(() => openCredentials(key, { ...sealed, ciphertext: rawCt.toString('base64') }, aad)).toThrow(/decrypted/);
  });

  test('loadOrCreateHubKey creates 0600 key, reloads it, and refuses symlinks', () => {
    const dir = tempDir();
    const keyPath = join(dir, 'databases.key');
    const k1 = loadOrCreateHubKey(keyPath);
    expect(k1.length).toBe(32);
    if (process.platform !== 'win32') expect(statSync(keyPath).mode & 0o777).toBe(0o600);

    // Reloading returns identical bytes and tightens loose permissions.
    if (process.platform !== 'win32') chmodSync(keyPath, 0o644);
    const k2 = loadOrCreateHubKey(keyPath);
    expect(k2.equals(k1)).toBe(true);
    if (process.platform !== 'win32') expect(statSync(keyPath).mode & 0o777).toBe(0o600);

    // Symlink key file is refused.
    if (process.platform !== 'win32') {
      const linkPath = join(dir, 'link.key');
      symlinkSync(keyPath, linkPath);
      expect(() => loadOrCreateHubKey(linkPath)).toThrow(/regular file/);
    }
  });
});

describe('ConnectionStore', () => {
  test('stores metadata separately from encrypted credentials and never writes plaintext passwords', () => {
    const dir = tempDir();
    const metaFile = join(dir, 'databases.json');
    const credentialsFile = join(dir, 'databases-credentials.json');
    const keyFile = join(dir, 'databases.key');

    const store = new ConnectionStore({ metaFile, credentialsFile, keyFile, logger: discard });
    const created = store.create({
      name: 'Primary PG',
      engine: 'postgres',
      host: '127.0.0.1',
      port: 5432,
      database: 'prod',
      username: 'reader',
      password: 'top-secret-pw-99',
      ssl: true,
      readOnly: false,
    });
    expect(created.hasPassword).toBe(true);
    expect((created as unknown as Record<string, unknown>).password).toBeUndefined();

    // Neither file on disk contains the plaintext password.
    const metaText = readFileSync(metaFile, 'utf8');
    const credText = readFileSync(credentialsFile, 'utf8');
    expect(metaText).not.toContain('top-secret-pw-99');
    expect(credText).not.toContain('top-secret-pw-99');
    if (process.platform !== 'win32') expect(statSync(metaFile).mode & 0o777).toBe(0o600);
    if (process.platform !== 'win32') expect(statSync(credentialsFile).mode & 0o777).toBe(0o600);

    // Reopening from disk decrypts correctly.
    const store2 = new ConnectionStore({ metaFile, credentialsFile, keyFile, logger: discard });
    const resolved = store2.resolve(created.id);
    expect(resolved.credentials.password).toBe('top-secret-pw-99');
    expect(store2.list()).toHaveLength(1);
    expect(store2.list()[0]!.hasPassword).toBe(true);

    // Updating non-endpoint fields keeps password intact.
    const renamed = store2.update(created.id, { name: 'Renamed PG', readOnly: true });
    expect(renamed.hasPassword).toBe(true);
    expect(store2.resolve(created.id).credentials.password).toBe('top-secret-pw-99');

    // Redirecting host/port without providing a new password clears the old secret.
    const redirected = store2.update(created.id, { host: 'attacker.example' });
    expect(redirected.hasPassword).toBe(false);
    expect(store2.resolve(created.id).credentials.password).toBeUndefined();

    // Providing a new password re-seals under the new endpoint AAD.
    const resealed = store2.update(created.id, { host: 'db2.internal', password: 'new-password' });
    expect(resealed.hasPassword).toBe(true);
    expect(store2.resolve(created.id).credentials.password).toBe('new-password');

    // Deleting removes both metadata and sealed credentials.
    expect(store2.delete(created.id)).toBe(true);
    expect(store2.list()).toEqual([]);
    expect(readFileSync(credentialsFile, 'utf8')).not.toContain(created.id);
    store.close();
    store2.close();
  });

  test('databases-credentials.json and databases.key are blocked by local hub file guard even for admins', () => {
    const dir = tempDir();
    const settingsPath = join(dir, 'settings.json');
    writeFileSync(settingsPath, '{}\n');
    writeFileSync(join(dir, 'databases-credentials.json'), '{}\n');
    writeFileSync(join(dir, 'databases.key'), '00'.repeat(32) + '\n');

    const machines = testMachines([localSpec()]);
    const local = machines.get('local')!;
    expect(
      isLocalHubPathDenied({
        machine: local,
        level: 'admin',
        action: 'read',
        paths: [join(dir, 'databases-credentials.json')],
        settingsPath,
      }),
    ).toBe(true);
    expect(
      isLocalHubPathDenied({
        machine: local,
        level: 'admin',
        action: 'read',
        paths: [join(dir, 'databases.key')],
        settingsPath,
      }),
    ).toBe(true);
  });
});

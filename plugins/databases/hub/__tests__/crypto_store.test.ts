import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { bundleJournalPath, BundleRollbackError } from '../../../../backend/shared/host/bundle.ts';
import { COMMIT_LOCK_NAME } from '../../../../backend/shared/host/filelock.ts';
import { hooks } from '../../../../backend/shared/host/userfile.ts';
import { discard } from '../../../../backend/shared/lib/log.ts';
import { isLocalHubPathDenied } from '../../../../backend/kernel/access/hubstate.ts';
import { testMachines, localSpec } from '../../../../backend/kernel/testing.ts';
import { loadOrCreateHubKey, openCredentials, sealCredentials } from '../crypto.ts';
import { ConnectionStore } from '../store.ts';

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
    const creds = { password: 'super-secret-password', authSource: 'admin' };
    const sealed = sealCredentials(key, creds, aad);
    expect(JSON.stringify(sealed)).not.toContain(creds.password);
    expect(openCredentials(key, sealed, aad)).toEqual(creds);
    expect(sealCredentials(key, creds, aad).ciphertext).not.toBe(sealed.ciphertext);
    expect(() => openCredentials(randomBytes(32), sealed, aad)).toThrow(/decrypted/);
    for (const changed of [
      { host: 'evil.example' },
      { port: 5433 },
      { engine: 'mysql' },
      { database: 'other' },
      { id: 'db_abcdef0123456789' },
      { username: 'bob' },
    ] as const) {
      expect(() => openCredentials(key, sealed, { ...aad, ...changed })).toThrow(/decrypted/);
    }
    // Tampering with ciphertext fails authentication.
    const rawCt = Buffer.from(sealed.ciphertext, 'base64');
    rawCt[0] ^= 0xff;
    expect(() => openCredentials(key, { ...sealed, ciphertext: rawCt.toString('base64') }, aad)).toThrow(/decrypted/);
  });

  test('loadOrCreateHubKey creates 0600 key, reloads it, and refuses symlinks', () => {
    const dir = tempDir('db-key-');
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

  test('a key created during the first flush wins and is validated before use', () => {
    const dir = tempDir('db-key-');
    const sync = hooks.syncFile;
    const winner = randomBytes(32);
    try {
      for (const [name, value] of [
        ['valid', winner.toString('hex')],
        ['invalid', 'damaged'],
      ] as const) {
        const path = join(dir, name);
        hooks.syncFile = (fd, tmp) => {
          sync(fd, tmp);
          writeFileSync(path, value, { mode: 0o600, flag: 'wx' });
        };
        if (name === 'valid') expect(loadOrCreateHubKey(path)).toEqual(winner);
        else expect(() => loadOrCreateHubKey(path)).toThrow(expect.objectContaining({ code: 'credential_key_invalid' }));
        expect(readFileSync(path, 'utf8')).toBe(value);
      }
    } finally {
      hooks.syncFile = sync;
    }
  });
});

describe('ConnectionStore', () => {
  const stores: ConnectionStore[] = [];
  afterEach(() => {
    for (const store of stores.splice(0)) store.close();
  });
  function open(dir = tempDir('db-store-')) {
    const store = new ConnectionStore({
      metaFile: join(dir, 'databases.json'),
      credentialsFile: join(dir, 'databases-credentials.json'),
      keyFile: join(dir, 'databases.key'),
      logger: discard,
    });
    stores.push(store);
    return store;
  }
  const input = {
    name: 'Primary PG',
    engine: 'postgres',
    host: '127.0.0.1',
    port: 5432,
    database: 'prod',
    username: 'reader',
    password: 'top-secret-pw-99',
    ssl: true,
    readOnly: false,
  } as const;

  test('protects stored secrets and clears them on an endpoint change', () => {
    const dir = tempDir('db-store-');
    const store = open(dir);
    const created = store.create(input);
    expect(created.hasPassword).toBe(true);
    expect(created).not.toHaveProperty('password');
    for (const path of [store.metaFile, store.credentialsFile]) {
      expect(readFileSync(path, 'utf8')).not.toContain(input.password);
      if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    }
    const machine = testMachines([localSpec()]).get('local')!;
    const settingsPath = join(dir, 'settings.json');
    writeFileSync(settingsPath, '{}\n');
    for (const path of [store.credentialsFile, store.keyFile]) {
      expect(isLocalHubPathDenied({ machine, action: 'read', paths: [path], settingsPath })).toBe(true);
    }

    const privateFiles = [store.metaFile, store.credentialsFile, store.keyFile];
    if (process.platform !== 'win32') for (const path of privateFiles) chmodSync(path, 0o644);
    const reopened = open(dir);
    const { id } = created;
    const password = () => reopened.resolve(id).credentials.password;
    expect(reopened.list()).toEqual([created]);
    if (process.platform !== 'win32') for (const path of privateFiles) expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(reopened.reload()).toBe(false);
    expect(password()).toBe(input.password);
    expect(reopened.update(id, { name: 'Renamed PG', readOnly: true }).hasPassword).toBe(true);
    expect(password()).toBe(input.password);
    expect(reopened.update(id, { host: 'attacker.example' }).hasPassword).toBe(false);
    expect(password()).toBeUndefined();
    expect(reopened.update(id, { host: 'db2.internal', password: 'new-password' }).hasPassword).toBe(true);
    expect(password()).toBe('new-password');
    expect(reopened.delete(id)).toBe(true);
    expect(reopened.list()).toEqual([]);
    expect(readFileSync(store.credentialsFile, 'utf8')).not.toContain(id);
  });

  test('invalid metadata or sealed entries keep the last complete list and cannot be overwritten', () => {
    const dir = tempDir('db-damaged-');
    const store = open(dir);
    const summary = store.create(input);
    const meta = readFileSync(store.metaFile, 'utf8');
    const credentials = readFileSync(store.credentialsFile, 'utf8');
    const [entry] = JSON.parse(meta).connections;
    for (const [path, invalid] of [
      [store.metaFile, '{'],
      [store.metaFile, JSON.stringify({ version: 9, connections: [] })],
      [store.metaFile, JSON.stringify({ version: 1, connections: [entry, { id: 'partial' }] })],
      [store.metaFile, JSON.stringify({ version: 1, connections: [entry, entry] })],
      [store.credentialsFile, JSON.stringify({ version: 1, entries: { [summary.id]: { v: 1 } } })],
      [store.credentialsFile, credentials.replace(/"ciphertext": "[^"]+"/, '"ciphertext": "bad"')],
    ] as const) {
      writeFileSync(path, invalid);
      expect(() => store.delete(summary.id)).toThrow();
      store.reload();
      expect(store.list()).toEqual([summary]);
      expect(() => store.create(input)).toThrow();
      expect(() => store.update(summary.id, { name: 'unsafe' })).toThrow();
      expect(() => store.resolve(summary.id)).toThrow();
      expect(() => open(dir).list()).toThrow();
      expect(readFileSync(path, 'utf8')).toBe(invalid);
      writeFileSync(path, path === store.metaFile ? meta : credentials);
      store.reload();
      expect(store.resolve(summary.id).credentials.password).toBe(input.password);
    }
    if (process.platform !== 'win32') {
      // A stat failure blocks the catalog without losing the display rows.
      unlinkSync(store.metaFile);
      symlinkSync(store.metaFile, store.metaFile);
      const closed: string[] = [];
      expect(store.reload((id) => closed.push(id))).toBe(true);
      expect(closed).toEqual([summary.id]);
      expect(store.list()).toEqual([summary]);
      expect(() => store.resolve(summary.id)).toThrow();
      expect(() => store.delete(summary.id)).toThrow();
      unlinkSync(store.metaFile);
      writeFileSync(store.metaFile, meta);
      expect(store.reload()).toBe(true);
      expect(store.resolve(summary.id).credentials.password).toBe(input.password);
    }
  });

  test('a staging failure leaves both files untouched and a rename failure rolls back only our own metadata', () => {
    const dir = tempDir('db-rollback-');
    const store = open(dir);
    const summary = store.create(input);
    const origSync = hooks.syncFile;
    const origRename = hooks.renameFile;
    const outside = JSON.parse(readFileSync(store.metaFile, 'utf8'));
    outside.connections[0].name = 'External edit';

    // 1. Staging (syncFile) failure on the second file never touches metaFile at all.
    let flushes = 0;
    try {
      hooks.syncFile = (fd, path) => {
        if (++flushes === 2) throw new Error('credential stage failed');
        origSync(fd, path);
      };
      expect(() => store.update(summary.id, { host: 'different.example', password: 'replacement' })).toThrow('credential stage failed');
    } finally {
      hooks.syncFile = origSync;
    }
    expect(JSON.parse(readFileSync(store.metaFile, 'utf8')).connections[0].host).toBe('127.0.0.1');
    expect(store.resolve(summary.id).credentials.password).toBe(input.password);

    // 2. Synchronous rename failure on the second file rolls back only our own metadata.
    for (const replace of [false, true]) {
      let renames = 0;
      let hostBeforeFailure: string | undefined;
      try {
        hooks.renameFile = (from, to) => {
          if (++renames !== 2) return origRename(from, to);
          hostBeforeFailure = JSON.parse(readFileSync(store.metaFile, 'utf8')).connections[0].host;
          if (replace) writeFileSync(store.metaFile, JSON.stringify(outside));
          throw new Error('credential write failed');
        };
        expect(() => store.update(summary.id, { host: 'different.example', password: 'replacement' })).toThrow('credential write failed');
      } finally {
        hooks.renameFile = origRename;
      }
      expect(hostBeforeFailure).toBe('different.example');
      if (replace) store.reload();
      for (const copy of [store, open(dir)]) {
        expect(copy.list()).toEqual([replace ? { ...summary, name: 'External edit' } : summary]);
        expect(copy.resolve(summary.id).credentials.password).toBe(input.password);
      }
    }
  });

  test('a crash between metadata rename and credential rename recovers automatically via commit journal without AAD corruption', () => {
    const dir = tempDir('db-crash-recovery-');
    const store = open(dir);
    const summary = store.create(input);
    const origRename = hooks.renameFile;

    // Simulate rename #2 failing AND rollback failing, leaving journal + staged credentials on disk
    // (identical on-disk state to a SIGKILL right between rename #1 and rename #2).
    let renames = 0;
    try {
      hooks.renameFile = (from, to) => {
        renames++;
        if (renames === 2) throw new Error('simulated crash before credential rename');
        if (renames === 3) throw new Error('simulated rollback unavailable');
        origRename(from, to);
      };
      expect(() => store.update(summary.id, { host: 'db2.internal', password: 'rotated-password' })).toThrow(BundleRollbackError);
    } finally {
      hooks.renameFile = origRename;
    }

    // Live store failed closed (blocked), and the journal survived on disk.
    expect(() => store.resolve(summary.id)).toThrow();
    expect(existsSync(bundleJournalPath(dir, 'databases'))).toBe(true);

    // Restarting (or reloading) rolls forward the journal so metadata and AAD-bound credentials match!
    const restarted = open(dir);
    const resolved = restarted.resolve(summary.id);
    expect(resolved.summary.host).toBe('db2.internal');
    expect(resolved.credentials.password).toBe('rotated-password');
    expect(existsSync(bundleJournalPath(dir, 'databases'))).toBe(false);
    expect(readdirSync(dir).sort()).toEqual([COMMIT_LOCK_NAME, 'databases-credentials.json', 'databases.json', 'databases.key'].sort());
  });

  test.skipIf(process.platform === 'win32')('symlink swap to the same inode on credentials file is detected and refused', () => {
    const dir = tempDir('db-symlink-swap-');
    const store = open(dir);
    const summary = store.create(input);
    const moved = join(dir, 'moved-creds.json');
    renameSync(store.credentialsFile, moved);
    symlinkSync(moved, store.credentialsFile);

    expect(() => store.resolve(summary.id)).toThrow();
    expect(() => store.update(summary.id, { name: 'Should fail' })).toThrow();
    expect(store.reload()).toBe(true);
    expect(() => store.resolve(summary.id)).toThrow();
    expect(store.list()).toEqual([summary]);
  });

  test('a missing key cannot be replaced while its encrypted credentials still exist', () => {
    const dir = tempDir('db-restore-');
    const store = open(dir);
    const summary = store.create(input);
    const key = readFileSync(store.keyFile);
    unlinkSync(store.keyFile);
    store.reload();
    expect(store.list()).toEqual([summary]);
    expect(() => store.resolve(summary.id)).toThrow(/key file is missing/);
    expect(() => open(dir).create(input)).toThrow(/key file is missing/);
    expect(existsSync(store.keyFile)).toBe(false);
    writeFileSync(store.keyFile, key, { mode: 0o600 });
    store.reload();
    expect(store.resolve(summary.id).credentials.password).toBe(input.password);
  });
});

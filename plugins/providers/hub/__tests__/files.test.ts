import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { bundleJournalPath, BundleRollbackError } from '../../../../backend/shared/host/bundle.ts';
import { acquireExclusiveLock, COMMIT_LOCK_NAME, lockPathFor, LockTimeoutError } from '../../../../backend/shared/host/filelock.ts';
import { hooks as userfileHooks } from '../../../../backend/shared/host/userfile.ts';
import { discard } from '../../../../backend/shared/lib/log.ts';
import { MemoryModelCache } from '../modelcache.ts';
import { Registry } from '../registry.ts';

const origHooks = { ...userfileHooks };
afterEach(() => {
  Object.assign(userfileHooks, origHooks);
});

function openRegistry(dir: string, logger = discard, lock?: { timeoutMs?: number }) {
  const providersFile = join(dir, 'ai-providers.json');
  const credentialsFile = join(dir, 'ai-credentials.json');
  const reg = new Registry({
    providersFile,
    credentialsFile,
    cache: new MemoryModelCache(),
    logger,
    purposes: [],
    ...(lock ? { lock } : {}),
  });
  return { dir, providersFile, credentialsFile, reg };
}

function makeRegistry() {
  return openRegistry(tempDir('providers-files-'));
}

describe('AI providers paired-file consistency', () => {
  test('create with key rolls forward on restart after BundleRollbackError so provider and key both survive', () => {
    const { dir, credentialsFile, reg } = makeRegistry();
    reg.create({ type: 'openai', name: 'First', apiKey: 'sk-first-0123456789abcd' });

    let renames = 0;
    userfileHooks.renameFile = (from, to) => {
      renames++;
      if (renames === 2) throw new Error('EIO on credentials rename');
      if (renames === 3) throw new Error('EIO on providers rollback');
      origHooks.renameFile(from, to);
    };
    expect(() => reg.create({ type: 'anthropic', name: 'Second', apiKey: 'sk-second-0123456789ab' })).toThrow(BundleRollbackError);
    Object.assign(userfileHooks, origHooks);

    expect(existsSync(bundleJournalPath(dir, 'providers'))).toBe(true);
    // Live registry entered non-writable conflict state until recovery runs.
    expect(() => reg.setKey('first', 'sk-rotated-0123456789a')).toThrow('provider changed');

    // A fresh registry recovers the journal before reading either file.
    const restarted = openRegistry(dir).reg;
    const second = restarted.get('second');
    expect(second?.name).toBe('Second');
    expect(restarted.status(second!)).toEqual({ available: true });
    expect(second?.type === 'anthropic' && restarted.credentials.key('second', second.baseUrl)).toBe('sk-second-0123456789ab');
    expect(readFileSync(credentialsFile, 'utf8')).toContain('sk-second-0123456789ab');
    expect(existsSync(bundleJournalPath(dir, 'providers'))).toBe(false);
    expect(readdirSync(dir).sort()).toEqual([COMMIT_LOCK_NAME, 'ai-credentials.json', 'ai-providers.json']);
  });

  test('remove rolls forward on restart after BundleRollbackError so neither provider nor orphan key remains', () => {
    const { dir, credentialsFile, reg } = makeRegistry();
    const created = reg.create({ type: 'openai', name: 'Work', apiKey: 'sk-work-0123456789abcd' });

    let renames = 0;
    userfileHooks.renameFile = (from, to) => {
      renames++;
      if (renames === 2) throw new Error('EIO on credentials rename');
      if (renames === 3) throw new Error('EIO on providers rollback');
      origHooks.renameFile(from, to);
    };
    expect(() => reg.remove(created.id)).toThrow(BundleRollbackError);
    Object.assign(userfileHooks, origHooks);

    expect(existsSync(bundleJournalPath(dir, 'providers'))).toBe(true);

    const restarted = openRegistry(dir).reg;
    expect(restarted.get(created.id)).toBeUndefined();
    expect(restarted.credentials.key(created.id, 'https://api.openai.com/v1')).toBe('');
    expect(readFileSync(credentialsFile, 'utf8')).not.toContain('sk-work-0123456789abcd');
    expect(existsSync(bundleJournalPath(dir, 'providers'))).toBe(false);
    expect(readdirSync(dir).sort()).toEqual([COMMIT_LOCK_NAME, 'ai-credentials.json', 'ai-providers.json']);
  });

  test('load-time recovery conflict blocks all provider mutations while keeping existing keys readable', () => {
    const { dir, credentialsFile, reg } = makeRegistry();
    const created = reg.create({ type: 'openai', name: 'Work', apiKey: 'sk-work-0123456789abcd' });

    let renames = 0;
    userfileHooks.renameFile = (from, to) => {
      renames++;
      if (renames === 2) throw new Error('EIO on credentials rename');
      if (renames === 3) throw new Error('EIO on providers rollback');
      origHooks.renameFile(from, to);
    };
    expect(() => reg.create({ type: 'anthropic', name: 'Second', apiKey: 'sk-second-0123456789ab' })).toThrow(BundleRollbackError);
    Object.assign(userfileHooks, origHooks);

    // Externally edit unpublished ai-credentials.json so recovery sees a conflict.
    const edited = readFileSync(credentialsFile, 'utf8').replace('sk-work-0123456789abcd', 'sk-external-0123456789');
    writeFileSync(credentialsFile, edited, { mode: 0o600 });

    const logs: string[] = [];
    const restarted = openRegistry(dir, (msg) => logs.push(msg)).reg;
    expect(logs.some((m) => m.includes('ai providers:'))).toBe(true);
    expect(restarted.credentials.key(created.id, 'https://api.openai.com/v1')).toBe('sk-external-0123456789');
    expect(restarted.status(restarted.get(created.id)!)).toEqual({ available: true });
    expect(() => restarted.create({ type: 'openai', name: 'Third' })).toThrow('provider changed');
    expect(() => restarted.update(created.id, { name: 'Renamed' })).toThrow('provider changed');
    expect(() => restarted.setKey(created.id, 'sk-blocked-01234567890')).toThrow('provider changed');
    expect(() => restarted.deleteKey(created.id)).toThrow('provider changed');
    expect(() => restarted.remove(created.id)).toThrow('provider changed');
    expect(existsSync(bundleJournalPath(dir, 'providers'))).toBe(true);

    // Removing the journal and staged files lets reload() clear the conflict block.
    for (const name of readdirSync(dir)) {
      if (name !== 'ai-providers.json' && name !== 'ai-credentials.json' && name !== COMMIT_LOCK_NAME) unlinkSync(join(dir, name));
    }
    expect(restarted.reload()).toBe(true);
    expect(restarted.update(created.id, { name: 'Recovered' }).name).toBe('Recovered');
  });

  test('new provider does not inherit an orphaned credential id', () => {
    const dir = tempDir('providers-files-');
    const credentialsFile = join(dir, 'ai-credentials.json');
    writeFileSync(
      credentialsFile,
      JSON.stringify(
        {
          version: 1,
          keys: {
            work: {
              apiKey: 'sk-orphan-0123456789abcd',
              baseUrl: 'https://api.openai.com/v1',
              setAt: '2026-01-01T00:00:00.000Z',
            },
          },
        },
        null,
        2,
      ) + '\n',
      { mode: 0o600 },
    );

    const { reg } = openRegistry(dir);
    expect(reg.get('work')).toBeUndefined();
    const created = reg.create({ type: 'openai', name: 'Work' });
    expect(created.id).not.toBe('work');
    expect(reg.status(created)).toEqual({ available: false, reason: 'auth_required' });
    expect(reg.credentials.key(created.id, 'https://api.openai.com/v1')).toBe('');
  });

  test.skipIf(process.platform === 'win32')('symlink swap to the same inode on ai-credentials.json is detected and refused', () => {
    const { dir, credentialsFile, reg } = makeRegistry();
    const created = reg.create({ type: 'openai', name: 'Work', apiKey: 'sk-work-0123456789abcd' });
    const moved = join(dir, 'moved-creds.json');
    renameSync(credentialsFile, moved);
    symlinkSync(moved, credentialsFile);

    expect(reg.credentials.reload()).toBe(true);
    expect(reg.status(reg.get(created.id)!)).toMatchObject({ available: false, reason: 'auth_required' });
    expect(() => reg.setKey(created.id, 'sk-new-0123456789abcd')).toThrow('provider changed');
    expect(readFileSync(moved, 'utf8')).toContain('sk-work-0123456789abcd');
  });

  test('rejects mismatched directories or single-file disk configuration so paired commits never fall back without rollback', () => {
    const dirA = tempDir('providers-dir-a-');
    const dirB = tempDir('providers-dir-b-');
    expect(
      () =>
        new Registry({
          providersFile: join(dirA, 'ai-providers.json'),
          credentialsFile: join(dirB, 'ai-credentials.json'),
          cache: new MemoryModelCache(),
          logger: discard,
          purposes: [],
        }),
    ).toThrow(/same directory/);
    expect(
      () =>
        new Registry({
          providersFile: join(dirA, 'ai-providers.json'),
          credentialsFile: '',
          cache: new MemoryModelCache(),
          logger: discard,
          purposes: [],
        }),
    ).toThrow(/both be set or both empty/);
  });

  test('keyless remove, setKey, and deleteKey all serialize under the shared paired-file lock domain', () => {
    const dir = tempDir('providers-lock-');
    const { reg, providersFile, credentialsFile } = openRegistry(dir, discard, { timeoutMs: 0 });
    const keyless = reg.create({ type: 'openai', name: 'Keyless' });
    const keyed = reg.create({ type: 'openai', name: 'Keyed', apiKey: 'sk-keyed-0123456789abcd' });

    const lockPath = lockPathFor(providersFile);
    expect(lockPathFor(credentialsFile)).toBe(lockPath);

    const holder = acquireExclusiveLock(lockPath, { timeoutMs: 0 });
    try {
      expect(() => reg.remove(keyless.id)).toThrow(LockTimeoutError);
      expect(() => reg.setKey(keyless.id, 'sk-new-0123456789abcdef')).toThrow(LockTimeoutError);
      expect(() => reg.deleteKey(keyed.id)).toThrow(LockTimeoutError);
    } finally {
      holder.release();
    }

    // Nothing was mutated while the lock was held; releasing it lets all operations proceed.
    expect(reg.get(keyless.id)).toBeDefined();
    expect(reg.credentials.hasRecord(keyless.id)).toBe(false);
    expect(reg.credentials.hasRecord(keyed.id)).toBe(true);

    reg.remove(keyless.id);
    expect(reg.get(keyless.id)).toBeUndefined();
    expect(reg.deleteKey(keyed.id)).toBe(true);
    reg.setKey(keyed.id, 'sk-rotated-0123456789ab');
    expect(reg.credentials.key(keyed.id, 'https://api.openai.com/v1')).toBe('sk-rotated-0123456789ab');
  });

  test('prunes orphaned credentials on load when both files exist and are writable, but leaves partial credentials untouched', () => {
    const dir = tempDir('providers-prune-');
    const providersFile = join(dir, 'ai-providers.json');
    const credentialsFile = join(dir, 'ai-credentials.json');
    writeFileSync(
      providersFile,
      JSON.stringify(
        {
          version: 1,
          providers: [{ id: 'live', type: 'openai', name: 'Live', baseUrl: 'https://api.openai.com/v1', enabled: true }],
        },
        null,
        2,
      ) + '\n',
      { mode: 0o600 },
    );
    writeFileSync(
      credentialsFile,
      JSON.stringify(
        {
          version: 1,
          keys: {
            live: { apiKey: 'sk-live-0123456789abcdef', baseUrl: 'https://api.openai.com/v1', setAt: '2026-01-01T00:00:00.000Z' },
            orphan: { apiKey: 'sk-orphan-0123456789abcd', baseUrl: 'https://api.openai.com/v1', setAt: '2026-01-01T00:00:00.000Z' },
          },
        },
        null,
        2,
      ) + '\n',
      { mode: 0o600 },
    );

    const logs: string[] = [];
    const { reg } = openRegistry(dir, (msg) => logs.push(msg));
    expect(reg.credentials.hasRecord('live')).toBe(true);
    expect(reg.credentials.hasRecord('orphan')).toBe(false);
    expect(reg.credentials.key('live', 'https://api.openai.com/v1')).toBe('sk-live-0123456789abcdef');
    const onDisk = JSON.parse(readFileSync(credentialsFile, 'utf8')) as { keys: Record<string, unknown> };
    expect(Object.keys(onDisk.keys)).toEqual(['live']);
    expect(logs.some((m) => m.includes('orphan'))).toBe(true);

    // Partial/unwritable credentials file: do not modify on disk and do not reuse the orphaned id.
    const partialDir = tempDir('providers-prune-partial-');
    writeFileSync(join(partialDir, 'ai-providers.json'), JSON.stringify({ version: 1, providers: [] }, null, 2) + '\n', { mode: 0o600 });
    const partialRaw =
      JSON.stringify(
        {
          version: 1,
          keys: {
            orphan: { apiKey: 'sk-orphan-0123456789abcd', baseUrl: 'https://api.openai.com/v1', setAt: '2026-01-01T00:00:00.000Z' },
            broken: { apiKey: '' },
          },
        },
        null,
        2,
      ) + '\n';
    writeFileSync(join(partialDir, 'ai-credentials.json'), partialRaw, { mode: 0o600 });

    const { reg: partialReg } = openRegistry(partialDir);
    expect(readFileSync(join(partialDir, 'ai-credentials.json'), 'utf8')).toBe(partialRaw);
    expect(partialReg.credentials.hasRecord('orphan')).toBe(true);
  });
});

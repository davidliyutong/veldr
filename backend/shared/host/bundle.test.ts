import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { extended } from '#shared/testdata/extended.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { bundleJournalPath, BundleRollbackError, commitBundle, recoverBundle } from './bundle.ts';
import { lockPathFor, LockTimeoutError } from './filelock.ts';
import { hooks, missing, read, stat } from './userfile.ts';

const temp = () => tempDir('bundle-');
const original = { ...hooks };
afterEach(() => {
  Object.assign(hooks, original);
});

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

describe('commitBundle & recoverBundle', () => {
  test('commits multiple files atomically with 0600 permissions and leaves no journal or temp files', () => {
    const dir = temp();
    const a = join(dir, 'a.json');
    const b = join(dir, 'b.json');

    const [sigA, sigB] = commitBundle({
      dir,
      bundleId: 'pair',
      entries: [
        { path: a, data: '{"a":1}\n', expected: missing, private: true },
        { path: b, data: '{"b":1}\n', expected: missing, private: true },
      ],
    });
    expect(sigA!.exists).toBe(true);
    expect(sigB!.exists).toBe(true);
    expect(read(a, { private: true }).data?.toString()).toBe('{"a":1}\n');
    expect(read(b, { private: true }).data?.toString()).toBe('{"b":1}\n');
    if (process.platform !== 'win32') {
      expect(fs.statSync(a).mode & 0o777).toBe(0o600);
      expect(fs.statSync(b).mode & 0o777).toBe(0o600);
    }
    expect(fs.readdirSync(dir).sort()).toEqual(['a.json', 'b.json']);
  });

  test('a staging failure on the second file leaves all targets untouched and cleans up temp files', () => {
    const dir = temp();
    const a = join(dir, 'a.json');
    const b = join(dir, 'b.json');
    const [sigA, sigB] = commitBundle({
      dir,
      bundleId: 'pair',
      entries: [
        { path: a, data: '{"v":1}\n', expected: missing, private: true },
        { path: b, data: '{"v":1}\n', expected: missing, private: true },
      ],
    });

    let syncs = 0;
    hooks.syncFile = (fd, p) => {
      if (++syncs === 2) throw new Error('ENOSPC');
      original.syncFile(fd, p);
    };

    expect(() =>
      commitBundle({
        dir,
        bundleId: 'pair',
        entries: [
          { path: a, data: '{"v":2}\n', expected: sigA!, private: true, rollbackData: '{"v":1}\n' },
          { path: b, data: '{"v":2}\n', expected: sigB!, private: true, rollbackData: '{"v":1}\n' },
        ],
      }),
    ).toThrow('ENOSPC');

    expect(fs.readFileSync(a, 'utf8')).toBe('{"v":1}\n');
    expect(fs.readFileSync(b, 'utf8')).toBe('{"v":1}\n');
    expect(fs.readdirSync(dir).sort()).toEqual(['a.json', 'b.json']);
  });

  test('a rename failure on the second file rolls back only our own first file and never overwrites external edits', () => {
    const dir = temp();
    const a = join(dir, 'a.json');
    const b = join(dir, 'b.json');
    let [sigA, sigB] = commitBundle({
      dir,
      bundleId: 'pair',
      entries: [
        { path: a, data: '{"v":1}\n', expected: missing, private: true },
        { path: b, data: '{"v":1}\n', expected: missing, private: true },
      ],
    });

    // Case 1: second rename fails, first file still ours -> rolled back to v1.
    let renames = 0;
    let rolledBack = false;
    hooks.renameFile = (from, to) => {
      if (++renames === 2) throw new Error('EIO on second rename');
      original.renameFile(from, to);
    };
    expect(() =>
      commitBundle({
        dir,
        bundleId: 'pair',
        entries: [
          { path: a, data: '{"v":2}\n', expected: sigA!, private: true, rollbackData: '{"v":1}\n' },
          { path: b, data: '{"v":2}\n', expected: sigB!, private: true, rollbackData: '{"v":1}\n' },
        ],
        onRollback: (idx, sig) => {
          if (idx === 0 && sig.exists) {
            sigA = sig;
            rolledBack = true;
          }
        },
      }),
    ).toThrow('EIO on second rename');
    expect(rolledBack).toBe(true);
    expect(fs.readFileSync(a, 'utf8')).toBe('{"v":1}\n');
    expect(fs.readFileSync(b, 'utf8')).toBe('{"v":1}\n');
    expect(fs.readdirSync(dir).sort()).toEqual(['a.json', 'b.json']);

    // Case 2: external editor replaces first file right before second rename fails -> external edit kept.
    renames = 0;
    hooks.renameFile = (from, to) => {
      if (++renames === 2) {
        fs.writeFileSync(a, '{"v":"external"}\n');
        throw new Error('EIO on second rename');
      }
      original.renameFile(from, to);
    };
    expect(() =>
      commitBundle({
        dir,
        bundleId: 'pair',
        entries: [
          { path: a, data: '{"v":3}\n', expected: sigA!, private: true, rollbackData: '{"v":1}\n' },
          { path: b, data: '{"v":3}\n', expected: sigB!, private: true, rollbackData: '{"v":1}\n' },
        ],
      }),
    ).toThrow('EIO on second rename');
    expect(fs.readFileSync(a, 'utf8')).toBe('{"v":"external"}\n');
    expect(fs.readFileSync(b, 'utf8')).toBe('{"v":1}\n');
    expect(fs.readdirSync(dir).sort()).toEqual(['a.json', 'b.json']);
  });

  test('when rollback also fails, throws BundleRollbackError and leaves journal intact for crash recovery', () => {
    const dir = temp();
    const a = join(dir, 'a.json');
    const b = join(dir, 'b.json');
    const [sigA, sigB] = commitBundle({
      dir,
      bundleId: 'pair',
      entries: [
        { path: a, data: '{"v":1}\n', expected: missing, private: true },
        { path: b, data: '{"v":1}\n', expected: missing, private: true },
      ],
    });

    let renames = 0;
    hooks.renameFile = (from, to) => {
      renames++;
      if (renames === 2) throw new Error('EIO on second rename');
      if (renames === 3) throw new Error('EIO on rollback');
      original.renameFile(from, to);
    };

    expect(() =>
      commitBundle({
        dir,
        bundleId: 'pair',
        entries: [
          { path: a, data: '{"v":2}\n', expected: sigA!, private: true, rollbackData: '{"v":1}\n' },
          { path: b, data: '{"v":2}\n', expected: sigB!, private: true, rollbackData: '{"v":1}\n' },
        ],
      }),
    ).toThrow(BundleRollbackError);

    // Journal and second staged file survive so restart recovery can roll forward cleanly!
    Object.assign(hooks, original);
    expect(fs.existsSync(bundleJournalPath(dir, 'pair'))).toBe(true);
    const rec = recoverBundle(dir, 'pair');
    expect(rec.status).toBe('committed');
    expect(fs.readFileSync(a, 'utf8')).toBe('{"v":2}\n');
    expect(fs.readFileSync(b, 'utf8')).toBe('{"v":2}\n');
    expect(fs.readdirSync(dir).sort()).toEqual(['a.json', 'b.json']);
  });

  test('recoverBundle refuses to overwrite an external edit to the unpublished target and keeps journal and staged files', () => {
    const dir = temp();
    const a = join(dir, 'a.json');
    const b = join(dir, 'b.json');
    const [sigA, sigB] = commitBundle({
      dir,
      bundleId: 'pair',
      entries: [
        { path: a, data: '{"v":1}\n', expected: missing, private: true },
        { path: b, data: '{"v":1}\n', expected: missing, private: true },
      ],
    });

    let renames = 0;
    hooks.renameFile = (from, to) => {
      renames++;
      if (renames === 2) throw new Error('EIO on second rename');
      if (renames === 3) throw new Error('EIO on rollback');
      original.renameFile(from, to);
    };
    expect(() =>
      commitBundle({
        dir,
        bundleId: 'pair',
        entries: [
          { path: a, data: '{"v":2}\n', expected: sigA!, private: true, rollbackData: '{"v":1}\n' },
          { path: b, data: '{"v":2}\n', expected: sigB!, private: true, rollbackData: '{"v":1}\n' },
        ],
      }),
    ).toThrow(BundleRollbackError);
    Object.assign(hooks, original);

    const journalPath = bundleJournalPath(dir, 'pair');
    const journalBefore = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as { entries: { staged: string }[] };
    const stagedB = join(dir, journalBefore.entries[1]!.staged);
    expect(fs.existsSync(stagedB)).toBe(true);

    // Externally edit the unpublished target before recovery runs.
    fs.writeFileSync(b, '{"v":"external-b"}\n', { mode: 0o600 });

    const rec = recoverBundle(dir, 'pair');
    expect(rec.status).toBe('conflict');
    expect(fs.readFileSync(a, 'utf8')).toBe('{"v":2}\n');
    expect(fs.readFileSync(b, 'utf8')).toBe('{"v":"external-b"}\n');
    expect(fs.existsSync(journalPath)).toBe(true);
    expect(fs.existsSync(stagedB)).toBe(true);
  });

  test('recoverBundle reports conflict (not aborted) and retains recovery files when the already-published target is edited externally', () => {
    const dir = temp();
    const a = join(dir, 'a.json');
    const b = join(dir, 'b.json');
    const [sigA, sigB] = commitBundle({
      dir,
      bundleId: 'pair',
      entries: [
        { path: a, data: '{"v":1}\n', expected: missing, private: true },
        { path: b, data: '{"v":1}\n', expected: missing, private: true },
      ],
    });

    let renames = 0;
    hooks.renameFile = (from, to) => {
      renames++;
      if (renames === 2) throw new Error('EIO on second rename');
      if (renames === 3) throw new Error('EIO on rollback');
      original.renameFile(from, to);
    };
    expect(() =>
      commitBundle({
        dir,
        bundleId: 'pair',
        entries: [
          { path: a, data: '{"v":2}\n', expected: sigA!, private: true, rollbackData: '{"v":1}\n' },
          { path: b, data: '{"v":2}\n', expected: sigB!, private: true, rollbackData: '{"v":1}\n' },
        ],
      }),
    ).toThrow(BundleRollbackError);
    Object.assign(hooks, original);

    const journalPath = bundleJournalPath(dir, 'pair');
    const journalBefore = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as { entries: { staged: string }[] };
    const stagedB = join(dir, journalBefore.entries[1]!.staged);
    expect(fs.existsSync(stagedB)).toBe(true);

    // Externally edit the already-published target before recovery runs.
    fs.writeFileSync(a, '{"v":"external-a"}\n', { mode: 0o600 });

    const rec = recoverBundle(dir, 'pair');
    expect(rec.status).toBe('conflict');
    expect(fs.readFileSync(a, 'utf8')).toBe('{"v":"external-a"}\n');
    expect(fs.readFileSync(b, 'utf8')).toBe('{"v":1}\n');
    expect(fs.existsSync(journalPath)).toBe(true);
    expect(fs.existsSync(stagedB)).toBe(true);
  });

  test('post-publish verification failure keeps the journal without rolling back earlier targets so recovery commits', () => {
    const dir = temp();
    const a = join(dir, 'a.json');
    const b = join(dir, 'b.json');
    const [sigA, sigB] = commitBundle({
      dir,
      bundleId: 'pair',
      entries: [
        { path: a, data: '{"v":1}\n', expected: missing, private: true },
        { path: b, data: '{"v":1}\n', expected: missing, private: true },
      ],
    });

    let renamedB = false;
    hooks.renameFile = (from, to) => {
      original.renameFile(from, to);
      if (to === b) renamedB = true;
    };

    const realLstatSync = fs.lstatSync;
    let injectedEio = false;
    const lstatSpy = spyOn(fs, 'lstatSync').mockImplementation(((path: fs.PathLike, options?: unknown) => {
      if (renamedB && !injectedEio && path === b) {
        injectedEio = true;
        throw Object.assign(new Error('EIO: i/o error, lstat'), { code: 'EIO' });
      }
      return realLstatSync(path, options as Parameters<typeof fs.lstatSync>[1]);
    }) as typeof fs.lstatSync);

    let thrown: unknown;
    try {
      commitBundle({
        dir,
        bundleId: 'pair',
        entries: [
          { path: a, data: '{"v":2}\n', expected: sigA!, private: true, rollbackData: '{"v":1}\n' },
          { path: b, data: '{"v":2}\n', expected: sigB!, private: true, rollbackData: '{"v":1}\n' },
        ],
      });
    } catch (err) {
      thrown = err;
    } finally {
      lstatSpy.mockRestore();
      Object.assign(hooks, original);
    }

    expect(injectedEio).toBe(true);
    expect(thrown).toBeInstanceOf(BundleRollbackError);
    expect(((thrown as BundleRollbackError).causeError as NodeJS.ErrnoException).code).toBe('EIO');
    expect(fs.existsSync(bundleJournalPath(dir, 'pair'))).toBe(true);
    expect(fs.readFileSync(a, 'utf8')).toBe('{"v":2}\n');
    expect(fs.readFileSync(b, 'utf8')).toBe('{"v":2}\n');

    const rec = recoverBundle(dir, 'pair');
    expect(rec).toEqual({ status: 'committed', files: [a, b] });
    expect(fs.readFileSync(a, 'utf8')).toBe('{"v":2}\n');
    expect(fs.readFileSync(b, 'utf8')).toBe('{"v":2}\n');
    expect(fs.readdirSync(dir).sort()).toEqual(['a.json', 'b.json']);
  });

  test('external edit after journal write aborts before overwriting the second target and rolls back the first', () => {
    const dir = temp();
    const a = join(dir, 'a.json');
    const b = join(dir, 'b.json');
    const [sigA, sigB] = commitBundle({
      dir,
      bundleId: 'pair',
      entries: [
        { path: a, data: '{"v":1}\n', expected: missing, private: true },
        { path: b, data: '{"v":1}\n', expected: missing, private: true },
      ],
    });

    const journalPath = bundleJournalPath(dir, 'pair');
    let edited = false;
    hooks.syncDir = (d) => {
      original.syncDir(d);
      if (!edited && fs.existsSync(journalPath)) {
        edited = true;
        fs.writeFileSync(b, '{"v":"external-b"}\n', { mode: 0o600 });
      }
    };

    const rolledBack: number[] = [];
    expect(() =>
      commitBundle({
        dir,
        bundleId: 'pair',
        entries: [
          { path: a, data: '{"v":2}\n', expected: sigA!, private: true, rollbackData: '{"v":1}\n' },
          { path: b, data: '{"v":2}\n', expected: sigB!, private: true, rollbackData: '{"v":1}\n' },
        ],
        changed: () => new Error('bundle changed'),
        onRollback: (index) => {
          rolledBack.push(index);
        },
      }),
    ).toThrow('bundle changed');

    expect(edited).toBe(true);
    expect(rolledBack).toEqual([0]);
    expect(fs.readFileSync(a, 'utf8')).toBe('{"v":1}\n');
    expect(fs.readFileSync(b, 'utf8')).toBe('{"v":"external-b"}\n');
    expect(fs.existsSync(journalPath)).toBe(false);
    expect(fs.readdirSync(dir).sort()).toEqual(['a.json', 'b.json']);
  });

  test('commitBundle shares the per-target lock domain with single-file writes', () => {
    const dir = temp();
    const providers = join(dir, 'ai-providers.json');
    const creds = join(dir, 'ai-credentials.json');
    const fixedNow = 1_700_000_000_000;
    const now = () => fixedNow;

    const lockPath = lockPathFor(providers);
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, host: hostname(), token: 'live-holder', at: now() }) + '\n', {
      mode: 0o600,
    });

    expect(() =>
      commitBundle({
        dir,
        bundleId: 'providers',
        entries: [
          { path: providers, data: '{"version":1,"providers":[]}\n', expected: missing, private: false },
          { path: creds, data: '{"version":1,"keys":{}}\n', expected: missing, private: true },
        ],
        lock: { timeoutMs: 0, now },
      }),
    ).toThrow(LockTimeoutError);

    expect(fs.existsSync(providers)).toBe(false);
    expect(fs.existsSync(creds)).toBe(false);
  });

  test('recoverBundle rolls forward after simulated crash between rename #1 and rename #2', () => {
    const dir = temp();
    const a = join(dir, 'a.json');
    const b = join(dir, 'b.json');
    fs.writeFileSync(a, '{"v":1}\n', { mode: 0o600 });
    fs.writeFileSync(b, '{"v":1}\n', { mode: 0o600 });

    // Simulate process killed after renaming a.json to v2 while b.json's staged file is still pending.
    const stagedB = '.b.json-aabbccddeeff';
    fs.writeFileSync(a, '{"v":2}\n', { mode: 0o600 });
    fs.writeFileSync(join(dir, stagedB), '{"v":2}\n', { mode: 0o600 });
    const stB = fs.lstatSync(join(dir, stagedB), { bigint: true });
    fs.writeFileSync(
      bundleJournalPath(dir, 'pair'),
      JSON.stringify({
        version: 1,
        bundle: 'pair',
        entries: [
          {
            target: 'a.json',
            staged: '.a.json-112233445566',
            stagedDev: '0',
            stagedIno: '0',
            sha256: sha256('{"v":2}\n'),
            prior: { kind: 'file', sha256: sha256('{"v":1}\n') },
            private: true,
          },
          {
            target: 'b.json',
            staged: stagedB,
            stagedDev: stB.dev.toString(),
            stagedIno: stB.ino.toString(),
            sha256: sha256('{"v":2}\n'),
            prior: { kind: 'file', sha256: sha256('{"v":1}\n') },
            private: true,
          },
        ],
      }),
      { mode: 0o600 },
    );

    const rec = recoverBundle(dir, 'pair');
    expect(rec).toEqual({ status: 'committed', files: [a, b] });
    expect(fs.readFileSync(a, 'utf8')).toBe('{"v":2}\n');
    expect(fs.readFileSync(b, 'utf8')).toBe('{"v":2}\n');
    expect(fs.readdirSync(dir).sort()).toEqual(['a.json', 'b.json']);
  });

  test('recoverBundle aborts cleanly when no target was published and staged files are missing, and reports conflict on unrecoverable partial state', () => {
    const dir = temp();
    const a = join(dir, 'a.json');
    const b = join(dir, 'b.json');
    fs.writeFileSync(a, '{"v":1}\n', { mode: 0o600 });
    fs.writeFileSync(b, '{"v":1}\n', { mode: 0o600 });

    // Case 1: neither target published and staged files missing -> abort cleanly, keep v1.
    fs.writeFileSync(
      bundleJournalPath(dir, 'pair'),
      JSON.stringify({
        version: 1,
        bundle: 'pair',
        entries: [
          {
            target: 'a.json',
            staged: '.a.json-missing1',
            stagedDev: '0',
            stagedIno: '0',
            sha256: sha256('{"v":2}\n'),
            prior: { kind: 'file', sha256: sha256('{"v":1}\n') },
            private: true,
          },
          {
            target: 'b.json',
            staged: '.b.json-missing2',
            stagedDev: '0',
            stagedIno: '0',
            sha256: sha256('{"v":2}\n'),
            prior: { kind: 'file', sha256: sha256('{"v":1}\n') },
            private: true,
          },
        ],
      }),
      { mode: 0o600 },
    );
    expect(recoverBundle(dir, 'pair').status).toBe('aborted');
    expect(fs.readFileSync(a, 'utf8')).toBe('{"v":1}\n');
    expect(fs.readFileSync(b, 'utf8')).toBe('{"v":1}\n');
    expect(fs.existsSync(bundleJournalPath(dir, 'pair'))).toBe(false);

    // Case 2: a.json already published to v2, but staged b.json is missing -> conflict (fail closed).
    fs.writeFileSync(a, '{"v":2}\n', { mode: 0o600 });
    fs.writeFileSync(
      bundleJournalPath(dir, 'pair'),
      JSON.stringify({
        version: 1,
        bundle: 'pair',
        entries: [
          {
            target: 'a.json',
            staged: '.a.json-gone',
            stagedDev: '0',
            stagedIno: '0',
            sha256: sha256('{"v":2}\n'),
            prior: { kind: 'file', sha256: sha256('{"v":1}\n') },
            private: true,
          },
          {
            target: 'b.json',
            staged: '.b.json-gone',
            stagedDev: '0',
            stagedIno: '0',
            sha256: sha256('{"v":2}\n'),
            prior: { kind: 'file', sha256: sha256('{"v":1}\n') },
            private: true,
          },
        ],
      }),
      { mode: 0o600 },
    );
    expect(recoverBundle(dir, 'pair').status).toBe('conflict');
    expect(fs.readFileSync(a, 'utf8')).toBe('{"v":2}\n');
    expect(fs.readFileSync(b, 'utf8')).toBe('{"v":1}\n');

    // Case 3: corrupt journal -> conflict.
    fs.writeFileSync(bundleJournalPath(dir, 'pair'), '{not json', { mode: 0o600 });
    expect(recoverBundle(dir, 'pair').status).toBe('conflict');
  });

  test.skipIf(process.platform === 'win32')('refuses symlinked private targets and symlinked journals', () => {
    const dir = temp();
    const real = join(dir, 'real.json');
    const a = join(dir, 'a.json');
    const b = join(dir, 'b.json');
    fs.writeFileSync(real, '{"real":true}\n', { mode: 0o600 });
    fs.symlinkSync(real, a);

    expect(() =>
      commitBundle({
        dir,
        bundleId: 'pair',
        entries: [
          { path: a, data: '{"v":2}\n', expected: missing, private: true },
          { path: b, data: '{"v":2}\n', expected: missing, private: true },
        ],
      }),
    ).toThrow(/non-regular file/);
    expect(fs.readFileSync(real, 'utf8')).toBe('{"real":true}\n');
    expect(fs.existsSync(b)).toBe(false);

    fs.unlinkSync(a);
    fs.symlinkSync(real, bundleJournalPath(dir, 'pair'));
    expect(recoverBundle(dir, 'pair').status).toBe('conflict');
  });

  extended('cross-process commitBundle never interleaves paired files from two writers', async () => {
    const dir = temp();
    const a = join(dir, 'a.json');
    const b = join(dir, 'b.json');
    commitBundle({
      dir,
      bundleId: 'pair',
      entries: [
        { path: a, data: JSON.stringify({ gen: 0, writer: 'init' }), expected: missing, private: true },
        { path: b, data: JSON.stringify({ gen: 0, writer: 'init' }), expected: missing, private: true },
      ],
    });

    const worker = join(dir, 'bundle-worker.ts');
    const bundleUrl = new URL('./bundle.ts', import.meta.url).href;
    const userfileUrl = new URL('./userfile.ts', import.meta.url).href;
    fs.writeFileSync(
      worker,
      `
      import { commitBundle } from ${JSON.stringify(bundleUrl)};
      import { read } from ${JSON.stringify(userfileUrl)};
      const [dir, a, b, writer] = Bun.argv.slice(2);
      for (let i = 1; i <= 8; i++) {
        for (let attempt = 0; attempt < 20; attempt++) {
          const ra = read(a, { private: true });
          const rb = read(b, { private: true });
          const curA = JSON.parse(ra.data!.toString('utf8'));
          const curB = JSON.parse(rb.data!.toString('utf8'));
          if (curA.gen !== curB.gen || curA.writer !== curB.writer) {
            throw new Error('TORN PAIR OBSERVED: ' + JSON.stringify({ curA, curB }));
          }
          const payload = JSON.stringify({ gen: curA.gen + 1, writer });
          try {
            commitBundle({
              dir,
              bundleId: 'pair',
              entries: [
                { path: a, data: payload, expected: ra.sig, private: true, rollbackData: ra.data! },
                { path: b, data: payload, expected: rb.sig, private: true, rollbackData: rb.data! },
              ],
            });
            break;
          } catch (e) {
            if ((e as Error).message === 'file changed') continue;
            throw e;
          }
        }
      }
      `,
    );

    const p1 = Bun.spawn([process.execPath, worker, dir, a, b, 'W1'], { stdout: 'pipe', stderr: 'pipe' });
    const p2 = Bun.spawn([process.execPath, worker, dir, a, b, 'W2'], { stdout: 'pipe', stderr: 'pipe' });
    const [c1, c2] = await Promise.all([p1.exited, p2.exited]);
    expect(c1).toBe(0);
    expect(c2).toBe(0);

    const finalA = JSON.parse(fs.readFileSync(a, 'utf8'));
    const finalB = JSON.parse(fs.readFileSync(b, 'utf8'));
    expect(finalA).toEqual(finalB);
    expect(finalA.gen).toBe(16);
    expect(stat(a, { private: true }).exists).toBe(true);
    expect(fs.existsSync(bundleJournalPath(dir, 'pair'))).toBe(false);
  });
});

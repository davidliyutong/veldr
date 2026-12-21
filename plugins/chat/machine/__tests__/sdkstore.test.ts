// The Agent SDK on a machine, with tarballs made by the test and a registry
// on loopback (never the real SDK, never the network): a tarball is checked
// against the pinned integrity before anything is unpacked, only the files
// pinned are unpacked, a link leaving the directory refuses the archive,
// the entry's own digest is checked again before each load, the chat host
// loads it from there, and versions unused for 14 days go.
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { create } from '../../../../backend/shared/testdata/vendor/tar.ts';
import { ChatProtoError, Code } from '../../../../backend/shared/proto/chatproto/index.ts';
import { CLAUDE_SDK, SDK_DIR, sdkDir, type NpmTarball } from '../../shared/claudesdk.ts';
import { tempDir } from './claude/testing.ts';
import { installedSdk } from '../../../../backend/hosts/machine/sdk.ts';
import {
  ACTIVE_SDK_PIN_FILE,
  normalizeSdkPin,
  readActiveSdkPin,
  sameSdkPin,
  SDK_RETENTION_MS,
  SDK_STAGING_MS,
  sdkPinKey,
  SdkStore,
  writeActiveSdkPin,
} from '../sdkstore.ts';
import { FAKE_ENTRY, fakeRegistry, fakeSdk } from './testdata/sdk.ts';

const stops: Array<() => void> = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
});

const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: '/nonexistent' };
const sig = () => AbortSignal.timeout(20_000);
async function* chunks(b: Buffer, size = 4096): AsyncGenerator<Buffer> {
  for (let i = 0; i < b.length; i += size) yield b.subarray(i, i + size);
}
const failure = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    return (e as Error).message;
  }
  return 'no error';
};

describe('the store', () => {
  test('an upload checked against the pinned integrity is installed: only the files pinned, the entry the pinned one', async () => {
    const dir = tempDir('sdk-');
    const f = await fakeSdk(dir);
    const store = new SdkStore({ base: join(dir, 'base'), logger: () => {}, pin: f.pin });
    expect(await store.installed()).toBe(false);
    await store.receive(chunks(f.bytes));
    expect(await store.installed()).toBe(true);
    expect(readdirSync(store.dir).sort()).toEqual(['LICENSE.md', 'README.md', 'package.json', 'sdk.mjs']);
    expect(store.dir).toBe(join(dir, 'base', SDK_DIR, '9.9.9'));
    // Nothing staged is left beside it.
    expect(readdirSync(join(dir, 'base', SDK_DIR))).toEqual(['9.9.9']);
  });

  test('a tarball that is not the pinned one is refused before anything is unpacked', async () => {
    const dir = tempDir('sdk-');
    const f = await fakeSdk(dir);
    const store = new SdkStore({ base: join(dir, 'base'), logger: () => {}, pin: f.pin });
    const tampered = Buffer.from(f.bytes);
    tampered[tampered.length - 20] ^= 0xff;
    expect(await failure(store.receive(chunks(tampered)))).toContain('is not the pinned');
    expect(existsSync(store.dir)).toBe(false);
    expect(readdirSync(join(dir, 'base', SDK_DIR))).toEqual([]);
    // The pinned integrity, another entry: refused once unpacked, nothing
    // put in place.
    const other = await fakeSdk(dir, { version: '9.9.8', entry: 'export const query = 1;\n' });
    const s2 = new SdkStore({ base: join(dir, 'base2'), logger: () => {}, pin: { ...other.pin, entrySha256: f.pin.entrySha256 } });
    expect(await failure(s2.receive(chunks(other.bytes)))).toContain('its sdk.mjs is not the pinned one');
    expect(existsSync(s2.dir)).toBe(false);
  });

  test('a link leaving the directory refuses the archive', async () => {
    const dir = tempDir('sdk-');
    const f = await fakeSdk(dir, { link: '../../../etc/passwd' });
    const store = new SdkStore({ base: join(dir, 'base'), logger: () => {}, pin: f.pin });
    expect(await failure(store.receive(chunks(f.bytes)))).toContain('a link leaving the release');
    expect(existsSync(store.dir)).toBe(false);
  });

  test("the machine's own download from a registry, bounded; a failed one installs nothing", async () => {
    const dir = tempDir('sdk-');
    const f = await fakeSdk(dir);
    const reg = fakeRegistry({ files: new Map([[f.pin.file, f.bytes]]) });
    stops.push(reg.stop);
    const store = new SdkStore({ base: join(dir, 'base'), logger: () => {}, pin: f.pin });
    expect(await failure(store.fetch(`${reg.url}/@fake/sdk/-/missing.tgz`, { env, signal: sig() }))).toContain('download');
    expect(existsSync(store.dir)).toBe(false);
    await store.fetch(`${reg.url}/@fake/sdk/-/${f.pin.file}`, { env, signal: sig() });
    expect(await store.installed()).toBe(true);
    // Installed: not fetched again.
    const n = reg.hits.length;
    await store.fetch(`${reg.url}/@fake/sdk/-/${f.pin.file}`, { env, signal: sig() });
    expect(reg.hits.length).toBe(n);
    expect(
      await failure(
        new SdkStore({ base: join(dir, 'b3'), logger: () => {}, pin: f.pin }).fetch('file:///etc/passwd', { env, signal: sig() }),
      ),
    ).toContain('bad download URL');
  });

  test('a version unused for 14 days goes, what an interrupted install left after a day; a use keeps it', async () => {
    const dir = tempDir('sdk-');
    const f = await fakeSdk(dir);
    const base = join(dir, 'base');
    const store = new SdkStore({ base, logger: () => {}, pin: f.pin });
    await store.receive(chunks(f.bytes));
    const root = join(base, SDK_DIR);
    mkdirSync(join(root, '0.0.1'));
    mkdirSync(join(root, '.install-1-abc'));
    const now = Date.now();
    const ago = (ms: number) => new Date(now - ms);
    utimesSync(join(root, '0.0.1'), ago(SDK_RETENTION_MS + 1000), ago(SDK_RETENTION_MS + 1000));
    utimesSync(join(root, '.install-1-abc'), ago(SDK_STAGING_MS + 1000), ago(SDK_STAGING_MS + 1000));
    utimesSync(store.dir, ago(SDK_RETENTION_MS - 60_000), ago(SDK_RETENTION_MS - 60_000));
    await store.prune(new Date(now));
    expect(readdirSync(root)).toEqual(['9.9.9']);
    // Unused past the retention: it goes too.
    utimesSync(store.dir, ago(SDK_RETENTION_MS + 1000), ago(SDK_RETENTION_MS + 1000));
    await store.prune(new Date(now));
    expect(readdirSync(root)).toEqual([]);
  });

  test('install unpacks custom entry even when omitted from pin.files', async () => {
    const dir = tempDir('sdk-custom-entry-');
    const src = join(dir, 'src');
    const pkg = join(src, 'package');
    mkdirSync(pkg, { recursive: true });
    const entryText = "export const query = () => 'custom-entry';\n";
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@fake/sdk', version: '9.1.0', type: 'module', main: 'custom.mjs' }));
    writeFileSync(join(pkg, 'LICENSE.md'), 'MIT\n');
    writeFileSync(join(pkg, 'README.md'), '# custom\n');
    writeFileSync(join(pkg, 'custom.mjs'), entryText);
    const tgz = join(dir, 'fake-sdk-9.1.0.tgz');
    await create({ gzip: true, cwd: src, file: tgz, portable: true }, ['package']);
    const bytes = readFileSync(tgz);
    const pin: NpmTarball = {
      name: '@fake/sdk',
      version: '9.1.0',
      file: 'fake-sdk-9.1.0.tgz',
      integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
      entry: 'custom.mjs',
      entrySha256: createHash('sha256').update(entryText).digest('hex'),
      // Deliberately omit custom.mjs from files to verify install() always keeps pin.entry.
      files: ['package.json', 'LICENSE.md', 'README.md'],
    };
    const base = join(dir, 'base');
    const store = new SdkStore({ base, logger: () => {}, pin });
    await store.receive(chunks(bytes));
    expect(await store.installed()).toBe(true);
    expect(readdirSync(store.dir).sort()).toEqual(['LICENSE.md', 'README.md', 'custom.mjs', 'package.json']);
  });

  test('normalizeSdkPin validates npm package name and rejects invalid non-undefined files', async () => {
    const dir = tempDir('sdk-norm-');
    const { pin } = await fakeSdk(dir);

    expect(normalizeSdkPin(pin)).toEqual(pin);
    // Omitted optional name and files fall back to CLAUDE_SDK defaults.
    const { name: _n, files: _f, ...minimal } = pin;
    expect(normalizeSdkPin(minimal)).toEqual({ ...pin, name: CLAUDE_SDK.name, files: CLAUDE_SDK.files });

    // Invalid package names are rejected instead of falling back.
    for (const badName of ['', 'UPPER/pkg', '@scope/../../evil', '../escape', 'a/b/c', 'pkg?x=1', 'a'.repeat(129), 42, null]) {
      expect(normalizeSdkPin({ ...pin, name: badName })).toBeUndefined();
    }

    // Invalid non-undefined files are rejected instead of silently falling back to CLAUDE_SDK.files.
    for (const badFiles of [
      [],
      'sdk.mjs',
      null,
      123,
      Array.from({ length: 33 }, (_, i) => `f${i}.mjs`),
      ['package.json', '../evil.mjs'],
      ['package.json', 'sub/file.mjs'],
      ['package.json', 123],
    ]) {
      expect(normalizeSdkPin({ ...pin, files: badFiles })).toBeUndefined();
    }
  });

  test('sameSdkPin and sdkPinKey incorporate all pin fields', async () => {
    const dir = tempDir('sdk-key-');
    const { pin } = await fakeSdk(dir);
    const variants: NpmTarball[] = [
      { ...pin, name: '@other/sdk' },
      { ...pin, version: '9.9.8' },
      { ...pin, file: 'other-9.9.9.tgz' },
      { ...pin, integrity: 'sha512-' + createHash('sha512').update('other').digest('base64') },
      { ...pin, entry: 'alt.mjs' },
      { ...pin, entrySha256: 'a'.repeat(64) },
      { ...pin, files: ['package.json', 'sdk.mjs'] },
      { ...pin, files: ['sdk.mjs', 'package.json', 'LICENSE.md', 'README.md'] },
    ];
    expect(sameSdkPin(pin, { ...pin, files: [...pin.files] })).toBe(true);
    expect(sdkPinKey(pin)).toBe(sdkPinKey({ ...pin, files: [...pin.files] }));
    for (const v of variants) {
      expect(sameSdkPin(pin, v)).toBe(false);
      expect(sdkPinKey(pin)).not.toBe(sdkPinKey(v));
    }
  });

  test('writeActiveSdkPin handles concurrent writes safely and cleans up temp files on error', async () => {
    const dir = tempDir('sdk-pin-');
    const base = join(dir, 'base');
    const f1 = await fakeSdk(join(dir, 'a'), { version: '9.1.1', entry: 'export const v = 1;\n' });
    const f2 = await fakeSdk(join(dir, 'b'), { version: '9.1.2', entry: 'export const v = 2;\n' });

    // Run 20 concurrent writes; unique nonces + wx flag avoid collisions and leave zero temp files.
    await Promise.all(Array.from({ length: 20 }, (_, i) => writeActiveSdkPin(base, i % 2 === 0 ? f1.pin : f2.pin)));
    const active = await readActiveSdkPin(base);
    expect(active && (sameSdkPin(active, f1.pin) || sameSdkPin(active, f2.pin))).toBe(true);
    expect(readdirSync(base)).toEqual([ACTIVE_SDK_PIN_FILE]);

    // Error cleanup: make destination a directory so rename fails and verify no .tmp file leaks.
    const errBase = join(dir, 'errbase');
    mkdirSync(join(errBase, ACTIVE_SDK_PIN_FILE), { recursive: true });
    await expect(writeActiveSdkPin(errBase, f1.pin)).rejects.toThrow();
    expect(readdirSync(errBase)).toEqual([ACTIVE_SDK_PIN_FILE]);
  });

  test('concurrent installs across separate SdkStore instances for the same (base, version) serialize cleanly', async () => {
    const dir = tempDir('sdk-lock-');
    const base = join(dir, 'base');
    const f1 = await fakeSdk(join(dir, 'v1'), { version: '9.9.9', entry: "export const marker = 'one';\n" });
    const f2 = await fakeSdk(join(dir, 'v2'), { version: '9.9.9', entry: "export const marker = 'two';\n" });
    const s1 = new SdkStore({ base, logger: () => {}, pin: f1.pin });
    const s2 = new SdkStore({ base, logger: () => {}, pin: f2.pin });

    // Trigger many overlapping installs targeting the same directory with different digests.
    await Promise.all([
      s1.receive(chunks(f1.bytes, 256)),
      s2.receive(chunks(f2.bytes, 256)),
      s1.receive(chunks(f1.bytes, 256)),
      s2.receive(chunks(f2.bytes, 256)),
    ]);

    // The final state matches the last serialized install (f2) with no leftover staging directories.
    expect(await s2.installed()).toBe(true);
    expect(readdirSync(join(base, SDK_DIR))).toEqual(['9.9.9']);
  });
});

describe('the load', () => {
  test('the chat host loads the installed version, its entry checked again; it counts as a use', async () => {
    const dir = tempDir('sdk-');
    const f = await fakeSdk(dir);
    const base = join(dir, 'base');
    const missing = await installedSdk(base, f.pin)
      .load()
      .catch((e: unknown) => e);
    expect(missing).toBeInstanceOf(ChatProtoError);
    expect((missing as ChatProtoError).code).toBe(Code.SdkUnavailable);
    expect((missing as ChatProtoError).message).toContain('@fake/sdk 9.9.9 is not on this machine');
    await new SdkStore({ base, logger: () => {}, pin: f.pin }).receive(chunks(f.bytes));
    const old = new Date(Date.now() - 86_400_000);
    utimesSync(sdkDir(base, f.pin), old, old);
    const m = (await installedSdk(base, f.pin).load()) as unknown as { query: () => string; marker: string };
    expect(m.query()).toBe('the fake SDK');
    expect(m.marker).toBe('fake-sdk');
    // The load counts as a use: retention counts from it.
    expect(Date.now() - statSync(sdkDir(base, f.pin)).mtimeMs).toBeLessThan(60_000);
    // An entry changed on disk is not loaded.
    writeFileSync(join(sdkDir(base, f.pin), 'sdk.mjs'), FAKE_ENTRY + '// changed\n');
    const changed = await installedSdk(base, f.pin)
      .load()
      .catch((e: unknown) => e);
    expect((changed as ChatProtoError).code).toBe(Code.SdkUnavailable);
  });

  test('installedSdk busts ESM module cache when entrySha256 changes for the same version path', async () => {
    const dir = tempDir('sdk-esm-');
    const base = join(dir, 'base');
    const f1 = await fakeSdk(join(dir, 'v1'), { version: '9.9.9', entry: "export const marker = 'digest-one';\n" });
    const f2 = await fakeSdk(join(dir, 'v2'), { version: '9.9.9', entry: "export const marker = 'digest-two';\n" });

    const loader = installedSdk(base);
    await new SdkStore({ base, logger: () => {}, pin: f1.pin }).receive(chunks(f1.bytes));
    await writeActiveSdkPin(base, f1.pin);
    const m1 = (await loader.load()) as unknown as { marker: string };
    expect(m1.marker).toBe('digest-one');

    // Replace the same version directory with a new entrySha256 and update active pin.
    await new SdkStore({ base, logger: () => {}, pin: f2.pin }).receive(chunks(f2.bytes));
    await writeActiveSdkPin(base, f2.pin);
    const m2 = (await loader.load()) as unknown as { marker: string };
    expect(m2.marker).toBe('digest-two');
  });
});

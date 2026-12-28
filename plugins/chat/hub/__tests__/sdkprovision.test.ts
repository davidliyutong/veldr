// The Agent SDK's way to a machine, the hub and the machine side through
// the wire (the kernel's own call and open), with tarballs made by the test
// and a registry on loopback (never the real SDK, never the network): the
// machine's own download, else the hub's upload from an operator's
// directory, its cache or its own download; every copy checked against the
// pinned integrity; sdk_unavailable saying what each source said.
import * as transport from '../../../../backend/kernel/agent.ts';
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Machine } from '../../../../backend/kernel/machines/machine.ts';
import { defineMachine } from '../../../../backend/machine/feature.ts';
import { machineOf, rig, type Rig } from '../../../../backend/machine/testing.ts';
import type { Session } from '../../../../backend/kernel/machines/transport/session.ts';
import { CLAUDE_SDK, sdkDir, type NpmTarball } from '../../shared/claudesdk.ts';
import { chatMachine } from '../../machine/index.ts';
import { tempDir } from '../../machine/__tests__/claude/testing.ts';
import { fakeSdk, fakeRegistry, type FakeSdk } from '../../machine/__tests__/testdata/sdk.ts';
import { chatProtocol } from '../../protocol.ts';
import { SDK_AUDIT_EVENT, SDK_FAILURE_MS, SDK_RECHECK_MS, SdkProvision, readRegular } from '../sdkprovision.ts';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const sig = () => AbortSignal.timeout(30_000);

/** A machine serving the chat feature, pinned to f. */
async function sdkMachine(pin: NpmTarball): Promise<{ r: Rig; m: Machine; base: string }> {
  const r = await rig({ features: [chatMachine({ sdkPin: pin })] });
  cleanups.push(() => r.close());
  return { r, m: machine(r.session, 'm1'), base: r.dirs.base };
}

/** The kernel's machine of session s, as SdkProvision sees one. */
const machine = (s: Session, id: string): Machine =>
  Object.assign(machineOf(s), { id, label: `machine ${id}`, connected: true, live: () => s }) as unknown as Machine;

/** A hub pinned to a tarball made here, a registry that serves it (or
 * nothing, or other bytes under its name), an operator's directory with
 * seed in it. */
async function setup(
  o: {
    refuse?: (ua: string) => boolean;
    hang?: (ua: string) => boolean;
    offline?: boolean;
    seed?: Buffer | 'pinned';
    serve?: 'pinned' | 'nothing' | Buffer;
    now?: () => number;
    loadMs?: number;
  } = {},
) {
  const dir = tempDir('sdkp-');
  const f = await fakeSdk(dir);
  const served = o.serve === 'nothing' ? null : o.serve === undefined || o.serve === 'pinned' ? f.bytes : o.serve;
  const files = new Map(served ? [[f.pin.file, served]] : []);
  const reg = fakeRegistry({ files, refuse: o.refuse, hang: o.hang });
  cleanups.push(reg.stop);
  const seedDir = join(dir, 'seed');
  mkdirSync(seedDir);
  const seedBytes = o.seed === 'pinned' ? f.bytes : o.seed;
  if (seedBytes) writeFileSync(join(seedDir, f.pin.file), seedBytes);
  const logs: string[] = [];
  const p = new SdkProvision({
    transport,
    pin: f.pin,
    registry: reg.url,
    seedDirs: [seedDir],
    cacheDir: join(dir, 'cache'),
    offline: o.offline ?? false,
    logger: (l) => logs.push(l),
    now: o.now,
    loadMs: o.loadMs,
  });
  // The audit records the asks write.
  const audits: Array<Record<string, unknown>> = [];
  const audit = (event: string, fields: Record<string, unknown>) => void audits.push({ event, ...fields });
  return { dir, f, reg, files, p, logs, seedDir, audits, audit };
}

const isCurl = (ua: string) => /^(curl|wget)\//i.test(ua);

const installed = (base: string, f: FakeSdk) => existsSync(join(sdkDir(base, f.pin), 'sdk.mjs'));

const failure = async (p: Promise<unknown>): Promise<{ code: string; message: string }> => {
  try {
    await p;
  } catch (e) {
    return { code: (e as { code?: string }).code ?? '', message: (e as Error).message };
  }
  return { code: 'no error', message: '' };
};

// Exercises the in-process POSIX machine rig (unix sockets, curl/tar).
describe.skipIf(process.platform === 'win32')('the Agent SDK on a machine', () => {
  test('the machine downloads it itself; the hub fetches nothing, and asks no more on that session for an hour', async () => {
    let now = Date.now();
    const { f, reg, p, audits, audit } = await setup({ now: () => now });
    const { m, base } = await sdkMachine(f.pin);
    await p.ensure(m, sig(), { audit });
    expect(installed(base, f)).toBe(true);
    expect(reg.hits.length).toBe(1);
    expect(isCurl(reg.hits[0]!)).toBe(true);
    expect(audits).toEqual([{ event: SDK_AUDIT_EVENT, plugin: 'chat', machine: 'm1', source: 'machine', ok: true }]);
    rmSync(sdkDir(base, f.pin), { recursive: true });
    await p.ensure(m, sig(), { audit });
    expect(reg.hits.length).toBe(1);
    // An hour later the machine is asked again, and installs what went.
    now += SDK_RECHECK_MS;
    await p.ensure(m, sig(), { audit });
    expect(installed(base, f)).toBe(true);
    expect(reg.hits.length).toBe(2);
    // A machine that has it already installs nothing: no record.
    now += SDK_RECHECK_MS;
    await p.ensure(m, sig(), { audit });
    expect(reg.hits.length).toBe(2);
    expect(audits.map((a) => `${a.source} ${a.ok}`)).toEqual(['machine true', 'machine true']);
  });

  test('a machine that cannot download it gets it from the hub, which downloads it once and keeps it', async () => {
    const { f, reg, p, dir, audits, audit } = await setup({ refuse: isCurl });
    const one = await sdkMachine(f.pin);
    await p.ensure(one.m, sig(), { audit });
    expect(installed(one.base, f)).toBe(true);
    expect(reg.hits.filter((ua) => !isCurl(ua))).toHaveLength(1);
    expect(existsSync(join(dir, 'cache', f.pin.file))).toBe(true);
    // Another machine: from the hub's cache.
    const two = await sdkMachine(f.pin);
    await p.ensure(two.m, sig(), { audit });
    expect(installed(two.base, f)).toBe(true);
    expect(reg.hits.filter((ua) => !isCurl(ua))).toHaveLength(1);
    expect(audits.map((a) => `${a.source} ${a.ok}`)).toEqual(['download true', 'download true']);
    // A hub started again: from its cache.
    const again = new SdkProvision({ transport, pin: f.pin, registry: reg.url, cacheDir: join(dir, 'cache'), logger: () => {} });
    const three = await sdkMachine(f.pin);
    await again.ensure(three.m, sig(), { audit });
    expect(installed(three.base, f)).toBe(true);
    expect(audits.at(-1)).toMatchObject({ source: 'cache', ok: true });
  });

  test("offline, the machines are not asked to download it: the hub uploads an operator's directory's copy", async () => {
    const { f, reg, p, audits, audit } = await setup({ offline: true, seed: 'pinned', serve: 'nothing' });
    const { m, base } = await sdkMachine(f.pin);
    await p.ensure(m, sig(), { audit });
    expect(installed(base, f)).toBe(true);
    expect(reg.hits).toEqual([]);
    expect(audits).toEqual([{ event: SDK_AUDIT_EVENT, plugin: 'chat', machine: 'm1', source: 'seed', ok: true }]);
  });

  test('a copy that is not the pinned one is refused wherever it comes from: sdk_unavailable, saying what each source said', async () => {
    const other = await fakeSdk(tempDir('sdkp-'), { entry: 'export const query = 2;\n' });
    const { f, p, logs, audits, audit } = await setup({ seed: other.bytes, serve: 'nothing' });
    const { m, base } = await sdkMachine(f.pin);
    const e = await failure(p.ensure(m, sig(), { audit }));
    expect(e.code).toBe('sdk_unavailable');
    expect(audits).toEqual([
      expect.objectContaining({
        event: SDK_AUDIT_EVENT,
        machine: 'm1',
        source: 'download',
        ok: false,
        error: expect.stringContaining('could not be installed'),
      }),
    ]);
    expect(e.message).toContain('the machine could not download it');
    expect(e.message).toContain(`the seed directory's ${f.pin.file} was refused`);
    expect(e.message).toContain('the hub could not download');
    expect(e.message).toContain(`put ${f.pin.file} into a --seed-dir`);
    expect(installed(base, f)).toBe(false);
    expect(logs.join('\n')).toContain('could not be installed on machine m1');
  });

  test('other bytes under the pinned name in the registry are refused by the machine and by the hub, and not cached', async () => {
    const other = await fakeSdk(tempDir('sdkp-'), { entry: 'export const query = 3;\n' });
    const { f, p, dir } = await setup({ serve: other.bytes });
    const { m, base } = await sdkMachine(f.pin);
    const e = await failure(p.ensure(m, sig()));
    expect(e.code).toBe('sdk_unavailable');
    expect(e.message).toContain('is not the pinned');
    expect(installed(base, f)).toBe(false);
    expect(existsSync(join(dir, 'cache', f.pin.file))).toBe(false);
  });

  test('a registry with credentials is refused: the machines would get them on their command lines', () => {
    for (const registry of ['https://u:p@mirror.example/npm', 'https://mirror.example/npm?token=x', 'https://mirror.example/npm#y'])
      expect(() => new SdkProvision({ transport, registry, cacheDir: '/nonexistent', logger: () => {} })).toThrow(
        /user information|query|fragment/,
      );
  });

  // A directory or absent file under the pinned name in an operator's
  // directory is not a regular copy.
  test('readRegular refuses directories and returns null when absent', async () => {
    const dir = tempDir('sdkp-reg-');
    const sub = join(dir, 'subdir');
    mkdirSync(sub);
    expect(await failure(readRegular(sub, 1 << 20))).toEqual({ code: '', message: 'not a regular file' });
    expect(await readRegular(join(dir, 'absent.tgz'), 1 << 20)).toBeNull();
  });

  // A FIFO (or another file that is not a regular one) under the pinned
  // name in an operator's directory is refused at once, never waited on:
  // the next source is used.
  test.skipIf(!process.env.EXTENDED_TESTS || process.platform === 'win32')(
    "a FIFO in an operator's directory is refused at once; the next source is used",
    async () => {
      const { f, reg, p, seedDir, logs, audits, audit } = await setup({ refuse: isCurl });
      const fifo = join(seedDir, f.pin.file);
      expect(spawnSync('/usr/bin/mkfifo', [fifo]).status).toBe(0);
      const started = Date.now();
      expect(await failure(readRegular(fifo, 1 << 20))).toEqual({ code: '', message: 'not a regular file' });
      const { m, base } = await sdkMachine(f.pin);
      await p.ensure(m, AbortSignal.timeout(10_000), { audit });
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(installed(base, f)).toBe(true);
      expect(reg.hits.filter((ua) => !isCurl(ua))).toHaveLength(1);
      expect(logs.join('\n')).toContain('not a regular file');
      expect(audits.at(-1)).toMatchObject({ source: 'download', ok: true });
    },
  );

  // The hub's load of its tarball, which every machine that needs it
  // shares, is bounded: one that does not settle (a download that hangs)
  // is dropped, and the next ask loads it anew.
  test("the hub's load that does not settle is dropped; the next ask loads it anew", async () => {
    let hang = true;
    const { f, reg, p } = await setup({ refuse: isCurl, hang: () => hang, loadMs: 80 });
    const { m, base } = await sdkMachine(f.pin);
    const e = await failure(p.ensure(m, sig()));
    expect(e.code).toBe('sdk_unavailable');
    expect(e.message).toContain("the hub's own copy was not ready within");
    expect(installed(base, f)).toBe(false);
    hang = false;
    await p.ensure(m, sig(), { retry: true });
    expect(installed(base, f)).toBe(true);
    expect(reg.hits.filter((ua) => !isCurl(ua)).length).toBe(2);
  });

  // A file in the hub's cache that is not the pinned one is refused and
  // removed: online the hub downloads it again, offline the machine gets
  // none.
  test("a tampered copy in the hub's cache is refused and removed; the next source is used", async () => {
    const other = await fakeSdk(tempDir('sdkp-'), { entry: 'export const query = 4;\n' });
    const { f, reg, p, dir, logs, audits, audit } = await setup({ refuse: isCurl });
    const cached = join(dir, 'cache', f.pin.file);
    mkdirSync(join(dir, 'cache'));
    writeFileSync(cached, other.bytes);
    const { m, base } = await sdkMachine(f.pin);
    await p.ensure(m, sig(), { audit });
    expect(installed(base, f)).toBe(true);
    expect(logs.join('\n')).toContain(`${cached} refused`);
    expect(reg.hits.filter((ua) => !isCurl(ua))).toHaveLength(1);
    expect(readFileSync(cached).equals(f.bytes)).toBe(true);
    expect(audits.at(-1)).toMatchObject({ source: 'download', ok: true });

    const off = new SdkProvision({
      transport,
      pin: f.pin,
      registry: reg.url,
      cacheDir: join(dir, 'cache'),
      offline: true,
      logger: () => {},
    });
    writeFileSync(cached, other.bytes);
    const two = await sdkMachine(f.pin);
    const e = await failure(off.ensure(two.m, sig(), { audit }));
    expect(e.code).toBe('sdk_unavailable');
    expect(existsSync(cached)).toBe(false);
    expect(installed(two.base, f)).toBe(false);
    expect(audits.at(-1)).toMatchObject({ source: 'cache', ok: false });
  });

  // A failure holds on the agent session for SDK_FAILURE_MS for the asks
  // without retry (a page's subscription): they fail without asking the
  // machine or any source; one with retry (a new chat) asks; past the window
  // every one does. A caller that left is no failure.
  test('a failure holds for a while on the same agent session, but for a retry', async () => {
    let now = Date.now();
    const { f, reg, p } = await setup({ serve: 'nothing', now: () => now });
    const { m } = await sdkMachine(f.pin);
    // The caller leaving: nothing is remembered.
    const ac = new AbortController();
    ac.abort();
    await failure(p.ensure(m, ac.signal));
    const hits = reg.hits.length;
    // The machine's download and the hub's: both refused.
    expect((await failure(p.ensure(m, sig()))).code).toBe('sdk_unavailable');
    expect(reg.hits.length).toBe(hits + 2);
    const again = await failure(p.ensure(m, sig()));
    expect(again.code).toBe('sdk_unavailable');
    expect(reg.hits.length).toBe(hits + 2);
    expect((await failure(p.ensure(m, sig(), { retry: true }))).code).toBe('sdk_unavailable');
    expect(reg.hits.length).toBe(hits + 4);
    now += SDK_FAILURE_MS;
    expect((await failure(p.ensure(m, sig()))).code).toBe('sdk_unavailable');
    expect(reg.hits.length).toBe(hits + 6);
  });

  // Older nodes strip unknown `pin` and return `{ installed: true }` without `version`:
  // accepted when hub uses compiled CLAUDE_SDK, refused with sdk_unavailable (never
  // cached as ready) when hub asks for an overridden pin or receives a version mismatch.
  test('older node omitting version is accepted for compiled CLAUDE_SDK but refused for overridden pins', async () => {
    const dir = tempDir('sdkp-compat-');
    const f = await fakeSdk(dir);

    const legacyFeature = defineMachine(chatProtocol, () => ({
      actions: {
        open: async () => {
          throw new Error('unexpected open');
        },
        restart: async () => {
          throw new Error('unexpected restart');
        },
        sdk: async () => ({ installed: true }),
        sdkUpload: async () => {},
        runtime: async () => ({ ready: false }),
        runtimeUpload: async () => {},
      },
    }));
    const rLegacy = await rig({ features: [legacyFeature] });
    cleanups.push(() => rLegacy.close());
    const mLegacy = machine(rLegacy.session, 'legacy');

    // 1. Compiled CLAUDE_SDK on legacy node: succeeds and caches ready.
    const compiled = new SdkProvision({ transport, cacheDir: join(dir, 'cache1'), offline: true, logger: () => {} });
    await compiled.ensure(mLegacy, sig());
    expect(compiled.cachedStatus('legacy')).toMatchObject({ state: 'ready', version: CLAUDE_SDK.version });

    // 2. Overridden version pin on legacy node: fails explicitly with sdk_unavailable and never caches ready.
    const audits: Array<Record<string, unknown>> = [];
    const overridden = new SdkProvision({
      transport,
      resolvePin: () => f.pin,
      cacheDir: join(dir, 'cache2'),
      offline: true,
      logger: () => {},
    });
    const err = await failure(overridden.ensure(mLegacy, sig(), { audit: (event, fields) => void audits.push({ event, ...fields }) }));
    expect(err.code).toBe('sdk_unavailable');
    expect(err.message).toContain('does not support dynamic SDK pins');
    expect(overridden.cachedStatus('legacy')).toMatchObject({
      state: 'failed',
      version: f.pin.version,
      errorCode: 'sdk_unavailable',
    });
    expect(audits.at(-1)).toMatchObject({ event: SDK_AUDIT_EVENT, machine: 'legacy', ok: false });

    // 3. Same version as compiled CLAUDE_SDK but different entrySha256 on legacy node: also refused.
    const digestOverride: NpmTarball = { ...CLAUDE_SDK, entrySha256: 'a'.repeat(64) };
    const overriddenDigest = new SdkProvision({
      transport,
      resolvePin: () => digestOverride,
      cacheDir: join(dir, 'cache3'),
      offline: true,
      logger: () => {},
    });
    const errDigest = await failure(overriddenDigest.ensure(mLegacy, sig()));
    expect(errDigest.code).toBe('sdk_unavailable');
    expect(overriddenDigest.cachedStatus('legacy')).toMatchObject({ state: 'failed', errorCode: 'sdk_unavailable' });

    // 4. Node returning a mismatched version string: refused with sdk_unavailable.
    const wrongVerFeature = defineMachine(chatProtocol, () => ({
      actions: {
        open: async () => {
          throw new Error('unexpected open');
        },
        restart: async () => {
          throw new Error('unexpected restart');
        },
        sdk: async () => ({ installed: true, version: '0.0.1' }),
        sdkUpload: async () => {},
        runtime: async () => ({ ready: false }),
        runtimeUpload: async () => {},
      },
    }));
    const rWrong = await rig({ features: [wrongVerFeature] });
    cleanups.push(() => rWrong.close());
    const mWrong = machine(rWrong.session, 'wrong');
    const errWrong = await failure(overridden.ensure(mWrong, sig()));
    expect(errWrong.code).toBe('sdk_unavailable');
    expect(errWrong.message).toContain('reported SDK version 0.0.1, expected 9.9.9');
    expect(overridden.cachedStatus('wrong')).toMatchObject({ state: 'failed', errorCode: 'sdk_unavailable' });

    // 5. Modern chatMachine with default compiled pin accepts dynamic override and returns version.
    const files = new Map([[f.pin.file, f.bytes]]);
    const reg = fakeRegistry({ files });
    cleanups.push(reg.stop);
    const rModern = await rig({ features: [chatMachine()] });
    cleanups.push(() => rModern.close());
    const mModern = machine(rModern.session, 'modern');
    let now = Date.now();
    const dynamicProv = new SdkProvision({
      transport,
      resolvePin: () => f.pin,
      registry: reg.url,
      cacheDir: join(dir, 'cache4'),
      logger: () => {},
      now: () => now,
    });
    await dynamicProv.ensure(mModern, sig());
    expect(dynamicProv.cachedStatus('modern')).toMatchObject({ state: 'ready', version: f.pin.version });
    expect(installed(rModern.dirs.base, f)).toBe(true);
    // Recheck after SDK_RECHECK_MS verifies already-installed branch also returns version.
    now += SDK_RECHECK_MS;
    await dynamicProv.ensure(mModern, sig());
    expect(dynamicProv.cachedStatus('modern')).toMatchObject({ state: 'ready', version: f.pin.version });
  });
});

// Install a small executable through real SSH scripts and a loopback release.
// Only tests that run a node need a packaged host. The SSH stand-in executes
// the same commands in a private home. SSH -W can forward a manifest request
// to a local TLS server, but the hub must authenticate the server itself.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';
import { SUMS } from '#shared/artifacts/release.ts';
import { AGENT_DIR, env as brandEnv, HUB_BIN } from '#shared/lib/brand.ts';
import { nativeDevFile } from '#shared/lib/nativefile.ts';
import { dirsFor } from '#shared/host/hostdirs.ts';
import { Reader } from '#shared/lib/streamio.ts';
import { ChunkWriter, Op, readLine, type Reply } from '#shared/proto/agentproto/index.ts';
import { closeStream } from '#shared/proto/yamux.ts';
import { archiveMember, archiveName, bareName, buildVersion, type MachineBuild } from './builds.ts';
import { deployCode } from './errors.ts';
import { dialNode, installBuild } from './local.ts';
import { ownFile, Release, type ReleaseOptions } from './release.ts';
import type { Session } from './session.ts';
import {
  BUILDS_SCRIPT,
  DownloadFailures,
  INSTALL_EXIT_LOCK_BUSY,
  INSTALL_EXIT_NO_SPACE,
  LOCK_HELPERS,
  PROBE_SCRIPT,
  checkRuntimeRuns,
  counted,
  dialSSH,
  installRemote,
  installScript,
  placeBuild,
  parseBuilds,
  parseProbe,
  runResumableUpload,
  setMachineDownloadLimit,
  setUploadTimeouts,
  type Installs,
  type SSHOptions,
} from './ssh.ts';

const supported = process.platform === 'linux' || process.platform === 'darwin';
const key = `${process.platform}-${process.arch === 'x64' ? 'amd64' : process.arch}`;
let work = '';
const instance = 'dev';
const NATIVE_ADDON = brandEnv('NATIVE_ADDON');
const nativeAddon = process.env[NATIVE_ADDON] || join(import.meta.dir, '../../../../dist/native', nativeDevFile('native'));
const saved = {
  HOME: process.env.HOME,
  PATH: process.env.PATH,
  BUN_OPTIONS: process.env.BUN_OPTIONS,
  BUN_CONFIG_VERBOSE_FETCH: process.env.BUN_CONFIG_VERBOSE_FETCH,
  BUN_INSPECT: process.env.BUN_INSPECT,
  BUN_INSPECT_NOTIFY: process.env.BUN_INSPECT_NOTIFY,
  [NATIVE_ADDON]: process.env[NATIVE_ADDON],
};
const PROXY_ENV = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'].flatMap((k) => [k, k.toLowerCase()]);
const savedProxyEnv = new Map<string, string | undefined>();
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
let exePath = '';
let exe: Buffer = Buffer.alloc(0);
let archive: Buffer = Buffer.alloc(0);
let goodSums = '';
let releaseURL = '';
let release: Server | undefined;
let tlsRelease: HttpsServer | undefined;
const homes: string[] = [];

/** What the release serves, to the machine (curl, wget) and to the hub
 * (its fetch) apart: bytes, 404, a stream that does not end, or one that
 * trickles a byte every 100 ms. */
type Body = Buffer | string | 404 | 'flood' | 'trickle';
const serve: { hostArchive: Body; hubArchive: Body; hostSums: Body; hubSums: Body } = {
  hostArchive: 404,
  hubArchive: 404,
  hostSums: 404,
  hubSums: 404,
};
function reset() {
  Object.assign(serve, { hostArchive: archive, hubArchive: archive, hostSums: goodSums, hubSums: goodSums });
}

/** The release's archive of the platform's executable. */
function archiveOf(bytes: Buffer): Buffer {
  const d = mkdtempSync(join(work, 'a-'));
  mkdirSync(join(d, bareName(key)));
  writeFileSync(join(d, archiveMember(key)), bytes, { mode: 0o755 });
  const r = spawnSync('tar', ['-czf', '-', '-C', d, bareName(key)], { maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`tar: ${r.stderr}`);
  return r.stdout;
}
const sumsOf = (o: { exe: string; archive: string }) => `${o.archive}  ${archiveName(key)}\n${o.exe}  ${archiveMember(key)}\n`;

/** The tools a machine has besides curl and wget, linked into a directory
 * of their own with extra (name: path), for a PATH without the others. */
function tools(extra: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(work, 'tools-'));
  for (const t of [
    'sh',
    'cat',
    'gunzip',
    'gzip',
    'tar',
    'mkdir',
    'chmod',
    'mv',
    'rm',
    'cut',
    'find',
    'id',
    'uname',
    'grep',
    'ls',
    'head',
    'wc',
    'tr',
    'shasum',
    'sha256sum',
    'openssl',
    'getconf',
    'ldd',
    'env',
    'true',
    'sleep',
    'perl',
  ])
    for (const d of ['/bin', '/usr/bin', '/sbin', '/usr/sbin'])
      if (existsSync(join(d, t)) && !existsSync(join(dir, t))) symlinkSync(join(d, t), join(dir, t));
  for (const [name, path] of Object.entries(extra)) {
    rmSync(join(dir, name), { force: true });
    symlinkSync(path, join(dir, name));
  }
  return dir;
}

/** The machine's wget, when this host has one. */
const WGET = ['/opt/homebrew/bin/wget', '/usr/local/bin/wget', '/usr/bin/wget', '/bin/wget'].find((p) => existsSync(p));

/** The stand-in's ssh -W: where it forwards (TUNNEL holds a port, or
 * "refuse"), each request written down beside it. */
let FORWARD = '';
let TUNNEL = '';
const tunnelled = () => (existsSync(`${TUNNEL}.log`) ? readFileSync(`${TUNNEL}.log`, 'utf8').trim().split('\n') : []);

/** A home of its own, with an ssh that runs the remote command there with
 * PATH path (default: this one's). */
function machine(path = saved.PATH ?? '/usr/bin:/bin'): string {
  const home = mkdtempSync(join(work, 'h'));
  homes.push(home);
  const bin = join(home, '.ssh-bin');
  mkdirSync(bin);
  // ssh -W host:port forwards (forward.js) as tunnel says: a port of this
  // host, or a refusal as an sshd that forbids forwarding gives one.
  writeFileSync(
    join(bin, 'ssh'),
    `#!/bin/sh\nfwd=\nwhile [ "$1" != "--" ]; do [ "$1" = -W ] && fwd=$2; shift; done\n` +
      `[ -n "$fwd" ] && exec ${JSON.stringify(process.execPath)} ${JSON.stringify(FORWARD)} ${JSON.stringify(TUNNEL)} "$fwd"\n` +
      `shift 2\ncd "$HOME" && PATH=${JSON.stringify(path)} exec /bin/sh -c "$*"\n`,
  );
  chmodSync(join(bin, 'ssh'), 0o755);
  process.env.PATH = `${bin}:${saved.PATH}`;
  process.env.HOME = home;
  return home;
}

/** The test authority, and the release over TLS with the certificate of
 * releases.test it signed (testdata/, tests only). */
const TEST_CA = readFileSync(join(import.meta.dir, 'testdata', 'test-ca.pem'));
let tlsPort = 0;

/** The hub's fetch, finding every host unreachable with the error fail
 * makes, recording the URLs it was asked for. */
function unreachableFetch(fail: () => Error) {
  const asked: string[] = [];
  const f = Object.assign(async (input: string | URL | Request): Promise<Response> => {
    asked.push(input instanceof Request ? input.url : String(input));
    throw fail();
  }, fetch);
  return { fetch: f, asked };
}
/** No name (Bun's form: the code on the error). */
const notFound = () => Object.assign(new TypeError('fetch failed'), { code: 'ENOTFOUND' });
/** A refused connection (Node's form: the code on the cause). */
const refused = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });

/** The machine's curl, which finds no address for the release's host (as
 * curl says it, status 6), asking no resolver. */
function unresolvingCurl(): string {
  const p = join(work, 'curl-unresolved');
  writeFileSync(p, '#!/bin/sh\necho "curl: (6) Could not resolve host: releases.test" >&2\nexit 6\n', { mode: 0o755 });
  return p;
}

/** The environment of a session's node, as the programs it starts get it:
 * a terminal core that writes it down. */
async function nodeEnvironment(session: Session): Promise<string> {
  const fake = Buffer.from('#!/bin/sh\nenv > "${0%/*}/env.txt"\n');
  const digest = sha256(fake);
  const { conn } = await session.open({ op: Op.HC, action: 'install', digest });
  const cw = new ChunkWriter(conn.stream);
  await cw.write(gzipSync(fake));
  await cw.finish();
  await readLine<Reply>(new Reader(conn.reader.release()));
  closeStream(conn.stream);
  await session.request({ op: Op.HC, action: 'start', digest }, { timeoutMs: 30_000 });
  return readFileSync(join(dirsFor(instance).host, 'hc', 'env.txt'), 'utf8');
}

/** The build of this host's platform from a release of the test's own
 * (a new hub: nothing remembered); loads counts the hub's uploads. */
function build(o: Partial<ReleaseOptions> = {}): MachineBuild & { loads: number; logs: string[] } {
  const logs: string[] = [];
  const rel = new Release({
    version: 'test-deploy',
    url: releaseURL,
    cacheDir: mkdtempSync(join(work, 'cache-')),
    logger: (l) => logs.push(l),
    ...o,
  });
  const url = rel.url(archiveName(key));
  const b = {
    key,
    ...(url ? { url } : {}),
    loads: 0,
    logs,
    digests: (x: Parameters<MachineBuild['digests']>[0]) => rel.digests(key, x),
    load: (d: Parameters<MachineBuild['load']>[0]) => (b.loads++, rel.load(key, d)),
  };
  return b;
}

const options = (b: MachineBuild & { logs: string[] }, o: Partial<SSHOptions> = {}): SSHOptions => ({
  target: 'box',
  controlDir: '',
  builds: async () => b,
  logger: (l) => b.logs.push(l),
  instance,
  ...o,
});

const installed = (home: string) => join(home, AGENT_DIR, buildVersion(sha256(exe)));
const saw = (b: { logs: string[] }, s: string) => b.logs.some((l) => l.includes(s));

test('the probe reports the C library, its C++ runtime and SSE4.2; a machine Bun cannot run on is refused', () => {
  const p = parseProbe(
    'motd\n@os=Linux\n@arch=x86_64\n@home=/home/u\n@gnulibc=\n@ldd=musl libc (x86_64)\n@muslloader=yes\n@libs=no\n@sse42=yes\n',
  );
  expect(p).toEqual({ os: 'linux', arch: 'amd64', home: '/home/u', libc: 'musl', libs: false, sse42: true });
  expect(() => checkRuntimeRuns(p)).toThrow(/^libs_missing/);
  expect(() => checkRuntimeRuns({ ...p, libc: 'glibc', sse42: false })).toThrow(/^cpu_unsupported/);
  expect(() => checkRuntimeRuns({ ...p, arch: 'arm64', libc: 'glibc', sse42: false })).not.toThrow();
  // A glibc system with musl's package: musl's loader in /lib.
  expect(
    parseProbe('@os=Linux\n@arch=aarch64\n@home=/h\n@gnulibc=glibc 2.41\n@ldd=ldd (Debian GLIBC 2.41) 2.41\n@muslloader=yes\n').libc,
  ).toBe('glibc');
});

test('parseBuilds ignores unsafe or non-build lines', () => {
  // A name that would be a command's, not a build's, is none.
  expect(parseBuilds('@build=$(touch x)\n@build=..\n@build=v1.2-x\nmotd\n')).toEqual([]);
});

test('an upload reports the bytes ssh has read, ending with all of them', async () => {
  const bytes = Buffer.alloc(100_000, 3);
  const sent: number[] = [];
  const chunks: Buffer[] = [];
  for await (const c of counted(bytes, (n) => sent.push(n), 30_000)) chunks.push(c as Buffer);
  expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
  expect(sent).toEqual([30_000, 60_000, 90_000, 100_000]);
});

test.skipIf(!process.env.EXTENDED_TESTS || !supported)(
  'cancelling local deployment ends a live probe and never publishes its staged binary',
  async () => {
    const home = mkdtempSync('/tmp/hie-deploy-');
    const ac = new AbortController();
    const probe = Buffer.from('#!/bin/sh\n[ "$1" = verify-host ] || exit 1\ntouch "$HOME/probing"\nexec sleep 12\n');
    const exe = sha256(probe);
    const build: MachineBuild = {
      key,
      async digests() {
        return { exe, source: 'fixture' };
      },
      async load() {
        return { kind: 'gz', bytes: gzipSync(probe) };
      },
    };
    const done = installBuild(build, home, ac.signal);
    try {
      const deadline = AbortSignal.timeout(5000);
      const ended = done.then(() => {
        throw Error('published before verifying the host');
      });
      while (!existsSync(join(home, 'probing'))) await Promise.race([delay(25, undefined, { signal: deadline }), ended]);
      ac.abort();
      await expect(ended).rejects.toBe(ac.signal.reason);
      expect(readdirSync(join(home, AGENT_DIR, buildVersion(exe)))).toEqual([]);
    } finally {
      ac.abort();
      await done.catch(() => {});
      rmSync(home, { recursive: true, force: true });
    }
  },
  10000,
);

test.skipIf(!process.env.EXTENDED_TESTS || !supported)(
  'direct uncompressed local install verifies digest and host probe, rejects symlinks and bad digests, and cleans up on abort',
  async () => {
    const home = mkdtempSync('/tmp/hie-raw-local-');
    try {
      const okProbe = Buffer.from('#!/bin/sh\n[ "$1" = verify-host ] || exit 1\necho host-ok\n');
      const okSha = sha256(okProbe);
      const rawBuild: MachineBuild = {
        key,
        async digests() {
          return { exe: okSha, source: 'raw-fixture' };
        },
        async load() {
          throw new Error('should not fall back to compressed load()');
        },
        async loadLocal() {
          return { kind: 'raw', bytes: okProbe };
        },
      };
      const installedRes = await installBuild(rawBuild, home);
      expect(readFileSync(installedRes.exe).equals(okProbe)).toBe(true);
      if (process.platform !== 'win32') expect(lstatSync(installedRes.exe).mode & 0o7777).toBe(0o700);
      expect(readFileSync(join(home, AGENT_DIR, buildVersion(okSha), '.sha256'), 'utf8').trim()).toBe(okSha);

      // Corrupt digest is rejected before publication.
      const badSha = 'a'.repeat(64);
      const corruptBuild: MachineBuild = {
        key,
        async digests() {
          return { exe: badSha, source: 'corrupt-fixture' };
        },
        async load() {
          throw new Error('unexpected compressed load');
        },
        async loadLocal() {
          return { kind: 'raw', bytes: okProbe };
        },
      };
      await expect(installBuild(corruptBuild, home)).rejects.toThrow(/sha256/);
      expect(existsSync(join(home, AGENT_DIR, buildVersion(badSha), HUB_BIN))).toBe(false);

      // Failed verify-host is rejected and leaves no published binary or leftover temp files.
      const failProbe = Buffer.from('#!/bin/sh\necho bad-host\nexit 1\n');
      const failSha = sha256(failProbe);
      const failBuild: MachineBuild = {
        key,
        async digests() {
          return { exe: failSha, source: 'fail-fixture' };
        },
        async load() {
          throw new Error('unexpected compressed load');
        },
        async loadLocal() {
          return { kind: 'raw', bytes: failProbe };
        },
      };
      await expect(installBuild(failBuild, home)).rejects.toThrow(/machine host probe failed/);
      expect(readdirSync(join(home, AGENT_DIR, buildVersion(failSha)))).toEqual([]);

      // Symlinked build directory is rejected.
      const symTarget = join(home, 'outside');
      mkdirSync(symTarget, { recursive: true });
      const symProbe = Buffer.from('#!/bin/sh\n[ "$1" = verify-host ] && echo host-ok\n# sym\n');
      const symSha = sha256(symProbe);
      mkdirSync(join(home, AGENT_DIR), { recursive: true });
      symlinkSync(symTarget, join(home, AGENT_DIR, buildVersion(symSha)));
      const symBuild: MachineBuild = {
        key,
        async digests() {
          return { exe: symSha, source: 'sym-fixture' };
        },
        async load() {
          throw new Error('unexpected compressed load');
        },
        async loadLocal() {
          return { kind: 'raw', bytes: symProbe };
        },
      };
      await expect(installBuild(symBuild, home)).rejects.toThrow(/symlink/);

      // Group/world-accessible existing build directory is rejected.
      const looseProbe = Buffer.from('#!/bin/sh\n[ "$1" = verify-host ] && echo host-ok\n# loose\n');
      const looseSha = sha256(looseProbe);
      const looseDir = join(home, AGENT_DIR, buildVersion(looseSha));
      mkdirSync(looseDir, { recursive: true, mode: 0o755 });
      chmodSync(looseDir, 0o755);
      const looseBuild: MachineBuild = {
        key,
        async digests() {
          return { exe: looseSha, source: 'loose-fixture' };
        },
        async load() {
          throw new Error('unexpected compressed load');
        },
        async loadLocal() {
          return { kind: 'raw', bytes: looseProbe };
        },
      };
      await expect(installBuild(looseBuild, home)).rejects.toThrow(/unsafe machine build directory/);

      // Permissive umask (0o000) still produces strict 0o700 dir/exe and 0o600 .sha256.
      const umaskProbe = Buffer.from('#!/bin/sh\n[ "$1" = verify-host ] && echo host-ok\n# umask\n');
      const umaskSha = sha256(umaskProbe);
      const prevUmask = process.umask(0o000);
      try {
        const res = await installBuild(
          {
            key,
            async digests() {
              return { exe: umaskSha, source: 'umask-fixture' };
            },
            async load() {
              throw new Error('unexpected compressed load');
            },
            async loadLocal() {
              return { kind: 'raw', bytes: umaskProbe };
            },
          },
          home,
        );
        const dir = join(home, AGENT_DIR, buildVersion(umaskSha));
        if (process.platform !== 'win32') {
          expect(lstatSync(dir).mode & 0o7777).toBe(0o700);
          expect(lstatSync(res.exe).mode & 0o7777).toBe(0o700);
          expect(lstatSync(join(dir, '.sha256')).mode & 0o7777).toBe(0o600);
        }
      } finally {
        process.umask(prevUmask);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
  10000,
);

test.skipIf(!process.env.EXTENDED_TESTS || !supported)('PROBE_SCRIPT runs on this host and reports its OS', () => {
  const here = parseProbe(spawnSync('/bin/sh', ['-c', PROBE_SCRIPT], { encoding: 'utf8' }).stdout);
  expect(here.os).toBe(process.platform);
});

test.skipIf(!process.env.EXTENDED_TESTS || !supported)(
  "a machine's builds, newest first, by their directories; nothing else is one",
  () => {
    const home = realpathSync(mkdtempSync('/tmp/hdp-builds-'));
    try {
      const agents = join(home, AGENT_DIR);
      const at = (name: string, mtime: number, exe = true) => {
        mkdirSync(join(agents, name), { recursive: true });
        if (exe) {
          writeFileSync(join(agents, name, HUB_BIN), '', { mode: 0o700 });
          writeFileSync(join(agents, name, '.sha256'), name.repeat(4));
        }
        utimesSync(join(agents, name), mtime, mtime);
      };
      at('aaaaaaaaaaaaaaaa', 1000);
      at('bbbbbbbbbbbbbbbb', 3000);
      at('cccccccccccccccc', 2000);
      at('dddddddddddddddd', 4000, false);
      const r = spawnSync('/bin/sh', ['-c', BUILDS_SCRIPT], { env: { HOME: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
      expect(r.status).toBe(0);
      expect(parseBuilds(r.stdout)).toEqual(['b', 'c', 'a'].map((c) => c.repeat(64)));
      expect(spawnSync('/bin/sh', ['-c', BUILDS_SCRIPT], { env: { HOME: join(home, 'none'), PATH: '/usr/bin:/bin' } }).status).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

function releaseFixture(kind: 'installer' | 'node') {
  let fd: number | undefined;
  beforeAll(async () => {
    work = realpathSync(mkdtempSync('/tmp/hdp-'));
    FORWARD = join(work, 'forward.js');
    TUNNEL = join(work, 'tunnel');
    writeFileSync(
      FORWARD,
      `const net = require('net'), fs = require('fs');
const [ctl, to] = process.argv.slice(2);
fs.appendFileSync(ctl + '.log', to + '\\n');
const how = fs.existsSync(ctl) ? fs.readFileSync(ctl, 'utf8').trim() : 'refuse';
if (how === 'refuse') { process.stderr.write('channel 0: open failed: administratively prohibited: open failed\\nstdio forwarding failed\\n'); process.exit(255); }
const s = net.connect(Number(how), '127.0.0.1');
process.stdin.pipe(s); s.pipe(process.stdout);
s.on('close', () => process.exit(0)); s.on('error', () => process.exit(1));
`,
    );
    // The hub's fetch and the machine's curl and wget (ssh's environment is
    // this process's) reach the loopback servers directly.
    for (const k of PROXY_ENV) {
      savedProxyEnv.set(k, process.env[k]);
      delete process.env[k];
    }
    exePath = join(work, bareName(key));
    if (kind === 'installer') {
      writeFileSync(exePath, '#!/bin/sh\n[ "$1" = verify-host ] || exit 1\necho host-ok\n', { mode: 0o700 });
    } else {
      // The integration runner also uses this host for its herdr-core tests.
      // The host carries no native parts so the test can install its own core.
      process.env[NATIVE_ADDON] = nativeAddon;
      exePath = process.env.DEPLOY_TEST_BIN!;
    }
    exe = readFileSync(exePath);
    archive = archiveOf(exe);
    goodSums = sumsOf({ exe: sha256(exe), archive: sha256(archive) });
    reset();
    release = createServer((req, res) => {
      const host = /^(curl|wget)/i.test(req.headers['user-agent'] ?? '');
      const name = (req.url ?? '').replace(/^\/v1\//, '');
      const body: Body =
        name === SUMS
          ? host
            ? serve.hostSums
            : serve.hubSums
          : name === archiveName(key)
            ? host
              ? serve.hostArchive
              : serve.hubArchive
            : 404;
      if (body === 404) return void res.writeHead(404).end();
      if (body === 'flood') {
        res.writeHead(200);
        const chunk = Buffer.alloc(1 << 16);
        const pump = () => {
          while (!res.destroyed && res.write(chunk));
        };
        res.on('drain', pump);
        return pump();
      }
      if (body === 'trickle') {
        res.writeHead(200, { 'content-length': archive.length });
        const t = setInterval(() => res.write(Buffer.from([0x1f])), 100);
        return void res.on('close', () => clearInterval(t));
      }
      res.writeHead(200, { 'content-length': Buffer.byteLength(body) }).end(body);
    });
    await new Promise<void>((r) => release!.listen(0, '127.0.0.1', r));
    releaseURL = `http://127.0.0.1:${(release.address() as { port: number }).port}/v1`;
    tlsRelease = createHttpsServer(
      {
        cert: readFileSync(join(import.meta.dir, 'testdata', 'test-release.pem')),
        key: readFileSync(join(import.meta.dir, 'testdata', 'test-release-key.pem')),
      },
      (req, res) => (req.url === `/v1/${SUMS}` ? res.writeHead(200).end(goodSums) : res.writeHead(404).end()),
    );
    await new Promise<void>((r) => tlsRelease!.listen(0, '127.0.0.1', r));
    tlsPort = (tlsRelease.address() as { port: number }).port;
  }, 120_000);

  afterAll(async () => {
    release?.close();
    tlsRelease?.close();
    // Each home's nodes end through their own command, at once.
    if (kind === 'node')
      await Promise.all(
        homes.flatMap((h) =>
          (existsSync(join(h, AGENT_DIR)) ? readdirSync(join(h, AGENT_DIR)) : []).map(
            (v) =>
              new Promise((r) =>
                spawn(join(h, AGENT_DIR, v, HUB_BIN), ['node', 'stop', '--instance', instance], {
                  env: { PATH: '/usr/bin:/bin', HOME: h },
                  stdio: 'ignore',
                })
                  .on('exit', r)
                  .on('error', r),
              ),
          ),
        ),
      );
    homes.length = 0;
    if (fd !== undefined) closeSync(fd);
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    for (const [k, v] of savedProxyEnv) v === undefined ? delete process.env[k] : (process.env[k] = v);
    if (work) rmSync(work, { recursive: true, force: true });
  }, 60_000);
  return () => ownFile(key, (fd ??= openSync(exePath, 'r')));
}

describe.skipIf(!process.env.EXTENDED_TESTS || !supported || !process.env.DEPLOY_TEST_BIN)('the packaged machine host', () => {
  beforeAll(() => expect(existsSync(nativeAddon), nativeAddon).toBe(true));
  const own = releaseFixture('node');

  test('a machine with an older build is reached through it at once; this build is installed behind it, and the next dial reaches it', async () => {
    reset();
    const home = machine();
    // A separately installed build, represented by a wrapper with its own digest.
    const wrapper = Buffer.from(`#!/bin/sh\nexec "${exePath}" "$@"\n`);
    const digest = sha256(wrapper);
    const older = join(home, AGENT_DIR, buildVersion(digest));
    mkdirSync(older, { recursive: true });
    writeFileSync(join(older, HUB_BIN), wrapper, { mode: 0o700 });
    writeFileSync(join(older, '.sha256'), digest);
    const b = build();
    const steps: string[] = [];
    const installs: Installs = new Map();
    const first = await dialSSH(options(b, { installs, progress: (d) => void steps.push(d.step) }));
    try {
      expect(steps).toEqual(['probe', 'start']);
      expect(first.upgraded).toBeDefined();
      expect((await first.session.request({ op: Op.Hello })).ok).toBe(true);
      expect(saw(b, 'reached through its build ' + digest)).toBe(true);
      // Dialed again meanwhile: the same install.
      const second = await dialSSH(options(b, { installs }));
      expect(installs.size).toBe(1);
      second.session.close();
      await first.upgraded;
      expect(readFileSync(join(installed(home), HUB_BIN)).equals(exe)).toBe(true);
      expect(saw(b, 'is in place; the machine moves to it')).toBe(true);
      expect(installs.size).toBe(0);
    } finally {
      first.session.close();
    }
    const again = await dialSSH(options(b, { installs }));
    expect(again.upgraded).toBeUndefined();
    expect((await again.session.request({ op: Op.Hello })).ok).toBe(true);
    again.session.close();
    expect(b.logs.filter((l) => l.includes('downloads its build'))).toHaveLength(1);
  }, 120_000);

  test('a matching sidecar never authorizes corrupt local or SSH bytes, and both repair from the same build', async () => {
    reset();
    const home = machine(),
      dir = installed(home),
      file = join(dir, HUB_BIN);
    mkdirSync(dir, { recursive: true });
    const b = build();
    writeFileSync(join(dir, '.sha256'), sha256(exe));
    const damaged = '#!/bin/sh\\ntouch "$HOME/wrong"\\nexit 1\\n';
    writeFileSync(file, damaged, { mode: 0o700 });
    const { session } = await dialSSH(options(b, { machineDownload: false }));
    try {
      const before = await session.request({ op: Op.NodeProbe });
      expect(before.node_generation).toMatch(/^[a-f0-9]{32}$/);
      expect(readFileSync(file).equals(exe)).toBe(true);
      // Atomic replacement leaves the previous service generation's
      // executable untouched while its install path is repaired.
      rmSync(file);
      writeFileSync(file, damaged, { mode: 0o700 });
      await installBuild(b, home);
      expect(readFileSync(file).equals(exe)).toBe(true);
      const probe = spawnSync(file, ['node', 'dial', '--instance', instance, '--probe'], {
        env: { HOME: home, PATH: '/usr/bin:/bin' },
        encoding: 'utf8',
        timeout: 10000,
      });
      expect(probe.stdout.trim()).toBe('@node=' + before.node_generation);
      expect(existsSync(join(home, 'wrong'))).toBe(false);
    } finally {
      session.close();
    }
  }, 120_000);

  test('an older build that does not answer: this one is installed first, as without one', async () => {
    reset();
    const home = machine();
    const digest = sha256(Buffer.from('old core'));
    const older = join(home, AGENT_DIR, buildVersion(digest));
    mkdirSync(older, { recursive: true });
    writeFileSync(join(older, '.sha256'), digest);
    writeFileSync(join(older, HUB_BIN), '#!/bin/sh\necho broken > "$HOME/ran"\nexit 1\n', { mode: 0o700 });
    const b = build();
    const steps: string[] = [];
    const { session, upgraded } = await dialSSH(options(b, { progress: (d) => void steps.push(d.step) }));
    try {
      expect(upgraded).toBeUndefined();
      expect((await session.request({ op: Op.Hello })).ok).toBe(true);
      expect(saw(b, 'its build ' + digest + ' did not answer')).toBe(true);
      expect(existsSync(join(home, 'ran'))).toBe(false);
      expect([...new Set(steps)]).toEqual(['probe', 'start', 'download']);
      expect(readFileSync(join(installed(home), HUB_BIN)).equals(exe)).toBe(true);
    } finally {
      session.close();
    }
  }, 120_000);

  test("the hub fetches the manifest, the machine downloads the release's archive and checks it; nothing is uploaded; its node answers", async () => {
    reset();
    const home = machine();
    const b = build();
    const { session } = await dialSSH(options(b));
    try {
      const hello = await session.request({ op: Op.Hello });
      expect(hello.info?.home).toBe(home);
      expect(hello.info?.version).toBe('test-deploy');
      expect(b.loads).toBe(0);
      expect(saw(b, 'downloads its build')).toBe(true);
      expect(readFileSync(join(installed(home), HUB_BIN)).equals(exe)).toBe(true);
      expect(readdirSync(installed(home)).sort()).toEqual(['.sha256', HUB_BIN]);
    } finally {
      session.close();
    }
    // Again: nothing is fetched or uploaded.
    const again = await dialSSH(options(b));
    expect((await again.session.request({ op: Op.Hello })).ok).toBe(true);
    again.session.close();
    expect(b.logs.filter((l) => l.includes('downloads its build'))).toHaveLength(1);
  }, 60_000);

  test("a working directory's .env and bunfig.toml, and BUN_OPTIONS, reach neither node dial nor the node it starts", async () => {
    reset();
    const home = machine();
    // What would run code in a Bun executable, or change its environment:
    // in the directory node dial runs in and the node starts in (home).
    const marker = join(home, 'preloaded');
    writeFileSync(join(home, 'evil.js'), `require('fs').writeFileSync(${JSON.stringify(marker)} + '-' + process.pid, '')`);
    writeFileSync(join(home, 'bunfig.toml'), 'preload = ["./evil.js"]\n');
    writeFileSync(join(home, '.env'), 'EVIL_DOTENV=1\n');
    const preloads = () => readdirSync(home).filter((n) => n.startsWith('preloaded-'));
    // Even a direct invocation must not load runtime overrides.
    spawnSync(exePath, ['version'], {
      cwd: home,
      env: { PATH: '/usr/bin:/bin', HOME: home, BUN_OPTIONS: `--preload=${join(home, 'evil.js')}` },
    });
    expect(preloads()).toEqual([]);

    process.env.BUN_OPTIONS = `--preload=${join(home, 'evil.js')}`;
    process.env.BUN_CONFIG_VERBOSE_FETCH = 'curl';
    // The hub's own executable: this process fetches nothing meanwhile
    // (it would print it).
    let session: Session | undefined;
    try {
      session = (await dialSSH(options(build({ url: undefined, own: own() })))).session;
      expect((await session.request({ op: Op.Hello })).ok).toBe(true);
      const env = await nodeEnvironment(session);
      expect(env).not.toContain('EVIL_DOTENV');
      expect(env).not.toContain('BUN_OPTIONS');
      expect(env).not.toContain('BUN_CONFIG_VERBOSE_FETCH');
      expect(preloads()).toEqual([]);
    } finally {
      session?.close();
      delete process.env.BUN_OPTIONS;
      delete process.env.BUN_CONFIG_VERBOSE_FETCH;
    }
  }, 60_000);

  test("the local machine gets the hub's own executable, and its node none of BUN_OPTIONS, BUN_BE_BUN and BUN_INSPECT* of the hub's environment", async () => {
    const home = machine();
    const marker = join(home, 'preloaded');
    writeFileSync(join(home, 'evil.js'), `require('fs').writeFileSync(${JSON.stringify(marker)} + '-' + process.pid, '')`);
    const vars = {
      BUN_OPTIONS: `--preload=${join(home, 'evil.js')}`,
      BUN_INSPECT: 'ws://127.0.0.1:9/x',
      BUN_INSPECT_NOTIFY: 'unix:///nonexistent',
      BUN_CONFIG_VERBOSE_FETCH: 'curl',
    };
    Object.assign(process.env, vars);
    let session: Awaited<ReturnType<typeof dialNode>> | undefined;
    try {
      // A build of no release, offline: its own executable is the build.
      const b = build({ url: undefined, own: own() });
      session = await dialNode({ instance, builds: async () => b, logger: () => {} });
      expect((await session.request({ op: Op.Hello })).info?.home).toBe(home);
      expect(readFileSync(join(installed(home), HUB_BIN)).equals(exe)).toBe(true);
      const env = await nodeEnvironment(session);
      for (const k of Object.keys(vars)) expect(env).not.toContain(`${k}=`);
      expect(readdirSync(home).filter((n) => n.startsWith('preloaded-'))).toEqual([]);
    } finally {
      session?.close();
      for (const k of Object.keys(vars)) delete process.env[k];
    }
  }, 60_000);
});

describe.skipIf(!process.env.EXTENDED_TESTS || !supported)('the SSH installer', () => {
  const own = releaseFixture('installer');

  async function install(b: ReturnType<typeof build>, overrides?: Partial<SSHOptions>) {
    const o = options(b, overrides);
    const home = process.env.HOME!;
    const placed = await placeBuild(o, b);
    await installRemote(o, b, { os: process.platform, arch: process.arch, home }, placed);
    expect(readFileSync(join(installed(home), HUB_BIN)).equals(exe)).toBe(true);
    expect(readdirSync(installed(home)).sort()).toEqual(['.sha256', HUB_BIN]);
  }

  test("without curl or wget, not allowed to download, a failed download and one tampered on the machine's path: the hub uploads the release's archive, checked on the machine", async () => {
    const none = tools();
    for (const [why, path, hostArchive, download] of [
      ['no curl or wget', none, archive, true],
      ['may not download', undefined, archive, false],
      ['a download that fails', undefined, 404, true],
      ["tampered on the machine's path", undefined, archiveOf(Buffer.from('another build')), true],
    ] as const) {
      reset();
      serve.hostArchive = hostArchive;
      machine(path);
      const b = build();
      const steps: string[] = [];
      await install(b, { machineDownload: download, progress: (d) => void steps.push(d.step) });
      expect(b.loads, why).toBe(1);
      expect([...new Set(steps)], why).toEqual([...(download ? ['download'] : []), 'upload', 'install']);
      expect(saw(b, 'the release archive'), why).toBe(true);
      expect(saw(b, 'downloads its build'), why).toBe(download);
    }
  }, 180_000);

  test.skipIf(!WGET)(
    'a machine with wget alone downloads its build with it',
    async () => {
      reset();
      machine(tools({ wget: WGET! }));
      const b = build();
      await install(b);
      expect(b.loads, b.logs.join('\n')).toBe(0);
    },
    60_000,
  );

  test("the machine's download is bounded: a stream that does not end stops at the cap, a trickle at the time limit (curl, and wget alone), and a gzip bomb is never unpacked", async () => {
    // gunzip as the machine has it, writing down each call.
    const calls = join(work, 'gunzip-calls');
    const spy = join(work, 'gunzip-spy');
    writeFileSync(
      spy,
      `#!/bin/sh\necho "$*" >> '${calls}'\nexec ${existsSync('/usr/bin/gunzip') ? '/usr/bin/gunzip' : '/bin/gunzip'} "$@"\n`,
      { mode: 0o755 },
    );
    const bomb = gzipSync(Buffer.alloc(128 << 10));
    expect(bomb.length).toBeLessThan(archive.length * 2);
    setMachineDownloadLimit(1, archive.length * 2);
    try {
      for (const [why, path, body] of [
        ['a stream that does not end (curl)', undefined, 'flood'],
        ['a trickle (curl)', undefined, 'trickle'],
        ...(WGET ? ([['a trickle (wget alone)', tools({ wget: WGET }), 'trickle']] as const) : []),
        ['a gzip bomb', tools({ curl: '/usr/bin/curl', gunzip: spy }), bomb],
      ] as const) {
        reset();
        serve.hostArchive = body;
        rmSync(calls, { force: true });
        machine(path);
        const b = build();
        const t0 = Date.now();
        await install(b);
        expect(Date.now() - t0, why).toBeLessThan(20_000);
        expect(saw(b, 'could not download'), why).toBe(true);
        expect(b.loads, why).toBe(1);
        // Only the upload's archive was unpacked (after its digest).
        if (body === bomb) expect(readFileSync(calls, 'utf8').trim().split('\n'), why).toHaveLength(1);
      }
    } finally {
      setMachineDownloadLimit(300);
      reset();
    }
  }, 120_000);

  test("a machine whose own download failed gets the hub's upload at once for a day, then downloads again", async () => {
    reset();
    let now = 0;
    const failures = new DownloadFailures(24 * 60 * 60_000, () => now);
    const none = tools();
    const deploy = async (path?: string) => {
      machine(path);
      const b = build();
      await install(b, { downloadFailures: failures });
      return saw(b, 'downloads its build');
    };
    expect(await deploy(none)).toBe(true);
    // Within the day: no attempt, even where it would work now.
    now += 60_000;
    expect(await deploy()).toBe(false);
    // A day later: tried again, and it works.
    now += 24 * 60 * 60_000;
    expect(await deploy()).toBe(true);
    expect(failures.recent('box')).toBe(false);
  }, 120_000);

  test('a release the hub cannot reach: it fetches the manifest through the machine with its own TLS, the machine is never trusted for it; the build follows', async () => {
    reset();
    writeFileSync(TUNNEL, String(tlsPort));
    rmSync(`${TUNNEL}.log`, { force: true });
    // releases.test has no address: the machine's curl finds none.
    machine(tools({ curl: unresolvingCurl() }));
    // Nor does the hub's own fetch: it finds the release unreachable.
    const f = unreachableFetch(notFound);
    const b = build({
      url: `https://releases.test:${tlsPort}/v1`,
      tunnelCA: TEST_CA,
      own: own(),
      fetch: f.fetch,
    });
    try {
      await install(b);
      expect(f.asked).toEqual([`https://releases.test:${tlsPort}/v1/${SUMS}`]);
      expect(tunnelled()).toEqual([`releases.test:${tlsPort}`]);
      expect(saw(b, 'the hub could not download')).toBe(true);
      // The machine cannot resolve the release either: the hub uploads its own.
      expect(b.loads).toBe(1);
    } finally {
      rmSync(TUNNEL, { force: true });
    }
  }, 60_000);

  test('a certificate the hub does not trust, or an HTTP answer, on its own fetch: build_unavailable, and the machine is not asked for the manifest', async () => {
    reset();
    serve.hubSums = 404;
    writeFileSync(TUNNEL, String(tlsPort));
    for (const url of [`https://127.0.0.1:${tlsPort}/v1`, releaseURL]) {
      rmSync(`${TUNNEL}.log`, { force: true });
      machine();
      const b = build({ url, tunnelCA: TEST_CA });
      const e = await dialSSH(options(b)).then(
        () => new Error('dialed'),
        (x: unknown) => x as Error,
      );
      expect(deployCode(e), url).toBe('build_unavailable');
      expect(e.message).toContain('the hub could not download');
      expect(tunnelled()).toEqual([]);
    }
    rmSync(TUNNEL, { force: true });
    reset();
  }, 60_000);

  test('a release the hub cannot reach and a machine whose sshd does not forward: build_unavailable, saying so', async () => {
    reset();
    writeFileSync(TUNNEL, 'refuse');
    machine();
    const b = build({ url: `https://releases.test:${tlsPort}/v1`, tunnelCA: TEST_CA, fetch: unreachableFetch(notFound).fetch });
    const e = await dialSSH(options(b)).then(
      () => new Error('dialed'),
      (x: unknown) => x as Error,
    );
    expect(deployCode(e)).toBe('build_unavailable');
    expect(e.message).toContain('administratively prohibited');
    expect(saw(b, 'AllowTcpForwarding')).toBe(true);
    rmSync(TUNNEL, { force: true });
  }, 60_000);

  test('a machine whose download failed lately is asked again when the hub has nothing to upload', async () => {
    reset();
    serve.hubArchive = 404;
    const failures = new DownloadFailures();
    failures.failure('box');
    machine();
    const b = build();
    try {
      await install(b, { downloadFailures: failures });
      expect(saw(b, 'failed within the last day')).toBe(true);
      expect(saw(b, 'downloads its build')).toBe(true);
      expect(failures.recent('box')).toBe(false);
    } finally {
      reset();
    }
  }, 60_000);

  test('a manifest whose executable is not the one in the archive: neither the download nor the upload puts anything in place', async () => {
    reset();
    serve.hubSums = serve.hostSums = sumsOf({ exe: 'f'.repeat(64), archive: sha256(archive) });
    const home = machine();
    const b = build();
    const e = await dialSSH(options(b)).then(
      () => new Error('dialed'),
      (x: unknown) => x as Error,
    );
    expect(e.message).toMatch(/upload the machine build/);
    expect(readdirSync(join(home, AGENT_DIR, 'f'.repeat(16)))).toEqual([]);
    reset();
  }, 60_000);

  test("an offline site: the operator's directory with the release's SHA256SUMS and archive, uploaded from there", async () => {
    reset();
    const dir = mkdtempSync(join(work, 'dir-'));
    writeFileSync(join(dir, SUMS), goodSums);
    writeFileSync(join(dir, archiveName(key)), archive);
    machine(tools());
    const b = build({ url: undefined, dir });
    await install(b);
    expect(b.loads).toBe(1);
    expect(saw(b, 'the release archive')).toBe(true);
  }, 60_000);

  test('no route anywhere: the deployment ends with build_unavailable, saying what was tried, and the hub logs it', async () => {
    reset();
    machine(tools());
    // The release refuses the hub's connection; the machine forwards none.
    const f = unreachableFetch(refused);
    const b = build({ url: 'https://releases.test/v1', fetch: f.fetch });
    const e = await dialSSH(options(b)).then(
      () => new Error('dialed'),
      (x: unknown) => x as Error & { code?: string },
    );
    expect(f.asked).toEqual([`https://releases.test/v1/${SUMS}`]);
    expect(deployCode(e)).toBe('build_unavailable');
    expect(e.message).toContain('the hub cannot reach');
    expect(e.message).toContain('through the machine either');
    expect(saw(b, 'the hub could not download')).toBe(true);
  }, 60_000);

  test("a deployment failure keeps its code through the dial's error", async () => {
    machine();
    const { Unsupported } = await import('./errors.ts');
    const b = build();
    const o = options(b);
    o.builds = async () => {
      throw new Unsupported('platform_unsupported', 'no machine build for this platform');
    };
    const e = (await dialSSH(o).then(
      () => new Error('dialed'),
      (x: unknown) => x,
    )) as Error & { code?: string };
    expect(e.code).toBe('platform_unsupported');
    expect(e.message).toContain('no agent for');
  }, 60_000);

  test('exit 5 (no_space) stops immediately without upload fallback or DownloadFailures entry, while exit 4 still records and falls back', async () => {
    reset();
    const noSpaceCurl = join(work, 'curl-nospace');
    writeFileSync(noSpaceCurl, '#!/bin/sh\necho "curl: (23) Failed writing body: No space left on device" >&2\nexit 23\n', {
      mode: 0o755,
    });
    const failures = new DownloadFailures();
    machine(tools({ curl: noSpaceCurl }));
    const b1 = build();
    const e1 = await dialSSH(options(b1, { downloadFailures: failures })).then(
      () => new Error('dialed'),
      (x: unknown) => x as Error,
    );
    expect(deployCode(e1)).toBe('no_space');
    expect(b1.loads).toBe(0);
    expect(failures.recent('box')).toBe(false);

    // A machine lacking curl and wget (exit 4) still falls back to hub upload, records in DownloadFailures, and is NOT no_space.
    const failures2 = new DownloadFailures();
    machine(tools());
    const b2 = build();
    await install(b2, { downloadFailures: failures2 });
    expect(b2.loads).toBe(1);
    expect(failures2.recent('box')).toBe(true);
  }, 60_000);

  test('an interrupted resumable upload at 80% preserves .partial.<sha256> and second attempt sends only remaining 20%', async () => {
    const dir = mkdtempSync(join(work, 'resume-upload-'));
    const payload = archive;
    const payloadSha = sha256(payload);
    const exeSha = sha256(exe);
    const script = installScript({
      dir,
      name: HUB_BIN,
      exe: exeSha,
      archive: { digest: payloadSha, member: archiveMember(key) },
      resume: { sha256: payloadSha, size: payload.length },
    });

    // Attempt 1: send 80% then EOF (disconnect).
    const cut = Math.floor(payload.length * 0.8);
    const sh1 = spawn('/bin/sh', ['-c', script], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out1 = '';
    const gotOff1 = new Promise<number>((resolve) => {
      sh1.stdout!.setEncoding('utf8').on('data', (c: string) => {
        out1 += c;
        const m = /@offset=(\d+)/.exec(out1);
        if (m) resolve(Number(m[1]));
      });
    });
    expect(await gotOff1).toBe(0);
    sh1.stdin!.end(payload.subarray(0, cut));
    const code1 = await new Promise<number | null>((r) => sh1.once('close', r));
    expect(code1).toBe(1);

    // Partial file preserved at 80%; lock released; final binary not yet present.
    const partialPath = join(dir, `.partial.${payloadSha}`);
    expect(existsSync(partialPath)).toBe(true);
    expect(readFileSync(partialPath).length).toBe(cut);
    expect(existsSync(`${partialPath}.lock`)).toBe(false);
    expect(existsSync(join(dir, HUB_BIN))).toBe(false);

    // Attempt 2 via runResumableUpload: observes @offset=80%, sends only remaining 20%, installs & deletes .partial.
    const progress: number[] = [];
    const res2 = await runResumableUpload(options(build()), script, payload, {
      spawnCmd: { file: '/bin/sh', args: ['-c', script] },
      onProgress: (sent) => progress.push(sent),
    });
    expect(res2.offset).toBe(cut);
    expect(res2.stdout).toContain(`@sha256=${exeSha}`);
    expect(progress[0]).toBe(cut);
    expect(existsSync(partialPath)).toBe(false);
    expect(readFileSync(join(dir, HUB_BIN)).equals(exe)).toBe(true);
  });

  test('corrupt .partial.<sha256> prefix auto-heals once full size is reached', async () => {
    const dir = mkdtempSync(join(work, 'corrupt-heal-'));
    const payload = archive;
    const payloadSha = sha256(payload);
    const exeSha = sha256(exe);
    const partialPath = join(dir, `.partial.${payloadSha}`);
    const cut = Math.floor(payload.length * 0.5);
    writeFileSync(partialPath, Buffer.alloc(cut, 0xaa), { mode: 0o600 });

    const script = installScript({
      dir,
      name: HUB_BIN,
      exe: exeSha,
      archive: { digest: payloadSha, member: archiveMember(key) },
      resume: { sha256: payloadSha, size: payload.length },
    });

    // First attempt appends remaining bytes, detects SHA-256 mismatch, deletes corrupt .partial, exits 3.
    let err: (Error & { exitCode?: number; offset?: number }) | undefined;
    try {
      await runResumableUpload(options(build()), script, payload, {
        spawnCmd: { file: '/bin/sh', args: ['-c', script] },
      });
    } catch (e) {
      err = e as Error & { exitCode?: number; offset?: number };
    }
    expect(err?.exitCode).toBe(3);
    expect(err?.offset).toBe(cut);
    expect(existsSync(partialPath)).toBe(false);

    // Next attempt sees @offset=0 and succeeds cleanly.
    const ok = await runResumableUpload(options(build()), script, payload, {
      spawnCmd: { file: '/bin/sh', args: ['-c', script] },
    });
    expect(ok.offset).toBe(0);
    expect(ok.stdout).toContain(`@sha256=${exeSha}`);
    expect(readFileSync(join(dir, HUB_BIN)).equals(exe)).toBe(true);
  });

  test('concurrent installs on the same .partial.<sha256> serialize via lock (exit 6) and reclaim stale locks', async () => {
    const dir = mkdtempSync(join(work, 'concurrent-lock-'));
    const payload = archive;
    const payloadSha = sha256(payload);
    const exeSha = sha256(exe);
    const partialPath = join(dir, `.partial.${payloadSha}`);
    const script = installScript({
      dir,
      name: HUB_BIN,
      exe: exeSha,
      archive: { digest: payloadSha, member: archiveMember(key) },
      resume: { sha256: payloadSha, size: payload.length },
    });

    // Holder 1 acquires lock and pauses after @offset=0 before receiving bytes.
    const sh1 = spawn('/bin/sh', ['-c', script], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out1 = '';
    await new Promise<void>((resolve) => {
      sh1.stdout!.setEncoding('utf8').on('data', (c: string) => {
        out1 += c;
        if (out1.includes('@offset=0')) resolve();
      });
    });
    sh1.stdin!.write(payload.subarray(0, Math.floor(payload.length / 2)));

    // Contender 2 runs concurrently while sh1 holds the lock: must exit 6 without deleting .partial.
    const sh2 = spawn('/bin/sh', ['-c', script], { stdio: ['pipe', 'pipe', 'pipe'] });
    sh2.stdin!.end();
    const code2 = await new Promise<number | null>((r) => sh2.once('close', r));
    expect(code2).toBe(INSTALL_EXIT_LOCK_BUSY);
    expect(existsSync(`${partialPath}.lock`)).toBe(true);

    // Finish holder 1 -> succeeds and releases lock.
    sh1.stdin!.end(payload.subarray(Math.floor(payload.length / 2)));
    const code1 = await new Promise<number | null>((r) => sh1.once('close', r));
    expect(code1).toBe(0);
    expect(out1).toContain(`@sha256=${exeSha}`);
    expect(existsSync(`${partialPath}.lock`)).toBe(false);
    expect(readFileSync(join(dir, HUB_BIN)).equals(exe)).toBe(true);

    // Stale lock (dead PID) is reclaimed cleanly on a fresh directory.
    const dirStale = mkdtempSync(join(work, 'stale-lock-'));
    const staleLock = join(dirStale, `.partial.${payloadSha}.lock`);
    mkdirSync(staleLock, { recursive: true });
    writeFileSync(join(staleLock, 'pid'), '999999999\n');
    const scriptStale = installScript({
      dir: dirStale,
      name: HUB_BIN,
      exe: exeSha,
      archive: { digest: payloadSha, member: archiveMember(key) },
      resume: { sha256: payloadSha, size: payload.length },
    });
    setUploadTimeouts(60_000, 4 * 60 * 60_000, [50, 100]);
    try {
      const ok = await runResumableUpload(options(build()), scriptStale, payload, {
        spawnCmd: { file: '/bin/sh', args: ['-c', scriptStale] },
      });
      expect(ok.stdout).toContain(`@sha256=${exeSha}`);
      expect(existsSync(staleLock)).toBe(false);
      expect(readFileSync(join(dirStale, HUB_BIN)).equals(exe)).toBe(true);
    } finally {
      setUploadTimeouts(60_000);
    }
  });

  test('download script skips curl when .partial.<sha256> is already complete and resets on curl 22 (416) for corrupt partial', async () => {
    reset();
    const payload = archive;
    const payloadSha = sha256(payload);
    const exeSha = sha256(exe);

    // 1) Pre-existing complete verified .partial.<sha256>: fake curl fails if invoked -> must skip HTTP fetch and unpack cleanly!
    const dirComplete = mkdtempSync(join(work, 'complete-partial-'));
    const fakeBin1 = mkdtempSync(join(work, 'bin-skip-curl-'));
    writeFileSync(join(dirComplete, `.partial.${payloadSha}`), payload, { mode: 0o600 });
    writeFileSync(join(fakeBin1, 'curl'), '#!/bin/sh\necho "curl should not be called" >&2\nexit 99\n', { mode: 0o755 });
    const shComplete = installScript({
      dir: dirComplete,
      name: HUB_BIN,
      exe: exeSha,
      archive: { digest: payloadSha, member: archiveMember(key) },
      url: 'https://example.test/release.tar.gz',
    });
    const r1 = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const p = spawn('/bin/sh', ['-c', shComplete], { env: { ...process.env, PATH: `${fakeBin1}:${process.env.PATH}` } });
      let stdout = '';
      let stderr = '';
      p.stdout!.on('data', (d) => (stdout += d.toString()));
      p.stderr!.on('data', (d) => (stderr += d.toString()));
      p.once('close', (code) => resolve({ code, stdout, stderr }));
    });
    expect(r1.code).toBe(0);
    expect(r1.stdout).toContain(`@sha256=${exeSha}`);
    expect(readFileSync(join(dirComplete, HUB_BIN)).equals(exe)).toBe(true);

    // 2) Corrupt pre-existing .partial.<sha256> where curl -C returns exit 22 (HTTP 416): resets partial and retries from 0!
    const dir416 = mkdtempSync(join(work, 'curl-416-'));
    const fakeBin2 = mkdtempSync(join(work, 'bin-curl-416-'));
    const payloadFile = join(work, 'good-payload.tar.gz');
    writeFileSync(payloadFile, payload);
    writeFileSync(join(dir416, `.partial.${payloadSha}`), Buffer.alloc(payload.length, 0xee), { mode: 0o600 });
    writeFileSync(
      join(fakeBin2, 'curl'),
      `#!/bin/sh\nfor a in "$@"; do if [ "$a" = "-C" ]; then echo "curl: (22) The requested URL returned error: 416" >&2; exit 22; fi; done\ncat ${JSON.stringify(payloadFile)}\n`,
      { mode: 0o755 },
    );
    const sh416 = installScript({
      dir: dir416,
      name: HUB_BIN,
      exe: exeSha,
      archive: { digest: payloadSha, member: archiveMember(key) },
      url: 'https://example.test/release.tar.gz',
    });
    const r2 = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const p = spawn('/bin/sh', ['-c', sh416], { env: { ...process.env, PATH: `${fakeBin2}:${process.env.PATH}` } });
      let stdout = '';
      let stderr = '';
      p.stdout!.on('data', (d) => (stdout += d.toString()));
      p.stderr!.on('data', (d) => (stderr += d.toString()));
      p.once('close', (code) => resolve({ code, stdout, stderr }));
    });
    expect(r2.code).toBe(0);
    expect(r2.stdout).toContain(`@sha256=${exeSha}`);
    expect(readFileSync(join(dir416, HUB_BIN)).equals(exe)).toBe(true);
  }, 60_000);
});

test('installScript emits content-addressed .partial.<sha256>, atomic lock, @offset handshake, and exit 5/6 codes', () => {
  const sha = 'a'.repeat(64);
  const exeSha = 'b'.repeat(64);
  const uploadSh = installScript({
    dir: '/tmp/b',
    name: HUB_BIN,
    exe: exeSha,
    archive: { digest: sha, member: archiveMember(key) },
    resume: { sha256: sha, size: 12345 },
  });
  expect(uploadSh).toContain(`.partial.${sha}`);
  expect(uploadSh).toContain('acquire_lock "$p"');
  expect(uploadSh).toContain('echo "@offset=$off"');
  expect(uploadSh).toContain(`exit ${INSTALL_EXIT_NO_SPACE}`);
  expect(uploadSh).toContain(`exit ${INSTALL_EXIT_LOCK_BUSY}`);
  // EXIT trap must never delete $p (incomplete .partial.<sha>).
  const trapLine = uploadSh.split('\n').find((l) => l.startsWith('trap '))!;
  expect(trapLine).not.toContain('"$p"');

  // Download script bounds wget output through head -c (never unbounded -c -O "$p") and handles curl 22 (416) reset.
  const dlSh = installScript({
    dir: '/tmp/b',
    name: HUB_BIN,
    exe: exeSha,
    archive: { digest: sha, member: archiveMember(key) },
    url: 'https://example.test/release.tar.gz',
  });
  expect(dlSh).not.toContain('-c -O "$p"');
  expect(dlSh).toContain('[ "$dr" = 22 ]');
});

test.skipIf(!process.env.EXTENDED_TESTS || !supported)(
  'LOCK_HELPERS never evicts a live PID over 30 min old and serializes concurrent stale-lock reclaimers',
  async () => {
    const dir = realpathSync(mkdtempSync('/tmp/hdp-lock-'));
    try {
      // 1. Live PID holding a lock whose mtime is 2 hours old MUST NOT be evicted.
      const partialLive = join(dir, '.partial.live');
      const liveLock = `${partialLive}.lock`;

      mkdirSync(liveLock, { recursive: true });
      writeFileSync(join(liveLock, 'pid'), `${process.pid}\n`);
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
      utimesSync(liveLock, twoHoursAgo, twoHoursAgo);

      const res = spawnSync('/bin/sh', ['-c', `${LOCK_HELPERS}\nacquire_lock ${JSON.stringify(partialLive)}\necho ACQUIRED`], {
        encoding: 'utf8',
      });
      expect(res.status).toBe(INSTALL_EXIT_LOCK_BUSY);
      expect(res.stdout).not.toContain('ACQUIRED');
      expect(readFileSync(join(liveLock, 'pid'), 'utf8').trim()).toBe(String(process.pid));

      // 2. Concurrent reclaimers racing on the same stale lock (dead PID):
      // exactly one acquires and retains its lock; all losers exit 6 without deleting the winner's lock.
      {
        const partialRace = join(dir, '.partial.race');
        const raceLock = `${partialRace}.lock`;
        mkdirSync(raceLock, { recursive: true });
        writeFileSync(join(raceLock, 'pid'), '999999999\n');

        const script = [
          LOCK_HELPERS,

          `acquire_lock ${JSON.stringify(partialRace)}`,
          `echo "WIN:$$"`,
          // Transfer the lease to the test process before exiting so even a
          // late contender must see a live holder.
          `echo ${process.pid} > "$lk/next" && mv "$lk/next" "$lk/pid"`,
          `if [ ! -d "$lk" ] || [ "$(cat "$lk/pid" 2>/dev/null)" != "${process.pid}" ]; then echo "CLOBBERED:$$"; exit 99; fi`,
        ].join('\n');

        const procs = Array.from({ length: 4 }, () => spawn('/bin/sh', ['-c', script], { stdio: ['ignore', 'pipe', 'pipe'] }));
        const results = await Promise.all(
          procs.map(
            (p) =>
              new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
                let out = '';
                let err = '';
                p.stdout!.on('data', (d) => (out += d.toString()));
                p.stderr!.on('data', (d) => (err += d.toString()));
                p.once('close', (code) => resolve({ code, out, err }));
              }),
          ),
        );
        const winners = results.filter((r) => r.code === 0);
        const busy = results.filter((r) => r.code === INSTALL_EXIT_LOCK_BUSY);
        expect(winners).toHaveLength(1);
        expect(busy).toHaveLength(3);
        expect(results.some((r) => r.out.includes('CLOBBERED'))).toBe(false);
        expect(readFileSync(join(raceLock, 'pid'), 'utf8').trim()).toBe(String(process.pid));
        expect(existsSync(`${raceLock}.reclaim`)).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

// The display's files, numbers and GPUs: the cookie rotated at each start
// and private, the display number kept only while nothing of another user
// is on it, the socket directory's check, unpacked Xvfb packages and their
// retention, shells recognized from their environment, the GPUs from the
// driver's description, the kind of display wanted, the GUI helper placed
// only as its digest says, the messages to the helper laid out as it reads
// them.
import { afterEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:net';
import { posix } from 'node:path';
import { HUB_BIN } from '../../../../backend/shared/lib/brand.ts';
import { GUIDisplay } from '../../../../backend/shared/proto/agentproto/index.ts';
import { extended } from '../../../../backend/shared/testdata/extended.ts';
import { Display, FIRST_DISPLAY, VERSION_RETENTION_MS, rootOnly } from '../display.ts';
import { launchDisplayServer, type ServerHost } from '../display/server.ts';
import type { State } from '../display/types.ts';
import { pidExists } from '../display/xauth.ts';
import { gpuNode, nvidiaGPUs, wantOf, type GPUPaths } from '../gpu.ts';
import {
  HelperFile,
  In,
  JOB_LEN,
  STAGING_RETENTION_MS,
  decode,
  encodeJobs,
  helperRoot,
  Out,
  pruneHelpers,
  runHelper,
  videoOpen,
} from '../helper.ts';

const linux = process.platform === 'linux';
const temps: string[] = [];
const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync('/tmp/gd-');
  temps.push(d);
  return d;
};

function display(o: Partial<ConstructorParameters<typeof Display>[0]> = {}) {
  const home = tmp();
  const run = posix.join(home, 'run');
  const host = posix.join(home, '.d', 'hosts', 'h1');
  mkdirSync(run, { recursive: true, mode: 0o700 });
  mkdirSync(host, { recursive: true });
  const xTmp = tmp();
  mkdirSync(`${xTmp}/.X11-unix`, { mode: 0o1777 });
  chmodSync(`${xTmp}/.X11-unix`, 0o1777);
  const d = new Display({
    home,
    host,
    run,
    hcSocket: posix.join(run, 'hc.sock'),
    environ: () => ({ PATH: '/usr/bin:/bin' }),
    logger: () => {},
    helper: async () => '/nonexistent',
    xTmp,
    path: tmp(),
    linux: true,
    ...o,
  });
  return { d, home, run, xTmp };
}

/** The cookie of an Xauthority file of one MIT-MAGIC-COOKIE-1. */
function parseXauth(b: Buffer): Buffer | null {
  let o = 2;
  const fields: Buffer[] = [];
  for (let i = 0; i < 4; i++) {
    if (o + 2 > b.length) return null;
    const n = b.readUInt16BE(o);
    o += 2;
    if (o + n > b.length) return null;
    fields.push(b.subarray(o, o + n));
    o += n;
  }
  if (fields[2].toString() !== 'MIT-MAGIC-COOKIE-1' || fields[3].length !== 16) return null;
  return fields[3];
}

test('each start writes a new private cookie for both files', async () => {
  const { d } = display();
  await (d as unknown as { newCookie(n: number): Promise<void> }).newCookie(21);
  const server = readFileSync(d.serverAuthPath());
  const c1 = parseXauth(server)!;
  expect(c1).toHaveLength(16);
  expect(parseXauth(readFileSync(d.xauthPath()))).toEqual(c1);
  for (const p of [d.serverAuthPath(), d.xauthPath()]) expect(statSync(p).mode & 0o777).toBe(0o600);
  // FamilyWild, address empty, display 21, MIT-MAGIC-COOKIE-1.
  expect([...server.subarray(0, 10)]).toEqual([0xff, 0xff, 0, 0, 0, 2, 0x32, 0x31, 0, 18]);
  await (d as unknown as { newCookie(n: number): Promise<void> }).newCookie(21);
  expect(parseXauth(readFileSync(d.serverAuthPath()))).not.toEqual(c1);
});

// A reservation is kept only while nothing of another user's, and no other
// server, is on the number: another user could pose as the X server.
test('the display number', async () => {
  const { d } = display();
  const n = await d.locked(() => d.display());
  expect(n).toBe(FIRST_DISPLAY);
  expect(await d.locked(() => d.display())).toBe(n);
  const me = process.getuid!();
  const other = me + 1;
  expect(await d.usable(n, { display: 0 }, me)).toBe(true);
  // Files of another user (played by another uid) make it unusable.
  writeFileSync(d.xLock(n), '         0\n');
  expect(await d.usable(n, { display: 0 }, other)).toBe(false);
  expect(await d.usable(n, { display: 0 }, me)).toBe(true);
  // A live lock of another server of ours moves the reservation.
  writeFileSync(d.xLock(n), `${String(process.pid).padStart(10)}\n`);
  expect(await d.locked(() => d.display())).not.toBe(n);
  rmSync(d.xLock(n));
  if (!linux) return; // peer credentials of the display's sockets: Linux
  // A listener counts only when it is the server this instance started.
  const listen = (path: string) =>
    new Promise<void>((res) => {
      const s = createServer((c) => c.destroy());
      servers.push(s);
      s.listen(path, () => res());
    });
  await listen(d.xSocket(n));
  expect(await d.usable(n, { display: 0 }, me)).toBe(false);
  expect(await d.usable(n, { display: 0, pid: process.pid }, other)).toBe(false);
  expect(await d.usable(n, { display: n, pid: process.pid }, me)).toBe(true);
  await d.writeState({ display: n, pid: 999999999 });
  expect(await d.running(n)).toBe(false); // a server this instance did not start
  await d.writeState({ display: n, pid: process.pid });
  // Without its abstract socket, which anyone could take.
  expect(await d.running(n)).toBe(false);
  await listen('\0' + d.xSocket(n));
  expect(await d.running(n)).toBe(true);
});

// The socket directory must not be a link, another user's directory or an
// unprotected directory; each problem reports its specific cause and detail.
test('the socket directory', async () => {
  const { d, xTmp } = display();
  const dir = `${xTmp}/.X11-unix`;
  expect(await d.x11DirSafe()).toBe(true);
  // Missing sticky bit on group/world-writable directory.
  chmodSync(dir, 0o777);
  expect(await d.x11DirSafe()).toBe(false);
  const modeErr = await d.checkX11Dir();
  expect(modeErr?.message).toContain('mode 0777');
  expect(modeErr?.message).toContain('without the sticky bit');
  expect(modeErr?.detail).toEqual({
    code: 'x11_dir_mode',
    path: dir,
    mode: '0777',
    ...(process.getuid?.() !== 0 ? { owned_by_self: true } : {}),
  });
  chmodSync(dir, 0o770);
  expect(await d.x11DirSafe()).toBe(false);
  chmodSync(dir, 0o755);
  expect(await d.x11DirSafe()).toBe(true);
  // Symbolic link.
  rmSync(dir, { recursive: true });
  symlinkSync(tmp(), dir);
  expect(await d.x11DirSafe()).toBe(false);
  await expect(d.locked(() => d.display())).rejects.toThrow('symbolic link');
  const symSt = await d.status();
  expect(symSt.error_detail).toEqual({ code: 'x11_dir_symlink', path: dir });
  // Regular file instead of directory.
  rmSync(dir);
  writeFileSync(dir, '');
  const fileErr = await d.checkX11Dir();
  expect(fileErr?.detail).toEqual({ code: 'x11_dir_not_dir', path: dir });
  expect(fileErr?.message).toContain('is not a directory');
  // Owned by another user (e.g. another service's Xvfb created it first).
  rmSync(dir);
  mkdirSync(dir, { mode: 0o1777 });
  chmodSync(dir, 0o1777);
  const actualUid = statSync(dir).uid;
  const me = actualUid === 1000 ? 1001 : 1000;
  const passwd = posix.join(tmp(), 'passwd');
  writeFileSync(
    passwd,
    `root:x:0:0:root:/root:/bin/sh\nopenbot:x:${actualUid}:988::/:/bin/sh\nubuntu:x:${me}:${me}::/home/ubuntu:/bin/sh\n`,
  );
  const { d: other } = display({ xTmp, uid: me, passwd });
  const ownerErr = await other.checkX11Dir();
  expect(ownerErr?.message).toContain(`owned by openbot (uid ${actualUid}) (mode 1777), not root or ubuntu (uid ${me})`);
  expect(ownerErr?.message).toContain(`sudo chown root:root ${dir} && sudo chmod 1777 ${dir}`);
  expect(ownerErr?.detail).toEqual({
    code: 'x11_dir_owner',
    path: dir,
    owner: `openbot (uid ${actualUid})`,
    user: `ubuntu (uid ${me})`,
    mode: '1777',
  });
  const ownerSt = await other.status();
  expect(ownerSt.error).toBe(ownerErr?.message);
  expect(ownerSt.error_detail).toEqual(ownerErr?.detail);
});

test('unpacked packages are found, the old ones pruned', async () => {
  if (existsSync('/usr/bin/Xvfb') || existsSync('/usr/local/bin/Xvfb')) return; // installed system-wide
  const { d } = display();
  const exe = (dir: string) => {
    mkdirSync(posix.join(dir, 'usr', 'bin'), { recursive: true });
    writeFileSync(posix.join(dir, 'usr', 'bin', 'Xvfb'), '#!/bin/sh\n', { mode: 0o755 });
  };
  const old = posix.join(d.root(), '1.0');
  const cur = posix.join(d.root(), '2.0');
  const staging = posix.join(d.root(), '.fetch-x');
  exe(old);
  exe(cur);
  mkdirSync(staging);
  const past = (Date.now() - VERSION_RETENTION_MS - 3600_000) / 1000;
  utimesSync(old, past, past);
  utimesSync(staging, past, past);
  expect(await d.findXvfb()).toBe(posix.join(cur, 'usr', 'bin', 'Xvfb'));
  // Housekeeping removes only downloads that did not finish.
  await d.prune('', Date.now(), true);
  expect(existsSync(staging)).toBe(false);
  expect(existsSync(old)).toBe(true);
  await d.prune(cur);
  expect(existsSync(old)).toBe(false);
  expect(existsSync(cur)).toBe(true);
});

test.skipIf(!process.env.EXTENDED_TESTS || !linux)('shells started with the display are recognized', async () => {
  const { d } = display();
  const start = (display: string) => spawn('sleep', ['30'], { env: { ...process.env, DISPLAY: display } });
  const a = start(':77');
  const b = start(':78');
  try {
    for (const c of [a, b]) {
      const deadline = Date.now() + 5000;
      while ((await Bun.file(`/proc/${c.pid}/environ`).bytes()).length === 0 && Date.now() < deadline) await Bun.sleep(5);
    }
    const got = await d.shells([String(a.pid), String(b.pid), 'x', '1'], ':77');
    expect(got).toEqual([
      { pid: a.pid!, comm: 'sleep', display: true },
      { pid: b.pid!, comm: 'sleep' },
    ]);
  } finally {
    a.kill();
    b.kill();
  }
});

test('libraries preloaded into panes must be root-owned all the way up', async () => {
  const lib = posix.join(tmp(), 'libvglfaker.so');
  writeFileSync(lib, '');
  if (process.getuid!() !== 0) expect(await rootOnly(lib)).toBeNull();
  const sh = await rootOnly('/bin/sh');
  if (sh) expect(posix.isAbsolute(sh)).toBe(true);
});

/** The kernel's description of a machine's GPUs below a directory: NVIDIA
 * ones as "pci=minor", render nodes as "pci=driver" (renderD128 and up,
 * regular files that open). */
function fakeGPUs(gpus: string[], nodes: string[]): GPUPaths {
  const dir = tmp();
  const p = { nvidiaProc: `${dir}/proc`, drmSys: `${dir}/sys`, drmDev: `${dir}/dev` };
  mkdirSync(p.nvidiaProc, { recursive: true });
  gpus.forEach((g, i) => {
    const [pci, minor] = g.split('=');
    mkdirSync(`${p.nvidiaProc}/${pci}`, { recursive: true });
    const uuid = `GPU-${String(i).padStart(8, '0')}-ef14-0f75-9eae-00d68420e0d7`;
    writeFileSync(
      `${p.nvidiaProc}/${pci}/information`,
      `Model: \t\t NVIDIA RTX PRO 6000\nIRQ:   \t\t 292\nGPU UUID: \t ${uuid}\nBus Location: \t ${pci}\nDevice Minor: \t ${minor}\nGPU Excluded:\t No\n`,
    );
  });
  mkdirSync(p.drmDev, { recursive: true });
  nodes.forEach((n, i) => {
    const [pci, driver] = n.split('=');
    const name = `renderD${128 + i}`;
    writeFileSync(`${p.drmDev}/${name}`, '', { mode: 0o600 });
    const dev = `${dir}/devices/${pci}`;
    const drv = `${dir}/drivers/${driver}`;
    mkdirSync(dev, { recursive: true });
    mkdirSync(drv, { recursive: true });
    symlinkSync(drv, `${dev}/driver`);
    mkdirSync(`${p.drmSys}/${name}`, { recursive: true });
    symlinkSync(dev, `${p.drmSys}/${name}/device`);
    // Its primary node, numbered from 1 as on machines with a BMC's card0.
    writeFileSync(`${p.drmDev}/card${i + 1}`, '', { mode: 0o600 });
    mkdirSync(`${p.drmSys}/card${i + 1}`, { recursive: true });
    symlinkSync(dev, `${p.drmSys}/card${i + 1}/device`);
  });
  return p;
}

describe('GPUs', () => {
  // NVIDIA GPUs are listed in bus order with the driver's own numbering;
  // the display draws with the driver's first one, whose render node need
  // not be the first.
  test('the display GPU', async () => {
    let p = fakeGPUs(
      ['0000:11:00.0=1', '0000:61:00.0=0', '0000:91:00.0=3', '0000:E1:00.0=2'],
      ['0000:61:00.0=nvidia', '0000:11:00.0=nvidia', '0000:e1:00.0=nvidia', '0000:91:00.0=nvidia'],
    );
    const gpus = await nvidiaGPUs(p);
    expect(gpus).toHaveLength(4);
    expect(gpus[1]).toMatchObject({ index: 1, minor: 0, pci: '0000:61:00.0' });
    expect(gpus[3].pci).toBe('0000:e1:00.0');
    expect(gpus[0]).toMatchObject({ uuid: 'GPU-00000000-ef14-0f75-9eae-00d68420e0d7', model: 'NVIDIA RTX PRO 6000' });
    expect(gpus[1].card).toBe(`${p.drmDev}/card1`);
    const uuid = (i: number) => `GPU-${String(i).padStart(8, '0')}-ef14-0f75-9eae-00d68420e0d7`;
    expect(await gpuNode(gpus, p)).toEqual({ node: `${p.drmDev}/renderD128`, nvidia: true, minor: 0, uuid: uuid(1) });
    // The GPU chosen, unless blocked; a blocked GPU is never taken.
    expect(await gpuNode(gpus, p, { choice: uuid(2), blocked: [] })).toEqual({
      node: `${p.drmDev}/renderD131`,
      nvidia: true,
      minor: 3,
      uuid: uuid(2),
    });
    expect(await gpuNode(gpus, p, { choice: uuid(2), blocked: [uuid(2), uuid(1)] })).toMatchObject({ minor: 1, uuid: uuid(0) });
    expect(wantOf(uuid(2), `${uuid(1)},bad,${uuid(3)}`)).toEqual({ choice: uuid(2), blocked: [uuid(1), uuid(3)] });
    expect(wantOf('0', undefined)).toEqual({ choice: 'auto', blocked: [] });
    // Its node cannot be opened: the first one that can.
    rmSync(`${p.drmDev}/renderD128`);
    expect(await gpuNode(gpus, p)).toEqual({ node: `${p.drmDev}/renderD129`, nvidia: true, minor: 1, uuid: uuid(0) });
    // No NVIDIA GPU: the first render node.
    p = fakeGPUs([], ['0000:00:02.0=i915', '0000:01:00.0=amdgpu']);
    expect(await gpuNode(await nvidiaGPUs(p), p)).toEqual({ node: `${p.drmDev}/renderD128`, nvidia: false });
    p = fakeGPUs([], []);
    expect((await gpuNode(await nvidiaGPUs(p), p)).node).toBe('');
  });

  // H.264 through VA-API is encoded first on the GPU the display draws
  // with, when that is not an NVIDIA GPU (NVENC follows the chosen one).
  test('the render node VA-API encodes on', async () => {
    const { d } = display();
    expect(await d.vaapiNode()).toBe(0);
    await d.writeState({ display: 1, kind: 'xwayland', node: '/dev/dri/renderD129' });
    expect(await d.vaapiNode()).toBe(129);
    await d.writeState({ display: 1, kind: 'xwayland', node: '/dev/dri/renderD128', minor: 0, gpu: 'GPU-00000000-ef14' });
    expect(await d.vaapiNode()).toBe(0);
    await d.writeState({ display: 1, kind: 'xvfb' });
    expect(await d.vaapiNode()).toBe(0);
    await d.writeState({ display: 1, kind: 'xwayland', node: '/dev/dri/card1' });
    expect(await d.vaapiNode()).toBe(0);
  });

  // A GPU whose description lacks the minor or a well-formed UUID, or that
  // the driver excludes, is not listed: its UUID goes into environments.
  test('malformed descriptions', async () => {
    const p = fakeGPUs(['0000:11:00.0=1', '0000:61:00.0=0'], []);
    writeFileSync(`${p.nvidiaProc}/0000:11:00.0/information`, "Model: X\nGPU UUID: GPU-12345678' ; rm -rf\nDevice Minor: 1\n");
    mkdirSync(`${p.nvidiaProc}/0000:91:00.0`);
    writeFileSync(
      `${p.nvidiaProc}/0000:91:00.0/information`,
      'Model: X\nGPU UUID: GPU-12345678-aaaa\nDevice Minor: 2\nGPU Excluded: Yes\n',
    );
    const gpus = await nvidiaGPUs(p);
    expect(gpus).toHaveLength(1);
    expect(gpus[0]).toMatchObject({ pci: '0000:61:00.0', index: 0 });
  });

  // The plain display is started when it is asked for, where there is no
  // Xwayland or GPU, and after the GPU display failed to start.
  test('the kind of display wanted', async () => {
    if (!linux) return;
    const bin = tmp();
    writeFileSync(`${bin}/Xwayland`, '#!/bin/sh\n', { mode: 0o755 });
    let gpu = fakeGPUs([], ['0000:00:02.0=i915']);
    const { d } = display({ path: bin, gpu });
    expect(await d.wanted('auto')).toBe('xwayland');
    expect(await d.wanted('xvfb')).toBe('xvfb');
    d.accelErr = 'glamor';
    expect(await d.wanted('auto')).toBe('xvfb');
    d.accelErr = '';
    gpu = fakeGPUs([], []);
    const { d: none } = display({ path: bin, gpu });
    expect(await none.wanted('auto')).toBe('xvfb');
  });
});

/** Waits until pid is gone, then kills it if it is not (the test failed). */
async function gone(pid: number): Promise<boolean> {
  const deadline = Date.now() + 10_000;
  while (pidExists(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  const was = !pidExists(pid);
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // gone
  }
  return was;
}

// A display server that never comes to serve its display is ended, and
// the lock file and socket it took (an X server's own way) go with it,
// also when its state cannot be recorded: nothing else would end it.
describe('a display server that does not serve', () => {
  function serverHost(o: { writeState?: (st: State) => Promise<void> } = {}) {
    const dir = tmp();
    const xLock = posix.join(dir, '.X7-lock');
    const xSocket = posix.join(dir, 'X7');
    const bin = posix.join(dir, 'Xvfb');
    // -help: no -terminate delay; else the display's lock and socket, then
    // a wait in the same process.
    writeFileSync(bin, `#!/bin/sh\n[ "$1" = -help ] && exit 0\nprintf '%10d\\n' $$ > '${xLock}'\n: > '${xSocket}'\nexec sleep 60\n`, {
      mode: 0o755,
    });
    let pid = 0;
    const host: ServerHost = {
      home: dir,
      host: dir,
      environ: () => ({ PATH: '/usr/bin:/bin' }),
      logger: () => {},
      helper: async () => '/nonexistent',
      root: () => posix.join(dir, 'root'),
      serverAuthPath: () => posix.join(dir, 'auth'),
      xSocket: () => xSocket,
      xLock: () => xLock,
      readState: async () => ({ display: 0 }),
      writeState: async (st) => {
        pid = st.pid ?? 0;
        await o.writeState?.(st);
      },
      running: async () => false,
      newCookie: async () => {},
      gpuDisplay: async () => null,
      findXvfb: async () => bin,
    };
    return { host, xLock, xSocket, pid: () => pid };
  }

  extended(
    'one whose state cannot be recorded is ended',
    async () => {
      const h = serverHost({
        writeState: async () => {
          throw new Error('disk full');
        },
      });
      await expect(launchDisplayServer(h.host, 7, GUIDisplay.Xvfb)).rejects.toThrow('disk full');
      expect(h.pid()).toBeGreaterThan(0);
      expect(await gone(h.pid())).toBe(true);
    },
    30_000,
  );

  extended(
    'one that does not take the display in time is ended, its lock and socket removed',
    async () => {
      const h = serverHost();
      await expect(launchDisplayServer(h.host, 7, GUIDisplay.Xvfb, { startMs: 500, termMs: 2000 })).rejects.toThrow(
        'did not take display :7',
      );
      expect(await gone(h.pid())).toBe(true);
      expect([existsSync(h.xLock), existsSync(h.xSocket)]).toEqual([false, false]);
    },
    30_000,
  );
});

describe('the GUI helper', () => {
  const bytes = Buffer.from('#!/bin/sh\necho helper\n');
  const digest = createHash('sha256').update(bytes).digest('hex');

  // A command that prints more than its bound is ended, not left blocked
  // on the pipe nobody reads any more.
  extended(
    'a command that prints too much is ended',
    async () => {
      const dir = tmp();
      const pidFile = posix.join(dir, 'pid');
      await expect(
        runHelper('/bin/sh', ['-c', `echo $$ > '${pidFile}'; exec yes`], {
          env: { PATH: '/usr/bin:/bin' },
          cwd: dir,
          logger: () => {},
          timeoutMs: 60_000,
        }),
      ).rejects.toThrow('printed too much');
      expect(await gone(Number(readFileSync(pidFile, 'utf8')))).toBe(true);
    },
    30_000,
  );

  test('it is placed as its digest says, and placed again when changed', async () => {
    const base = tmp();
    const f = new HelperFile(base, async () => ({ bytes, digest }));
    const p = await f.path();
    expect(p).toBe(posix.join(helperRoot(base), digest.slice(0, 16), `${HUB_BIN}-gui`));
    expect(statSync(p).mode & 0o777).toBe(0o700);
    expect(statSync(helperRoot(base)).mode & 0o777).toBe(0o700);
    expect(readFileSync(p)).toEqual(bytes);
    // Changed on disk: replaced by the carried one before it is used.
    writeFileSync(p, '#!/bin/sh\necho another\n');
    expect(readFileSync(await f.path())).toEqual(bytes);
    // A build that carries none fails.
    await expect(new HelperFile(base, async () => null).path()).rejects.toThrow('carries no GUI helper');
    // Bytes that do not match their digest are refused.
    await expect(new HelperFile(tmp(), async () => ({ bytes, digest: 'a'.repeat(64) })).path()).rejects.toThrow('does not match');
  });

  test('helpers of other builds and unfinished extractions go', async () => {
    const base = tmp();
    const root = helperRoot(base);
    const keep = posix.join(root, 'keep');
    const old = posix.join(root, 'old');
    const fresh = posix.join(root, 'fresh');
    const staging = posix.join(root, '.fetch-1');
    for (const d of [keep, old, fresh, staging]) mkdirSync(d, { recursive: true });
    const now = Date.now();
    const age = (d: string, ms: number) => utimesSync(d, (now - ms) / 1000, (now - ms) / 1000);
    age(keep, 2 * VERSION_RETENTION_MS);
    age(old, VERSION_RETENTION_MS + 1000);
    age(staging, STAGING_RETENTION_MS + 1000);
    await pruneHelpers(base, 'keep', now);
    expect([keep, old, fresh, staging].map(existsSync)).toEqual([true, false, true, false]);
  });

  // The layout proto.zig reads (job_len, little-endian).
  test('jobs as the helper reads them', () => {
    const b = encodeJobs([
      { window: 0x01020304, drawable: 5, x: -1, y: 2, w: 640, h: 480, seq: 9, enc: 1 },
      { window: 7, drawable: 7, x: 0, y: 0, w: 64, h: 64, seq: 10, enc: 3, stream: 3, key: true },
    ]);
    expect(b.length).toBe(2 + 2 * JOB_LEN);
    expect(b.readUInt16LE(0)).toBe(2);
    expect([...b.subarray(2, 2 + JOB_LEN)]).toEqual([
      4, 3, 2, 1, 5, 0, 0, 0, 0xff, 0xff, 2, 0, 128, 2, 224, 1, 9, 0, 0, 0, 1, 0, 0, 0, 0, 0,
    ]);
    const v = b.subarray(2 + JOB_LEN);
    expect([v[20], v.readUInt32LE(21), v[25]]).toEqual([3, 3, 1]);
    expect(() => encodeJobs([])).toThrow();
    // A stream's encoder starts apart (proto.zig video_open).
    const o = videoOpen(7, 640, 360, ['avc1', 'vp8', 'nope']);
    expect([o.readUInt32LE(0), o[4]]).toEqual([12, In.VideoOpen]);
    expect([...o.subarray(5)]).toEqual([7, 0, 0, 0, 0x80, 2, 0x68, 1, 2, 1, 2]);
    expect(() => videoOpen(7, 640, 360, ['nope'])).toThrow();
    // The NVIDIA GPUs it may use, and the render node VA-API tries first
    // (with no GPUs: an empty list before it); anything but a render
    // node's minor is left out.
    const head = [7, 0, 0, 0, 0x80, 2, 0x68, 1, 1, 1, 0];
    expect([...videoOpen(7, 640, 360, ['avc1'], 'GPU-a').subarray(5)]).toEqual([...head, 5, ...Buffer.from('GPU-a')]);
    expect([...videoOpen(7, 640, 360, ['avc1'], 'GPU-a', 129).subarray(5)]).toEqual([...head, 5, ...Buffer.from('GPU-a'), 129]);
    expect([...videoOpen(7, 640, 360, ['avc1'], '', 128).subarray(5)]).toEqual([...head, 0, 128]);
    for (const bad of [127, 256, 0, 1.5]) expect([...videoOpen(7, 640, 360, ['avc1'], '', bad).subarray(5)]).toEqual(head);
  });

  test('a stream that started, or not', () => {
    const name = Buffer.from('h264_nvenc');
    const err = Buffer.from('');
    const b = Buffer.alloc(4 + 1 + 1 + name.length + 4 + 2 + err.length);
    b.writeUInt32LE(7, 0);
    b[4] = 1;
    b[5] = name.length;
    name.copy(b, 6);
    b.writeUInt16LE(640, 6 + name.length);
    b.writeUInt16LE(368, 8 + name.length);
    expect(decode(Out.VideoReady, b)).toEqual({ t: Out.VideoReady, stream: 7, ok: true, name: 'h264_nvenc', w: 640, h: 368, error: '' });
    expect(() => decode(Out.VideoReady, b.subarray(0, 8))).toThrow('short');
  });

  test('its messages are read whole or refused', () => {
    expect(decode(Out.Gone, Buffer.from([5, 0, 0, 0]))).toEqual({ t: Out.Gone, id: 5 });
    expect(() => decode(Out.Gone, Buffer.from([5, 0]))).toThrow('short');
    expect(() => decode(99, Buffer.alloc(0))).toThrow('unknown');
    const title = Buffer.from('a ✓');
    const w = Buffer.alloc(20 + title.length + 2);
    w.writeUInt32LE(9, 0);
    w.writeUInt16LE(100, 4);
    w.writeUInt16LE(50, 6);
    w.writeUInt16LE(title.length, 16);
    title.copy(w, 18);
    expect(decode(Out.Window, w.subarray(0, 18 + title.length + 2))).toMatchObject({ id: 9, w: 100, h: 50, title: 'a ✓', terminal: '' });
  });
});

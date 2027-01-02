// The monitor's machine side through the wire: the actions as the hub
// calls them (#kernel/agent.ts, the protocol's schemas checking the
// results), on this machine and over a Linux /proc and /sys of fixtures,
// and the checks of a signal.
import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { call } from '../../../../backend/kernel/agent.ts';
import { Op } from '../../../../backend/shared/proto/agentproto/index.ts';
import { Fail } from '../../../../backend/shared/lib/fail.ts';
import { machineOf, rig, type Rig } from '../../../../backend/machine/testing.ts';
import { monitorMachine, type MonitorOptions } from '../index.ts';
import { darwinMetrics } from '../darwin.ts';
import { Bounded } from '../io.ts';
import { linuxMetrics, linuxProcesses } from '../linux.ts';
import { Rates } from '../rates.ts';
import { MONITOR_DEFAULTS, type Sampling } from '../sample.ts';
import { monitorProtocol } from '../../protocol.ts';
import { extended } from '../../../../backend/shared/testdata/extended.ts';

let r: Rig | undefined;
afterEach(async () => {
  await r?.close();
  r = undefined;
});
const roots: string[] = [];
afterAll(() => roots.forEach((d) => rmSync(d, { recursive: true, force: true })));

async function start(o: Partial<MonitorOptions> = {}) {
  r = await rig({ features: [monitorMachine(o)] });
  const m = machineOf(r.session);
  return {
    metrics: (timeoutMs?: number, summary?: boolean) =>
      call(m, monitorProtocol, 'metrics', summary ? { summary: true } : {}, { timeoutMs }),
    processes: (timeoutMs?: number) => call(m, monitorProtocol, 'processes', {}, { timeoutMs }),
    signal: (pid: number, signal: string) => call(m, monitorProtocol, 'signal', { pid, signal }),
    volumesList: () => call(m, monitorProtocol, 'volumesList', {}),
    volumeAct: (id: string, action: 'mount' | 'unmount' | 'eject') => call(m, monitorProtocol, 'volumeAct', { id, action }),
    /** The machine's own answer to any pid (the hub's schema bounds it
     * before it sends). */
    rawSignal: async (pid: number, signal: string) => {
      try {
        await r!.session.request({ op: Op.Plugin, plugin: 'monitor', action: 'signal', params: { pid, signal } });
        return 'sent';
      } catch (e) {
        return (e as { reply?: { code?: string } }).reply?.code ?? 'failed';
      }
    },
  };
}

/** A tree of files (path relative to root → content). */
function tree(files: Record<string, string | Buffer>): string {
  const root = mkdtempSync(join(tmpdir(), 'mon-'));
  roots.push(root);
  for (const [p, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), content);
  }
  return root;
}

const refusal = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof Fail) return e.code;
    throw e;
  }
  throw new Error('not refused');
};

describe('on this machine', () => {
  // It runs this machine's ps, top, sysctl… each bounded by cmdTimeoutMs.
  extended(
    'metrics and processes as the hub reads them; the second sample has rates',
    async () => {
      const a = await start();
      const m = await a.metrics(25_000);
      expect(m.os).toBe(process.platform);
      expect(m.cpu.cores).toBeGreaterThan(0);
      expect(m.memory.totalBytes).toBeGreaterThan(0);
      expect(m.memory.usedPct).toBeGreaterThan(0);
      expect(m.memory.usedPct).toBeLessThanOrEqual(100);
      expect(m.disks?.length).toBeGreaterThan(0);
      expect(m.uptimeSec).toBeGreaterThan(0);
      const m2 = await a.metrics(25_000);
      expect(m2.timestampMs).toBeGreaterThanOrEqual(m.timestampMs);
      expect(m2.network.rxBytes).toBeGreaterThanOrEqual(0);
      const p = await a.processes(25_000);
      expect(p.total).toBeGreaterThan(0);
      const me = p.processes?.find((x) => x.pid === process.pid);
      expect(me?.user).toBe(execFileSync('id', ['-un'], { encoding: 'utf8' }).trim());
      expect(me?.ppid).toBe(process.ppid);
      expect(me?.rssBytes).toBeGreaterThan(0);
    },
    30_000,
  );

  extended(
    'reads real tty and cwd for a process attached to a PTY, and leaves both unset for a detached process',
    async () => {
      if (process.platform !== 'darwin' && process.platform !== 'linux') return;
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mon-pty-')));
      let ptyChild: ReturnType<typeof Bun.spawn> | undefined;
      let detachedChild: ReturnType<typeof spawn> | undefined;
      try {
        let ptyOut = '';
        let ready!: (ttyPath: string) => void;
        let failReady!: (err: Error) => void;
        const readyPromise = new Promise<string>((res, rej) => {
          ready = res;
          failReady = rej;
        });
        ptyChild = Bun.spawn(['/bin/sh', '-c', 'printf "READY:%s\\n" "$(tty)"; exec sleep 30'], {
          cwd: dir,
          terminal: {
            cols: 80,
            rows: 24,
            data(_term, chunk) {
              ptyOut += Buffer.from(chunk).toString('utf8');
              const m = /READY:(\/dev\/[^\r\n]+)/.exec(ptyOut);
              if (m) ready(m[1]);
            },
          },
        });
        void ptyChild.exited.then((code) => failReady(new Error(`PTY child exited early (${code}): ${ptyOut}`)));
        let readyTimer: ReturnType<typeof setTimeout> | undefined;
        let ttyPath: string;
        try {
          ttyPath = await Promise.race([
            readyPromise,
            new Promise<never>((_, rej) => {
              readyTimer = setTimeout(() => rej(new Error(`timed out waiting for PTY child: ${ptyOut}`)), 10_000);
            }),
          ]);
        } finally {
          clearTimeout(readyTimer);
        }

        detachedChild = spawn('sleep', ['30'], { cwd: dir, stdio: 'ignore', detached: true });
        expect(detachedChild.pid).toBeGreaterThan(0);

        const a = await start({ sampleTtlMs: 0 });
        const snap = await a.processes(25_000);

        const ptyProc = snap.processes.find((x) => x.pid === ptyChild!.pid);
        expect(ptyProc).toBeDefined();
        const expectedTty = ttyPath.replace(/^\/dev\//, '');
        expect(ptyProc?.tty).toBe(expectedTty);
        if (process.platform === 'linux') expect(ptyProc?.tty).toMatch(/^pts\/\d+$/);
        if (process.platform === 'darwin') expect(ptyProc?.tty).toMatch(/^ttys\d+$/);
        expect(ptyProc?.cwd).toBe(dir);

        const noTtyProc = snap.processes.find((x) => x.pid === detachedChild!.pid);
        expect(noTtyProc).toBeDefined();
        expect(noTtyProc?.tty).toBeUndefined();
        expect(noTtyProc?.cwd).toBeUndefined();
      } finally {
        if (ptyChild) {
          try {
            ptyChild.kill('SIGKILL');
          } catch {
            // already exited
          }
          ptyChild.terminal?.close();
          await ptyChild.exited.catch(() => {});
        }
        if (detachedChild) {
          try {
            detachedChild.kill('SIGKILL');
          } catch {
            // already exited
          }
          await new Promise<void>((res) => {
            if (detachedChild!.exitCode !== null || detachedChild!.signalCode !== null) res();
            else detachedChild!.once('exit', () => res());
          });
        }
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});

describe('Linux', () => {
  /** A /proc of one process (4242, owned by the test's user) and a sample
   * of the machine's counters at stage n. */
  function proc(n: number) {
    const auxv = Buffer.alloc(32);
    auxv.writeBigUInt64LE(6n, 0); // AT_PAGESZ
    auxv.writeBigUInt64LE(4096n, 8);
    return {
      stat: `cpu  ${100 + 100 * n} 0 100 ${800 + 100 * n} 0 0 0 0 0 0\ncpu0 ${50 + 100 * n} 0 50 ${400 + 100 * n} 0 0 0 0 0 0\n`,
      loadavg: '0.50 0.25 0.10 1/100 4242\n',
      uptime: '1000.50 900.00\n',
      meminfo: 'MemTotal: 1000000 kB\nMemAvailable: 250000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n',
      'net/dev': `Inter-| Receive | Transmit\n face |bytes packets|bytes\n    lo: 5 1 0 0 0 0 0 0 5 1 0 0 0 0 0 0\n  eth0: ${1000 + 2000 * n} 1 0 0 0 0 0 0 ${500 * n} 1 0 0 0 0 0 0\n`,
      diskstats: `   8 0 sda 1 0 ${100 * n} 0 1 0 0 0 0 0 0\n`,
      mounts: '/dev/sda1 / ext4 rw 0 0\nproc /proc proc rw 0 0\n',
      'self/auxv': auxv,
      // 300 ticks of CPU after 3 of a run that started at tick 50000.
      '4242/stat': `4242 (python3) S 1 4242 4242 0 -1 0 0 0 0 0 ${250 + 100 * n} 50 0 0 20 0 1 0 50000 0 256 0`,
      '4242/cmdline': 'python3\0train.py\0',
    };
  }

  test('concurrent readers share samples and both kinds can read /proc together', async () => {
    const root = tree({ ...proc(0), mounts: '' });
    const a = await start({ platform: 'linux', procRoot: root, sysRoot: root, passwd: join(root, 'passwd'), cpuGapMs: 0 });
    const [m1, m2, p1, p2] = await Promise.all([a.metrics(), a.metrics(), a.processes(), a.processes()]);
    expect(m1).toEqual(m2);
    expect(p1).toEqual(p2);
    expect(m1.memory.totalBytes).toBe(1024e6);
    expect(p1.memTotalBytes).toBe(1024e6);
    expect(p1.total).toBe(1);
    writeFileSync(join(root, 'uptime'), '2000.50 1900.00\n');
    expect(await a.metrics()).toEqual(m1);
  });

  test('summary=true reuses in-flight and TTL-fresh full metrics projected to summary shape without re-sampling', async () => {
    const root = tree(Object.fromEntries(Object.entries(proc(0)).map(([k, v]) => [`proc/${k}`, v])));
    const sys = tree({
      'class/hwmon/hwmon0/name': 'coretemp',
      'class/hwmon/hwmon0/temp1_input': '52000',
    });
    const a = await start({ platform: 'linux', procRoot: join(root, 'proc'), sysRoot: sys, cpuGapMs: 25, sampleTtlMs: 5_000 });
    // Concurrent full + summary: summary attaches to in-flight full and projects cleanly.
    const [full, concSummary] = await Promise.all([a.metrics(), a.metrics(undefined, true)]);
    expect(full.disks.length).toBeGreaterThan(0);
    expect(full.sensors).toEqual({ temps: [{ chip: 'coretemp', label: 'temp1', tempC: 52 }] });
    expect(full.network.rxBytes).toBe(1000);
    expect(concSummary).toEqual({
      ...full,
      disks: [],
      sensors: undefined,
      network: { rxBytesPerSec: 0, txBytesPerSec: 0, rxBytes: 0, txBytes: 0 },
      diskIO: { readBytesPerSec: 0, writeBytesPerSec: 0, readBytes: 0, writeBytes: 0 },
    });

    // Mutate /proc/uptime within TTL: sequential summary still reuses TTL-fresh full without re-reading /proc!
    writeFileSync(join(root, 'proc', 'uptime'), '9999.00 9000.00\n');
    const freshSummary = await a.metrics(undefined, true);
    expect(freshSummary.uptimeSec).toBe(full.uptimeSec);
    expect(freshSummary).toEqual(concSummary);
  });

  test('linuxGPUs and linuxProcesses route nvidia-smi through io.cmd and keep D-state processes when cmdline times out', async () => {
    const files = Object.fromEntries(Object.entries(proc(0)).map(([k, v]) => [`proc/${k}`, v]));
    // Add a D-state process (PID 9999) whose cmdline read will time out (e.g. holding mmap_lock).
    files['proc/9999/stat'] = '9999 (stuck-io) D 1 9999 9999 0 -1 0 0 0 0 0 10 5 0 0 20 0 1 0 50000 0 64 0';
    files['proc/9999/cmdline'] = 'stuck-io\0--flag\0';
    const root = tree({ ...files, passwd: `me:x:${process.getuid!()}:0::/:/bin/sh\n` });
    const bin = tree({ 'nvidia-smi': '#!/bin/sh\necho "0, NVIDIA A100, 90, 2048, 40960, 55, 200.5, 400.0"\n' });
    chmodSync(join(bin, 'nvidia-smi'), 0o755);

    const io = new Bounded();
    const cmdCalls: string[] = [];
    const origCmd = io.cmd.bind(io);
    io.cmd = ((file: string, args: string[], o: { env: Record<string, string>; ms: number; signal?: AbortSignal }) => {
      cmdCalls.push(file);
      return origCmd(file, args, o);
    }) as typeof io.cmd;
    const origBytes = io.bytes.bind(io);
    io.bytes = ((path: string, ms: number) => {
      if (path.endsWith('/9999/cmdline')) return Promise.resolve(null);
      return origBytes(path, ms);
    }) as typeof io.bytes;

    const ac = new AbortController();
    const s: Sampling = {
      io,
      rates: new Rates(),
      o: {
        ...MONITOR_DEFAULTS,
        platform: 'linux',
        procRoot: join(root, 'proc'),
        sysRoot: root,
        passwd: join(root, 'passwd'),
        cpuGapMs: 0,
      },
      env: { PATH: `${bin}:${process.env.PATH ?? ''}` },
      signal: ac.signal,
    };

    const m = await linuxMetrics(s);
    expect(m.gpus[0]?.name).toBe('NVIDIA A100');
    expect(cmdCalls).toEqual(['nvidia-smi']);

    cmdCalls.length = 0;
    const procs = await linuxProcesses(s);
    expect(procs.total).toBe(2);
    expect(cmdCalls).toEqual(['nvidia-smi']);
    const stuck = procs.processes?.find((p) => p.pid === 9999);
    expect(stuck).toMatchObject({ pid: 9999, name: 'stuck-io', command: 'stuck-io', state: 'D' });
    const normal = procs.processes?.find((p) => p.pid === 4242);
    expect(normal).toMatchObject({ pid: 4242, name: 'python3', command: 'python3 train.py' });
  });

  test('metrics from /proc and /sys: CPU between samples (twice on the first), memory, rates, disks, GPUs, sensors', async () => {
    const root = tree(Object.fromEntries(Object.entries(proc(0)).map(([k, v]) => [`proc/${k}`, v])));
    const sys = tree({
      'class/hwmon/hwmon0/name': 'coretemp',
      'class/hwmon/hwmon0/temp1_input': '52000',
      'class/drm/card0/device/vendor': '0x1002',
      'class/drm/card0/device/gpu_busy_percent': '37',
      'class/drm/card0/device/mem_info_vram_used': '1073741824',
      'class/drm/card0/device/mem_info_vram_total': '4294967296',
      'class/drm/card0-DP-1/status': 'connected',
      'class/drm/card1/device/vendor': '0x10de',
    });
    // nvidia-smi on the PATH: its GPUs come first.
    const bin = tree({ 'nvidia-smi': '#!/bin/sh\necho "0, NVIDIA A100, 90, 2048, 40960, 55, 200.5, 400.0"\n' });
    chmodSync(join(bin, 'nvidia-smi'), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    let clock = 1_700_000_000_000;
    const nowSpy = spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      const a = await start({ platform: 'linux', procRoot: join(root, 'proc'), sysRoot: sys, cpuGapMs: 0, sampleTtlMs: 0 });
      // The first sample reads the CPU twice; between the same ticks: 0 %.
      const m = await a.metrics();
      expect(m.os).toBe('linux');
      expect(m.cpu).toMatchObject({ usagePct: 0, load1: 0.5, load5: 0.3, load15: 0.1, perCore: [0] });
      expect(m.uptimeSec).toBe(1000);
      expect(m.memory).toMatchObject({ totalBytes: 1024e6, usedBytes: 768e6, usedPct: 75 });
      expect(m.network).toMatchObject({
        rxBytes: 1000,
        txBytes: 0,
        rxBytesPerSec: 0,
        interfaces: [{ name: 'eth0', rxBytes: 1000, txBytes: 0 }],
      });
      expect(m.disks?.[0]).toMatchObject({ mount: '/', device: '/dev/sda1', fsType: 'ext4' });
      expect(m.gpus).toEqual([
        {
          index: 0,
          name: 'NVIDIA A100',
          vendor: 'nvidia',
          utilPct: 90,
          memUsedBytes: 2048 * 1024 * 1024,
          memTotalBytes: 40960 * 1024 * 1024,
          memPct: 5,
          tempC: 55,
          powerW: 200.5,
          powerLimitW: 400,
        },
        { index: 1, name: 'AMD GPU (card0)', vendor: 'amd', utilPct: 37, memUsedBytes: 1073741824, memTotalBytes: 4294967296, memPct: 25 },
      ]);
      expect(m.sensors).toEqual({ temps: [{ chip: 'coretemp', label: 'temp1', tempC: 52 }] });

      // The counters move on: shares and rates are the interval's.
      for (const [k, v] of Object.entries(proc(1))) writeFileSync(join(root, 'proc', k), v);
      clock += 1000;
      const m2 = await a.metrics();
      // total +200, idle +100 -> 50 %; cpu0 likewise.
      expect(m2.cpu.usagePct).toBe(50);
      expect(m2.cpu.perCore).toEqual([50]);
      expect(m2.network.rxBytes).toBe(3000);
      expect(m2.network.rxBytesPerSec).toBeGreaterThan(0);
      expect(m2.diskIO.readBytes).toBe(100 * 512);
      expect(m2.diskIO.readBytesPerSec).toBeGreaterThan(0);

      // Summary mode skips /sys sensor/fan walks, statfs disk table walks, and net/diskIO counter reads while keeping CPU, RAM, and GPUs.
      const mSummary = await a.metrics(undefined, true);
      expect(mSummary.disks).toEqual([]);
      expect(mSummary.sensors).toBeUndefined();
      expect(mSummary.cpu.usagePct).toBe(50);
      expect(mSummary.network.rxBytes).toBe(0);
      expect(mSummary.diskIO.readBytes).toBe(0);
      expect(mSummary.memory.totalBytes).toBe(1024e6);
      expect(mSummary.gpus).toHaveLength(2);
    } finally {
      nowSpy.mockRestore();
      process.env.PATH = path;
    }
  });

  test("processes from /proc: the first share since the process started, then the interval's; owner, command, age, GPU memory", async () => {
    const files = Object.fromEntries(Object.entries(proc(0)).map(([k, v]) => [`proc/${k}`, v]));
    const root = tree({ ...files, passwd: `nobody:x:65534:65534::/:/bin/false\nme:x:${process.getuid!()}:0::/:/bin/sh\n` });
    const bin = tree({ 'nvidia-smi': '#!/bin/sh\necho "4242, 512"\n' });
    chmodSync(join(bin, 'nvidia-smi'), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    let clock = 1_700_000_000_000;
    const nowSpy = spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      const a = await start({ platform: 'linux', procRoot: join(root, 'proc'), passwd: join(root, 'passwd'), sampleTtlMs: 0 });
      const p = await a.processes();
      expect(p).toMatchObject({ total: 1, memTotalBytes: 1024e6 });
      // 300 ticks (3 s) over the 500.5 s since it started at 500 s.
      expect(p.processes?.[0]).toEqual({
        pid: 4242,
        ppid: 1,
        name: 'python3',
        command: 'python3 train.py',
        user: 'me',
        cpuPct: 0.6,
        memPct: 0.1,
        rssBytes: 256 * 4096,
        state: 'S',
        elapsed: '08:20',
        gpuMemBytes: 512 * 1024 * 1024,
      });
      writeFileSync(join(root, 'proc', '4242', 'stat'), proc(1)['4242/stat']);
      clock += 100;
      const p2 = await a.processes();
      // 100 ticks (1 s) in 0.1 s: a busy process.
      expect(p2.processes?.[0].cpuPct).toBeGreaterThan(100);
    } finally {
      nowSpy.mockRestore();
      process.env.PATH = path;
    }
  });
});

describe('a terminal’s processes', () => {
  test('say their terminal and, the user’s own, their directory, which maps them to panes', async () => {
    const pts3 = (136 << 8) | 3;
    const root = tree({
      'proc/uptime': '1000.50 900.00\n',
      'proc/meminfo': 'MemTotal: 1000000 kB\n',
      'proc/4242/stat': `4242 (zsh) S 1 4242 4242 ${pts3} -1 0 0 0 0 0 250 50 0 0 20 0 1 0 50000 0 256 0`,
      'proc/4242/cmdline': 'zsh\0',
      'proc/4343/stat': '4343 (sshd) S 1 4343 4343 0 -1 0 0 0 0 0 1 1 0 0 20 0 1 0 50000 0 256 0',
      passwd: `me:x:${process.getuid!()}:0::/:/bin/sh\n`,
    });
    symlinkSync('/srv/app', join(root, 'proc', '4242', 'cwd'));
    symlinkSync('/root', join(root, 'proc', '4343', 'cwd'));
    const a = await start({ platform: 'linux', procRoot: join(root, 'proc'), passwd: join(root, 'passwd'), sampleTtlMs: 0 });
    const byPid = new Map(((await a.processes()).processes ?? []).map((p) => [p.pid, p]));
    expect(byPid.get(4242)).toMatchObject({ tty: 'pts/3', cwd: '/srv/app' });
    // No terminal: neither, and its directory is not read.
    expect(byPid.get(4343)?.tty).toBeUndefined();
    expect(byPid.get(4343)?.cwd).toBeUndefined();
  });
});

describe('macOS (darwinMetrics)', () => {
  test('computes CPU from os.cpus() deltas without spawning top, uses os loadavg/totalmem/uptime, skips heavy commands in summary mode, and falls back to top only when cpus() is empty', async () => {
    const spawned: string[] = [];
    const io = new Bounded();
    io.cmd = async (file: string, args: string[]) => {
      const cmd = `${file} ${args.join(' ')}`.trim();
      spawned.push(cmd);
      if (file === 'vm_stat') {
        return 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages wired down: 100000.\nPages purgeable: 0.\nAnonymous pages: 300000.\nPages occupied by compressor: 100000.\n';
      }
      if (file === 'sysctl') return 'total = 4096.00M  used = 1024.00M  free = 3072.00M\n';
      if (file === 'ioreg' && args.includes('IOAccelerator')) {
        return '+-o AGX\n  {\n    "model" = "Apple M4"\n    "PerformanceStatistics" = {"Device Utilization %"=35,"In use system memory"=1073741824}\n  }\n';
      }
      if (file === 'ioreg' && args.includes('IOBlockStorageDriver')) {
        return '    "Statistics" = {"Bytes (Read)"=2048,"Bytes (Write)"=1024}\n';
      }
      if (file === 'ioreg' && args.includes('AppleSmartBattery')) {
        return '    "Temperature" = 3050\n';
      }
      if (file === 'netstat') {
        return 'Name Mtu Network Address Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll\nen0 1500 <Link#1> aa:bb 10 0 5000 10 0 2500 0\n';
      }
      if (file === 'df') {
        return 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk3s5 1000000 400000 600000 40% /System/Volumes/Data\n';
      }
      if (file === 'top') {
        return 'CPU usage: 12.0% user, 8.0% sys, 80.0% idle\n';
      }
      return null;
    };

    let tickStage = 0;
    const cpuStages = [
      [{ model: 'Apple M4', speed: 2400, times: { user: 150, nice: 10, sys: 30, irq: 10, idle: 800 } }], // 200 busy / 1000 total -> 20% baseline
      [{ model: 'Apple M4', speed: 2400, times: { user: 250, nice: 10, sys: 80, irq: 10, idle: 850 } }], // delta: +150 busy / +200 total -> 75%
    ];
    const rates = new Rates();
    const ac = new AbortController();
    const baseOpts = {
      ...MONITOR_DEFAULTS,
      platform: 'darwin',
      cpuGapMs: 0,
      cpus: () => cpuStages[tickStage] ?? [],
      loadavg: () => [1.24, 2.51, 3.76],
      totalmem: () => 16 * 1024 ** 3,
      uptime: () => 7200.9,
    };
    const mkSample = (summary: boolean): Sampling => ({ io, rates, o: baseOpts, env: {}, signal: ac.signal, summary });

    // 1. Summary poll: ONLY spawns vm_stat and ioreg IOAccelerator (zero top, sysctl, netstat, df, block, battery).
    const sum1 = await darwinMetrics(mkSample(true));
    expect(spawned.sort()).toEqual(['ioreg -r -d 1 -w 0 -c IOAccelerator', 'vm_stat']);
    expect(sum1.cpu).toMatchObject({ usagePct: 20, cores: 1, load1: 1.2, load5: 2.5, load15: 3.8, perCore: [20] });
    expect(sum1.uptimeSec).toBe(7200);
    expect(sum1.memory.totalBytes).toBe(16 * 1024 ** 3);
    expect(sum1.memory.usedBytes).toBe(500_000 * 16_384);
    expect(sum1.memory.swapTotalBytes).toBe(0);
    expect(sum1.gpus[0]?.utilPct).toBe(35);
    expect(sum1.disks).toEqual([]);
    expect(sum1.sensors).toBeUndefined();

    // 2. Full poll on advanced ticks: computes exact 75% tick delta, runs sysctl ONLY for vm.swapusage, NEVER runs top!
    spawned.length = 0;
    tickStage = 1;
    const full = await darwinMetrics(mkSample(false));
    expect(spawned.some((c) => c.startsWith('top'))).toBe(false);
    expect(spawned).toContain('sysctl -n vm.swapusage');
    expect(spawned).toContain('ioreg -r -d 1 -c IOBlockStorageDriver -w 0');
    expect(spawned).toContain('ioreg -rn AppleSmartBattery -d 1 -w0');
    expect(full.cpu.usagePct).toBe(75);
    expect(full.cpu.perCore).toEqual([75]);
    expect(full.memory.swapTotalBytes).toBe(4096 * 1024 ** 2);
    expect(full.memory.swapUsedBytes).toBe(1024 * 1024 ** 2);
    expect(full.disks).toHaveLength(1);
    expect(full.network.rxBytes).toBe(5000);

    // 3. Fallback when os.cpus() is empty/mocked: falls back to `top -l 1`.
    spawned.length = 0;
    tickStage = 99; // empty cpus()
    const fallback = await darwinMetrics({ ...mkSample(false), rates: new Rates() });
    expect(spawned.some((c) => c.startsWith('top '))).toBe(true);
    expect(fallback.cpu.usagePct).toBe(20);
  });
});

describe('signals', () => {
  test('refused for pids up to 1, the agent and signals off the list; a dead pid is not_found', async () => {
    const a = await start();
    // Up to 1, and beyond pid_t (which kill(2) would take as -1, every
    // process, and as the agent itself): refused by the protocol.
    for (const pid of [0, 1, -5, 2 ** 32 - 1, 2 ** 32 + process.pid, 2 ** 31]) expect(await a.rawSignal(pid, 'CONT')).toBe('bad_params');
    expect(await refusal(a.signal(process.pid, 'TERM'))).toBe('invalid_pid');
    expect(await refusal(a.signal(999999, 'SEGV'))).toBe('invalid_signal');
    expect(await refusal(a.signal(99_999_999, 'KILL'))).toBe('not_found');
    expect(await a.signal(99_999_999, '').catch((e: Fail) => e.code)).toBe('not_found');
  });

  extended('delivers signal to a live child process and reports not_found once exited', async () => {
    const a = await start();
    const child = spawn('sleep', ['30'], { stdio: 'ignore' });
    const exited = new Promise<string | null>((res) => child.once('exit', (_, sig) => res(sig)));
    expect(await a.signal(child.pid!, ' term ')).toEqual({ ok: true, pid: child.pid!, signal: 'TERM' });
    expect(await exited).toBe('SIGTERM');
    expect(await refusal(a.signal(child.pid!, 'KILL'))).toBe('not_found');
    expect(await a.signal(child.pid!, '').catch((e: Fail) => e.code)).toBe('not_found');
  });

  extended("another user's process is the kernel's to refuse", async () => {
    if (process.getuid!() === 0) return;
    const a = await start();
    // A root process of another session (CONT, harmless, reaches any
    // process of the sender's own session; macOS's root daemons are
    // launchd's); pid 1 is refused before.
    const session = (pid: number | 'self') => {
      try {
        return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ')[3];
      } catch {
        return null;
      }
    };
    const p = await a.processes();
    const theirs = p.processes?.find(
      (x) => x.pid > 1 && x.pid !== process.pid && x.user === 'root' && (session('self') === null || session(x.pid) !== session('self')),
    );
    if (!theirs) return;
    expect(await refusal(a.signal(theirs.pid, 'CONT'))).toBe('permission_denied');
  });
});

describe('removable volumes wire protocol', () => {
  test('volumesList and volumeAct round-trip over agentproto and protect the node data directory', async () => {
    const calls: string[][] = [];
    const lsblkJson = JSON.stringify({
      blockdevices: [
        {
          name: 'sdb',
          kname: 'sdb',
          path: '/dev/sdb',
          tran: 'usb',
          rm: false,
          hotplug: true,
          type: 'disk',
          model: 'USB Drive',
          size: 32_000_000_000,
          ro: false,
          children: [
            {
              name: 'sdb1',
              kname: 'sdb1',
              pkname: 'sdb',
              path: '/dev/sdb1',
              type: 'part',
              fstype: 'exfat',
              label: 'DATA',
              size: 32_000_000_000,
              mountpoints: [null],
              ro: false,
            },
          ],
        },
      ],
    });
    let mounted = false;
    const root = tree({ 'self/mountinfo': '', mounts: '' });
    const a = await start({
      platform: 'linux',
      procRoot: root,
      sysRoot: root,
      volumeHasBinary: (p) => p === '/usr/bin/lsblk' || p === '/usr/bin/udisksctl',
      volumeRunner: async (file, args) => {
        calls.push([file, ...args]);
        if (file === '/usr/bin/lsblk' && args[0] === '--help') {
          return {
            exitCode: 0,
            stdout:
              ' -J, --json\nAvailable output columns:\n  NAME\n  KNAME\n  PKNAME\n  PATH\n  TRAN\n  RM\n  HOTPLUG\n  TYPE\n  FSTYPE\n  LABEL\n  SIZE\n  FSUSED\n  FSAVAIL\n  MOUNTPOINTS\n  MODEL\n  RO\n',
            stderr: '',
          };
        }
        if (file === '/usr/bin/lsblk') {
          const parsed = JSON.parse(lsblkJson);
          if (mounted) parsed.blockdevices[0].children[0].mountpoints = ['/media/test/DATA'];
          return { exitCode: 0, stdout: JSON.stringify(parsed), stderr: '' };
        }
        if (file === '/usr/bin/udisksctl' && args[0] === 'mount') {
          mounted = true;
          return { exitCode: 0, stdout: 'Mounted /dev/sdb1 at /media/test/DATA.\n', stderr: '' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    const list = await a.volumesList();
    expect(list.supported).toBe(true);
    expect(list.volumes).toHaveLength(1);
    expect(list.volumes[0]!.id).toBe('/dev/sdb1');

    const res = await a.volumeAct('/dev/sdb1', 'mount');
    expect(res.mountPoint).toBe('/media/test/DATA');
    expect(res.volume?.mounted).toBe(true);
    expect(calls).toContainEqual(['/usr/bin/udisksctl', 'mount', '--no-user-interaction', '-b', '/dev/sdb1']);

    // Unknown/non-removable device is refused over the wire with structured not_removable.
    expect(await refusal(a.volumeAct('/dev/sda1', 'unmount'))).toBe('not_removable');
  });
});

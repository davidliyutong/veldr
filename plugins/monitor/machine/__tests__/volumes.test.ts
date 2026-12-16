// Removable storage volume adapter unit tests (machine/volumes.ts):
// runs completely offline without root or physical USB hardware, using real
// Linux lsblk outputs across util-linux versions (2.23 sysfs fallback,
// 2.27/2.31 without MOUNTPOINTS/PATH/FSUSED/FSAVAIL, 2.33 without MOUNTPOINTS,
// 2.37+ full), /sys/block snapshots, and macOS diskutil -plist XML fixtures.
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Fail } from '../../../../backend/shared/lib/fail.ts';
import { Bounded, type StatFS } from '../io.ts';
import type { RemovableVolume } from '../types.ts';
import {
  actOnRemovableVolume,
  buildDarwinVolumeCmd,
  buildLinuxVolumeCmd,
  classifyDarwinVolumeError,
  classifyLinuxVolumeError,
  DARWIN_DISKUTIL_PATH,
  isProtectedMount,
  listRemovableVolumes,
  parseDarwinDiskList,
  parseLsblkHelp,
  parseLsblkJson,
  parsePlist,
  selectLsblkColumns,
  type VolumeCmdResult,
  type VolumeCmdRunner,
  type VolumeContext,
} from '../volumes.ts';

const tempRoots: string[] = [];
afterAll(() => {
  for (const d of tempRoots) rmSync(d, { recursive: true, force: true });
});

function makeTree(files: Record<string, string>, symlinks: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'vol-test-'));
  tempRoots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  for (const [rel, target] of Object.entries(symlinks)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    symlinkSync(target, abs);
  }
  return root;
}

const refusalCode = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof Fail) return e.code;
    throw e;
  }
  throw new Error('expected Fail');
};

// =============================================================================
// Fixtures representing identical hardware across util-linux 2.37+, 2.33, 2.27/2.31, 2.23
// Hardware:
//  - /dev/nvme0n1p2 mounted on / (internal NVMe, must be excluded)
//  - /dev/sdb: USB NVMe enclosure (RM=0, TRAN="usb", HOTPLUG=1, model="Samsung PSSD T7")
//    - /dev/sdb1 mounted at /media/alice/WORK_SSD (exfat, 1 TB, 200 GB used, 800 GB avail)
//    - /dev/sdb2 unmounted (ext4, 500 GB)
//  - /dev/loop0 (squashfs snap, must be excluded)
// =============================================================================

const STATFS_WORK_SSD: StatFS = {
  bsize: 4096,
  blocks: 250_000_000, // 1_024_000_000_000? Let's match exact 1 TB / 200 GB used / 800 GB avail:
  bfree: 200_000_000,
  bavail: 200_000_000,
};
// Exact bytes from STATFS_WORK_SSD:
const USED_BYTES = (STATFS_WORK_SSD.blocks - STATFS_WORK_SSD.bfree) * STATFS_WORK_SSD.bsize; // 204_800_000_000
const AVAIL_BYTES = STATFS_WORK_SSD.bavail * STATFS_WORK_SSD.bsize; // 819_200_000_000
const SDB1_SIZE = 1_024_000_000_000;
const SDB2_SIZE = 512_000_000_000;

const LSBLK_HELP_237 = `Usage:
 lsblk [options] [<device> ...]
Options:
 -J, --json             use JSON output format
 -b, --bytes            print SIZE in bytes
 -o, --output <list>    output columns
Available output columns:
        NAME  device name
       KNAME  internal kernel device name
      PKNAME  internal parent kernel device name
        PATH  path to the device node
        TRAN  device transport type
          RM  removable device
     HOTPLUG  removable or hotplug device
        TYPE  device type
      FSTYPE  filesystem type
       LABEL  filesystem LABEL
        SIZE  size of the device
      FSUSED  filesystem size used
     FSAVAIL  filesystem size available
 MOUNTPOINTS  all locations where device is mounted
  MOUNTPOINT  location where device is mounted
       MODEL  device identifier
          RO  read-only device
`;

const LSBLK_HELP_233 = LSBLK_HELP_237.replace(/^.*MOUNTPOINTS.*\n/m, '');
const LSBLK_HELP_227 = LSBLK_HELP_233.replace(/^.*(?:PATH|FSUSED|FSAVAIL).*\n/gm, '');
const LSBLK_HELP_223 = `Usage:
 lsblk [options] [<device> ...]
Options:
 -b, --bytes            print SIZE in bytes
 -o, --output <list>    output columns
Available output columns:
        NAME  device name
       KNAME  internal kernel device name
        TRAN  device transport type
          RM  removable device
        TYPE  device type
      FSTYPE  filesystem type
       LABEL  filesystem LABEL
        SIZE  size of the device
  MOUNTPOINT  location where device is mounted
       MODEL  device identifier
          RO  read-only device
`;

const LSBLK_JSON_237 = JSON.stringify({
  blockdevices: [
    {
      name: 'nvme0n1',
      kname: 'nvme0n1',
      pkname: null,
      path: '/dev/nvme0n1',
      tran: 'nvme',
      rm: false,
      hotplug: false,
      type: 'disk',
      fstype: null,
      label: null,
      size: 2_000_000_000_000,
      fsused: null,
      fsavail: null,
      mountpoints: [null],
      model: 'WD Black SN850X',
      ro: false,
      children: [
        {
          name: 'nvme0n1p1',
          kname: 'nvme0n1p1',
          pkname: 'nvme0n1',
          path: '/dev/nvme0n1p1',
          tran: null,
          rm: false,
          hotplug: false,
          type: 'part',
          fstype: 'vfat',
          label: 'EFI',
          size: 536_870_912,
          fsused: 10_000_000,
          fsavail: 526_870_912,
          mountpoints: ['/boot/efi'],
          model: null,
          ro: false,
        },
        {
          name: 'nvme0n1p2',
          kname: 'nvme0n1p2',
          pkname: 'nvme0n1',
          path: '/dev/nvme0n1p2',
          tran: null,
          rm: false,
          hotplug: false,
          type: 'part',
          fstype: 'ext4',
          label: 'ROOT',
          size: 1_999_000_000_000,
          fsused: 500_000_000_000,
          fsavail: 1_499_000_000_000,
          mountpoints: ['/'],
          model: null,
          ro: false,
        },
      ],
    },
    {
      name: 'sdb',
      kname: 'sdb',
      pkname: null,
      path: '/dev/sdb',
      tran: 'usb',
      rm: false, // External USB NVMe enclosure reports RM=0!
      hotplug: true,
      type: 'disk',
      fstype: null,
      label: null,
      size: SDB1_SIZE + SDB2_SIZE,
      fsused: null,
      fsavail: null,
      mountpoints: [null],
      model: 'Samsung PSSD T7',
      ro: false,
      children: [
        {
          name: 'sdb1',
          kname: 'sdb1',
          pkname: 'sdb',
          path: '/dev/sdb1',
          tran: null,
          rm: false,
          hotplug: true,
          type: 'part',
          fstype: 'exfat',
          label: 'WORK_SSD',
          size: SDB1_SIZE,
          fsused: USED_BYTES,
          fsavail: AVAIL_BYTES,
          mountpoints: ['/media/alice/WORK_SSD'],
          model: null,
          ro: false,
        },
        {
          name: 'sdb2',
          kname: 'sdb2',
          pkname: 'sdb',
          path: '/dev/sdb2',
          tran: null,
          rm: false,
          hotplug: true,
          type: 'part',
          fstype: 'ext4',
          label: 'BACKUP',
          size: SDB2_SIZE,
          fsused: null,
          fsavail: null,
          mountpoints: [null],
          model: null,
          ro: false,
        },
      ],
    },
    {
      name: 'loop0',
      kname: 'loop0',
      path: '/dev/loop0',
      tran: null,
      rm: false,
      hotplug: false,
      type: 'loop',
      fstype: 'squashfs',
      size: 67_108_864,
      mountpoints: ['/snap/core/1'],
      ro: true,
    },
  ],
});

const LSBLK_JSON_233 = JSON.stringify({
  blockdevices: [
    {
      name: 'nvme0n1',
      kname: 'nvme0n1',
      path: '/dev/nvme0n1',
      tran: 'nvme',
      rm: false,
      hotplug: false,
      type: 'disk',
      size: 2_000_000_000_000,
      mountpoint: null,
      ro: false,
      children: [
        {
          name: 'nvme0n1p2',
          kname: 'nvme0n1p2',
          pkname: 'nvme0n1',
          path: '/dev/nvme0n1p2',
          rm: false,
          hotplug: false,
          type: 'part',
          fstype: 'ext4',
          size: 1_999_000_000_000,
          mountpoint: '/',
          ro: false,
        },
      ],
    },
    {
      name: 'sdb',
      kname: 'sdb',
      path: '/dev/sdb',
      tran: 'usb',
      rm: false,
      hotplug: true,
      type: 'disk',
      size: SDB1_SIZE + SDB2_SIZE,
      model: 'Samsung PSSD T7',
      mountpoint: null,
      ro: false,
      children: [
        {
          name: 'sdb1',
          kname: 'sdb1',
          pkname: 'sdb',
          path: '/dev/sdb1',
          rm: false,
          hotplug: true,
          type: 'part',
          fstype: 'exfat',
          label: 'WORK_SSD',
          size: SDB1_SIZE,
          fsused: USED_BYTES,
          fsavail: AVAIL_BYTES,
          mountpoint: '/media/alice/WORK_SSD',
          ro: false,
        },
        {
          name: 'sdb2',
          kname: 'sdb2',
          pkname: 'sdb',
          path: '/dev/sdb2',
          rm: false,
          hotplug: true,
          type: 'part',
          fstype: 'ext4',
          label: 'BACKUP',
          size: SDB2_SIZE,
          fsused: null,
          fsavail: null,
          mountpoint: null,
          ro: false,
        },
      ],
    },
  ],
});

// util-linux 2.27 / 2.31 (Ubuntu 16.04 / 18.04): stringified booleans/sizes, no PATH/MOUNTPOINTS/FSUSED/FSAVAIL.
const LSBLK_JSON_227 = JSON.stringify({
  blockdevices: [
    {
      name: 'nvme0n1',
      kname: 'nvme0n1',
      tran: 'nvme',
      rm: '0',
      hotplug: '0',
      type: 'disk',
      size: '2000000000000',
      mountpoint: null,
      ro: '0',
      children: [
        {
          name: 'nvme0n1p2',
          kname: 'nvme0n1p2',
          pkname: 'nvme0n1',
          rm: '0',
          hotplug: '0',
          type: 'part',
          fstype: 'ext4',
          size: '1999000000000',
          mountpoint: '/',
          ro: '0',
        },
      ],
    },
    {
      name: 'sdb',
      kname: 'sdb',
      tran: 'usb',
      rm: '0',
      hotplug: '1',
      type: 'disk',
      size: String(SDB1_SIZE + SDB2_SIZE),
      model: 'Samsung PSSD T7',
      mountpoint: null,
      ro: '0',
      children: [
        {
          name: 'sdb1',
          kname: 'sdb1',
          pkname: 'sdb',
          rm: '0',
          hotplug: '1',
          type: 'part',
          fstype: 'exfat',
          label: 'WORK_SSD',
          size: String(SDB1_SIZE),
          mountpoint: '/media/alice/WORK_SSD',
          ro: '0',
        },
        {
          name: 'sdb2',
          kname: 'sdb2',
          pkname: 'sdb',
          rm: '0',
          hotplug: '1',
          type: 'part',
          fstype: 'ext4',
          label: 'BACKUP',
          size: String(SDB2_SIZE),
          mountpoint: null,
          ro: '0',
        },
      ],
    },
  ],
});

function makeBoundedWithStatfs(map: Record<string, StatFS>): Bounded {
  const io = new Bounded();
  io.statfs = async (path: string) => map[path] ?? null;
  return io;
}

function makeCtx(overrides: Partial<VolumeContext>): VolumeContext {
  return {
    platform: 'linux',
    io: makeBoundedWithStatfs({ '/media/alice/WORK_SSD': STATFS_WORK_SSD }),
    procRoot: '/nonexistent-proc',
    sysRoot: '/nonexistent-sys',
    statfsMs: 1000,
    readMs: 1000,
    cmdTimeoutMs: 3000,
    env: {},
    signal: new AbortController().signal,
    protectedRoots: ['/home/alice'],
    dataRoots: ['/home/alice/.veldr'],
    hasBinary: (p) => p === '/usr/bin/lsblk' || p === '/usr/bin/udisksctl',
    ...overrides,
  };
}

describe('protected mount guard', () => {
  test('protects system roots, home ancestors, and node data directories while permitting media mounts', () => {
    const protectedRoots = ['/home/alice'];
    const dataRoots = ['/home/alice/.veldr', '/mnt/node-store/.veldr-dev'];
    for (const mp of [
      '/',
      '/boot',
      '/boot/efi',
      '/System',
      '/System/Volumes/Data',
      '/home',
      '/home/alice',
      '/Users',
      '/usr',
      '/usr/local',
      '/etc',
      '/run',
      '/home/alice/.veldr',
      '/home/alice/.veldr/run',
      '/mnt/node-store',
      '/mnt/node-store/.veldr-dev',
    ]) {
      expect(isProtectedMount(mp, protectedRoots, dataRoots)).toBe(true);
    }
    for (const mp of ['/media/alice/USB', '/run/media/alice/WORK', '/mnt/usb1', '/Volumes/MyDrive', '/home/alice/usb']) {
      expect(isProtectedMount(mp, protectedRoots, dataRoots)).toBe(false);
    }
  });
});

describe('Linux lsblk multi-version compatibility & /sys/block fallback', () => {
  test('probes lsblk --help and selects supported columns per util-linux version', () => {
    const c237 = parseLsblkHelp(LSBLK_HELP_237);
    expect(c237.hasJson).toBe(true);
    expect(selectLsblkColumns(c237.columns)).toContain('MOUNTPOINTS');
    expect(selectLsblkColumns(c237.columns)).toContain('PATH');
    expect(selectLsblkColumns(c237.columns)).toContain('FSUSED');

    const c233 = parseLsblkHelp(LSBLK_HELP_233);
    expect(c233.hasJson).toBe(true);
    expect(selectLsblkColumns(c233.columns)).not.toContain('MOUNTPOINTS');
    expect(selectLsblkColumns(c233.columns)).toContain('MOUNTPOINT');
    expect(selectLsblkColumns(c233.columns)).toContain('PATH');

    const c227 = parseLsblkHelp(LSBLK_HELP_227);
    expect(c227.hasJson).toBe(true);
    expect(selectLsblkColumns(c227.columns)).not.toContain('PATH');
    expect(selectLsblkColumns(c227.columns)).not.toContain('FSUSED');
    expect(selectLsblkColumns(c227.columns)).toContain('MOUNTPOINT');

    const c223 = parseLsblkHelp(LSBLK_HELP_223);
    expect(c223.hasJson).toBe(false);
  });

  test('util-linux 2.37+, 2.33, and 2.27/2.31 produce the exact same volume list (including RM=0 USB NVMe & unmounted partition)', async () => {
    const expected: RemovableVolume[] = [
      {
        id: '/dev/sdb1',
        wholeDisk: '/dev/sdb',
        label: 'WORK_SSD',
        model: 'Samsung PSSD T7',
        fsType: 'exfat',
        bus: 'usb',
        mounted: true,
        mountPoint: '/media/alice/WORK_SSD',
        ejectable: true,
        totalBytes: SDB1_SIZE,
        usedBytes: USED_BYTES,
        availBytes: AVAIL_BYTES,
      },
      {
        id: '/dev/sdb2',
        wholeDisk: '/dev/sdb',
        label: 'BACKUP',
        model: 'Samsung PSSD T7',
        fsType: 'ext4',
        bus: 'usb',
        mounted: false,
        ejectable: true,
        totalBytes: SDB2_SIZE,
      },
    ];

    for (const [label, help, json] of [
      ['2.37', LSBLK_HELP_237, LSBLK_JSON_237],
      ['2.33', LSBLK_HELP_233, LSBLK_JSON_233],
      ['2.27', LSBLK_HELP_227, LSBLK_JSON_227],
    ] as const) {
      const invoked: string[][] = [];
      const run: VolumeCmdRunner = async (_file, args) => {
        invoked.push(args);
        if (args[0] === '--help') return { exitCode: 0, stdout: help, stderr: '' };
        // Ensure old lsblk is never asked for unsupported columns.
        const cols = args[args.indexOf('-o') + 1]!.split(',');
        if (label === '2.33') expect(cols).not.toContain('MOUNTPOINTS');
        if (label === '2.27') {
          expect(cols).not.toContain('MOUNTPOINTS');
          expect(cols).not.toContain('PATH');
          expect(cols).not.toContain('FSUSED');
          expect(cols).not.toContain('FSAVAIL');
        }
        return { exitCode: 0, stdout: json, stderr: '' };
      };
      const ctx = makeCtx({ run });
      const res = await listRemovableVolumes(ctx);
      expect(res.supported).toBe(true);
      expect(res.volumes).toEqual(expected);
      // Second call uses cached lsblk column probe without re-running --help.
      expect(invoked).toHaveLength(2);
      await listRemovableVolumes(ctx);
      expect(invoked).toHaveLength(3);
      expect(invoked[2]![0]).toBe('--json');
    }
  });

  test('util-linux 2.23 (CentOS 7 without --json) falls back to /sys/block + /proc/self/mountinfo and discovers the same USB volumes', async () => {
    const root = makeTree(
      {
        'sys/block/sda/removable': '0\n',
        'sys/block/sda/size': String(2_000_000_000_000 / 512) + '\n',
        'sys/block/sda/ro': '0\n',
        'sys/block/sda/device/model': 'WDC Internal\n',
        'sys/block/sda/sda1/partition': '1\n',
        'sys/block/sda/sda1/size': String(1_999_000_000_000 / 512) + '\n',
        'sys/block/sdb/removable': '0\n', // USB SSD enclosure with RM=0!
        'sys/block/sdb/size': String((SDB1_SIZE + SDB2_SIZE) / 512) + '\n',
        'sys/block/sdb/ro': '0\n',
        'sys/devices/pci0000:00/0000:00:14.0/usb2/2-1/2-1:1.0/host1/target1:0:0/1:0:0:0/model': 'Samsung PSSD T7\n',
        'sys/block/sdb/sdb1/partition': '1\n',
        'sys/block/sdb/sdb1/size': String(SDB1_SIZE / 512) + '\n',
        'sys/block/sdb/sdb1/ro': '0\n',
        'sys/block/sdb/sdb2/partition': '2\n',
        'sys/block/sdb/sdb2/size': String(SDB2_SIZE / 512) + '\n',
        'sys/block/sdb/sdb2/ro': '0\n',
        'sys/block/loop0/removable': '0\n',
        'sys/block/loop0/size': '102400\n',
        'proc/self/mountinfo': [
          '24 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw',
          '91 24 8:17 / /media/alice/WORK_SSD rw,nosuid,nodev - exfat /dev/sdb1 rw',
        ].join('\n'),
        'proc/mounts': '/dev/sda1 / ext4 rw 0 0\n/dev/sdb1 /media/alice/WORK_SSD exfat rw 0 0\n',
      },
      {
        'sys/block/sdb/device': '../../devices/pci0000:00/0000:00:14.0/usb2/2-1/2-1:1.0/host1/target1:0:0/1:0:0:0',
      },
    );

    const invoked: string[][] = [];
    const io = makeBoundedWithStatfs({ '/media/alice/WORK_SSD': STATFS_WORK_SSD });
    const run: VolumeCmdRunner = async (_file, args) => {
      invoked.push(args);
      if (args[0] === '--help') return { exitCode: 0, stdout: LSBLK_HELP_223, stderr: '' };
      return { exitCode: 1, stdout: '', stderr: 'lsblk: unrecognized option --json' };
    };
    const ctx = makeCtx({ io, sysRoot: join(root, 'sys'), procRoot: join(root, 'proc'), run });
    const res = await listRemovableVolumes(ctx);
    expect(invoked).toEqual([['--help']]);
    expect(res.supported).toBe(true);
    expect(res.volumes).toEqual([
      {
        id: '/dev/sdb1',
        wholeDisk: '/dev/sdb',
        label: 'Samsung PSSD T7',
        model: 'Samsung PSSD T7',
        fsType: 'exfat',
        bus: 'usb',
        mounted: true,
        mountPoint: '/media/alice/WORK_SSD',
        ejectable: true,
        totalBytes: SDB1_SIZE,
        usedBytes: USED_BYTES,
        availBytes: AVAIL_BYTES,
      },
      {
        id: '/dev/sdb2',
        wholeDisk: '/dev/sdb',
        label: 'Samsung PSSD T7',
        model: 'Samsung PSSD T7',
        bus: 'usb',
        mounted: false,
        ejectable: true,
        totalBytes: SDB2_SIZE,
      },
    ]);

    // Cached sysfs strategy skips even lsblk --help on subsequent scans.
    await listRemovableVolumes(ctx);
    expect(invoked).toHaveLength(1);
  });

  test('excludes USB boot disk partitions hosting / or node data dir and marks sibling ejectable=false', () => {
    const usbBoot = JSON.stringify({
      blockdevices: [
        {
          name: 'sdc',
          kname: 'sdc',
          path: '/dev/sdc',
          tran: 'usb',
          rm: true,
          type: 'disk',
          size: 128_000_000_000,
          model: 'USB Boot Stick',
          children: [
            { name: 'sdc1', kname: 'sdc1', path: '/dev/sdc1', type: 'part', fstype: 'ext4', size: 64_000_000_000, mountpoints: ['/'] },
            {
              name: 'sdc2',
              kname: 'sdc2',
              path: '/dev/sdc2',
              type: 'part',
              fstype: 'ext4',
              size: 64_000_000_000,
              mountpoints: ['/media/alice/DATA'],
            },
          ],
        },
      ],
    });
    const parsed = parseLsblkJson(usbBoot, { protectedRoots: ['/home/alice'], dataRoots: ['/home/alice/.veldr'] });
    expect(parsed.protectedWholeDisks.has('/dev/sdc')).toBe(true);
    expect(parsed.volumes.map((v) => v.id)).toEqual(['/dev/sdc2']);
    expect(parsed.volumes[0]!.ejectable).toBe(false);
  });
});

describe('Linux udisksctl command construction, safety checks, and error classification', () => {
  test('builds fixed argv with --no-user-interaction for mount, unmount, and power-off', () => {
    expect(buildLinuxVolumeCmd('mount', '/dev/sdb2')).toEqual(['mount', '--no-user-interaction', '-b', '/dev/sdb2']);
    expect(buildLinuxVolumeCmd('unmount', '/dev/sdb1')).toEqual(['unmount', '--no-user-interaction', '-b', '/dev/sdb1']);
    expect(buildLinuxVolumeCmd('eject', '/dev/sdb')).toEqual(['power-off', '--no-user-interaction', '-b', '/dev/sdb']);
  });

  test('classifies polkit_denied, volume_busy, and fs_unsupported errors accurately', () => {
    expect(
      classifyLinuxVolumeError(
        'Error mounting /dev/sdb1: GDBus.Error:org.freedesktop.UDisks2.Error.NotAuthorizedCanObtain: Not authorized to perform operation',
      ).code,
    ).toBe('polkit_denied');
    expect(
      classifyLinuxVolumeError('Error unmounting /dev/sdb1: GDBus.Error:org.freedesktop.UDisks2.Error.DeviceBusy: Target is busy').code,
    ).toBe('volume_busy');
    expect(classifyLinuxVolumeError('Error mounting /dev/sdb2: unknown filesystem type "zfs_member"').code).toBe('fs_unsupported');
  });

  test('refuses system root disk, invalid ids, and protected-mount disks before ever invoking udisksctl', async () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const run: VolumeCmdRunner = async (file, args) => {
      calls.push({ file, args });
      if (file.endsWith('lsblk') && args[0] === '--help') return { exitCode: 0, stdout: LSBLK_HELP_237, stderr: '' };
      if (file.endsWith('lsblk')) return { exitCode: 0, stdout: LSBLK_JSON_237, stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const ctx = makeCtx({ run });

    expect(await refusalCode(actOnRemovableVolume(ctx, '/dev/nvme0n1p2', 'unmount'))).toBe('not_removable');
    expect(await refusalCode(actOnRemovableVolume(ctx, '--force', 'eject'))).toBe('not_removable');
    expect(await refusalCode(actOnRemovableVolume(ctx, '/dev/sdb1;id', 'mount'))).toBe('not_removable');
    expect(calls.some((c) => c.file.includes('udisksctl'))).toBe(false);
  });

  test('executes mount, unmount, eject (unmounting siblings first) and surfaces udisks_missing & polkit_denied', async () => {
    let sdb2Mounted = false;
    const udisksCalls: string[][] = [];
    const run: VolumeCmdRunner = async (file, args): Promise<VolumeCmdResult> => {
      if (file.endsWith('lsblk') && args[0] === '--help') return { exitCode: 0, stdout: LSBLK_HELP_237, stderr: '' };
      if (file.endsWith('lsblk')) {
        const doc = JSON.parse(LSBLK_JSON_237);
        doc.blockdevices[1].children[1].mountpoints = sdb2Mounted ? ['/media/alice/BACKUP'] : [null];
        return { exitCode: 0, stdout: JSON.stringify(doc), stderr: '' };
      }
      udisksCalls.push(args);
      if (args[0] === 'mount') {
        sdb2Mounted = true;
        return { exitCode: 0, stdout: 'Mounted /dev/sdb2 at /media/alice/BACKUP.\n', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const mounted = await actOnRemovableVolume(makeCtx({ run }), '/dev/sdb2', 'mount');
    expect(mounted.mountPoint).toBe('/media/alice/BACKUP');
    expect(mounted.volume?.mounted).toBe(true);
    expect(udisksCalls[0]).toEqual(['mount', '--no-user-interaction', '-b', '/dev/sdb2']);

    // Eject unmounts both mounted partitions on /dev/sdb before power-off /dev/sdb.
    udisksCalls.length = 0;
    await actOnRemovableVolume(makeCtx({ run }), '/dev/sdb1', 'eject');
    expect(udisksCalls).toEqual([
      ['unmount', '--no-user-interaction', '-b', '/dev/sdb1'],
      ['unmount', '--no-user-interaction', '-b', '/dev/sdb2'],
      ['power-off', '--no-user-interaction', '-b', '/dev/sdb'],
    ]);

    // Missing udisksctl -> udisks_missing.
    const noUdisksCtx = makeCtx({ run, hasBinary: (p) => p === '/usr/bin/lsblk' });
    expect(await refusalCode(actOnRemovableVolume(noUdisksCtx, '/dev/sdb1', 'unmount'))).toBe('udisks_missing');

    // Polkit denial on SSH inactive seat -> polkit_denied.
    const polkitRun: VolumeCmdRunner = async (file, args) => {
      if (file.endsWith('lsblk')) return run(file, args, { env: {}, timeoutMs: 3000 });
      return {
        exitCode: 1,
        stdout: '',
        stderr: 'Error mounting /dev/sdb2: GDBus.Error:org.freedesktop.UDisks2.Error.NotAuthorizedCanObtain: Not authorized',
      };
    };
    expect(await refusalCode(actOnRemovableVolume(makeCtx({ run: polkitRun }), '/dev/sdb2', 'mount'))).toBe('polkit_denied');
  });
});

describe('macOS diskutil -plist parsing, actions, and error classification', () => {
  const DARWIN_LIST_EXTERNAL = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>AllDisksAndPartitions</key>
  <array>
    <dict>
      <key>Content</key><string>GUID_partition_scheme</string>
      <key>DeviceIdentifier</key><string>disk4</string>
      <key>Partitions</key>
      <array>
        <dict><key>Content</key><string>EFI</string><key>DeviceIdentifier</key><string>disk4s1</string></dict>
        <dict><key>Content</key><string>Microsoft Basic Data</string><key>DeviceIdentifier</key><string>disk4s2</string><key>VolumeName</key><string>USB_DATA</string></dict>
        <dict><key>Content</key><string>Microsoft Basic Data</string><key>DeviceIdentifier</key><string>disk4s3</string><key>VolumeName</key><string>SCRATCH</string></dict>
      </array>
    </dict>
  </array>
</dict>
</plist>`;

  const plistDict = (entries: Record<string, string | number | boolean>) => {
    const body = Object.entries(entries)
      .map(([k, v]) => {
        if (typeof v === 'boolean') return `<key>${k}</key>${v ? '<true/>' : '<false/>'}`;
        if (typeof v === 'number') return `<key>${k}</key><integer>${v}</integer>`;
        return `<key>${k}</key><string>${v}</string>`;
      })
      .join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>${body}</dict></plist>`;
  };

  const INFOS: Record<string, string> = {
    disk4: plistDict({
      DeviceIdentifier: 'disk4',
      BusProtocol: 'USB',
      MediaName: 'SanDisk Extreme Pro',
      Internal: false,
      Ejectable: true,
      TotalSize: 256_000_000_000,
    }),
    disk4s2: plistDict({
      DeviceIdentifier: 'disk4s2',
      ParentWholeDisk: 'disk4',
      BusProtocol: 'USB',
      VolumeName: 'USB &amp; DATA',
      FilesystemType: 'exfat',
      Internal: false,
      Ejectable: true,
      WritableVolume: true,
      MountPoint: '/Volumes/USB &amp; DATA',
      VolumeSize: 128_000_000_000,
      VolumeFreeSpace: 48_000_000_000,
    }),
    disk4s3: plistDict({
      DeviceIdentifier: 'disk4s3',
      ParentWholeDisk: 'disk4',
      BusProtocol: 'USB',
      VolumeName: 'SCRATCH',
      FilesystemType: 'exfat',
      Internal: false,
      Ejectable: true,
      WritableVolume: false,
      MountPoint: '',
      VolumeSize: 128_000_000_000,
    }),
  };

  test('parses plist XML, skips EFI partitions, computes used/avail bytes, and executes mount/unmount/eject', async () => {
    expect(parsePlist('<plist><dict><key>a</key><integer>42</integer><key>b</key><true/></dict></plist>')).toEqual({ a: 42, b: true });
    expect(parseDarwinDiskList(DARWIN_LIST_EXTERNAL)[0]!.candidates.map((c) => c.id)).toEqual(['disk4s2', 'disk4s3']);

    const calls: string[][] = [];
    const run: VolumeCmdRunner = async (_file, args) => {
      calls.push(args);
      if (args[0] === 'list') return { exitCode: 0, stdout: DARWIN_LIST_EXTERNAL, stderr: '' };
      if (args[0] === 'info') return { exitCode: 0, stdout: INFOS[args[2]!] ?? '', stderr: '' };
      return { exitCode: 0, stdout: 'Volume mounted', stderr: '' };
    };
    const ctx = makeCtx({
      platform: 'darwin',
      run,
      hasBinary: (p) => p === '/usr/sbin/diskutil',
      protectedRoots: ['/Users/alice'],
      dataRoots: ['/Users/alice/.veldr'],
    });

    const list = await listRemovableVolumes(ctx);
    expect(list.supported).toBe(true);
    expect(list.volumes).toEqual([
      {
        id: 'disk4s2',
        wholeDisk: 'disk4',
        label: 'USB & DATA',
        model: 'SanDisk Extreme Pro',
        fsType: 'exfat',
        bus: 'usb',
        mounted: true,
        mountPoint: '/Volumes/USB & DATA',
        ejectable: true,
        totalBytes: 128_000_000_000,
        usedBytes: 80_000_000_000,
        availBytes: 48_000_000_000,
      },
      {
        id: 'disk4s3',
        wholeDisk: 'disk4',
        label: 'SCRATCH',
        model: 'SanDisk Extreme Pro',
        fsType: 'exfat',
        bus: 'usb',
        mounted: false,
        readOnly: true,
        ejectable: true,
        totalBytes: 128_000_000_000,
      },
    ]);

    calls.length = 0;
    expect(buildDarwinVolumeCmd('mount', 'disk4s3')).toEqual(['mount', 'disk4s3']);
    expect(buildDarwinVolumeCmd('unmount', 'disk4s2')).toEqual(['unmount', 'disk4s2']);
    expect(buildDarwinVolumeCmd('eject', 'disk4')).toEqual(['eject', 'disk4']);

    await actOnRemovableVolume(ctx, 'disk4s2', 'eject');
    expect(calls.at(-1)).toEqual(['eject', 'disk4']);

    // Internal root disk disk3s1s1 is refused before running diskutil unmount.
    calls.length = 0;
    expect(await refusalCode(actOnRemovableVolume(ctx, 'disk3s1s1', 'unmount'))).toBe('not_removable');
    expect(calls.some((a) => a[0] === 'unmount')).toBe(false);
  });

  test('multi-mount /proc/self/mountinfo never masks a secondary protected mount (bind mount bypass guard)', async () => {
    const root = makeTree({
      'proc/self/mountinfo': [
        '24 1 8:17 / /media/alice/WORK_SSD rw,nosuid,nodev - exfat /dev/sdb1 rw',
        '25 1 8:17 / /home rw,relatime - exfat /dev/sdb1 rw',
      ].join('\n'),
      'proc/mounts': '',
    });
    const run: VolumeCmdRunner = async (_file, args) => {
      if (args[0] === '--help') return { exitCode: 0, stdout: LSBLK_HELP_227, stderr: '' };
      return { exitCode: 0, stdout: LSBLK_JSON_227, stderr: '' };
    };
    const ctx = makeCtx({ procRoot: join(root, 'proc'), run });
    const list = await listRemovableVolumes(ctx);
    // /dev/sdb1 is mounted at /media/alice/WORK_SSD AND /home -> excluded, and whole disk /dev/sdb cannot be ejected.
    expect(list.volumes!.map((v) => v.id)).toEqual(['/dev/sdb2']);
    expect(list.volumes![0]!.ejectable).toBe(false);
    expect(await refusalCode(actOnRemovableVolume(ctx, '/dev/sdb1', 'unmount'))).toBe('not_removable');
    expect(await refusalCode(actOnRemovableVolume(ctx, '/dev/sdb2', 'eject'))).toBe('not_removable');
  });

  test('aborted scanLinuxVolumes propagates abort without poisoning cached lsblk probe to sysfs', async () => {
    const io = new Bounded();
    let lsblkCalls = 0;
    const ac = new AbortController();
    const run: VolumeCmdRunner = async (_file, args, opts) => {
      lsblkCalls++;
      if (args[0] === '--help') return { exitCode: 0, stdout: LSBLK_HELP_237, stderr: '' };
      if (opts.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      return { exitCode: 0, stdout: LSBLK_JSON_237, stderr: '' };
    };
    // First call probes --help, then aborts before --json succeeds.
    const ctx1 = makeCtx({
      io,
      signal: ac.signal,
      run: async (file, args, opts) => {
        if (args[0] === '--json') ac.abort();
        return run(file, args, opts);
      },
    });
    await expect(listRemovableVolumes(ctx1)).rejects.toThrow();

    // Subsequent non-aborted call on the same io still uses lsblk --json (not poisoned to sysfs).
    const before = lsblkCalls;
    const list = await listRemovableVolumes(makeCtx({ io, run }));
    expect(list.volumes!.map((v) => v.id)).toEqual(['/dev/sdb1', '/dev/sdb2']);
    expect(lsblkCalls).toBe(before + 1);
  });

  test('aborted scanDarwinVolumes propagates abort instead of returning empty volumes or not_removable', async () => {
    // 1. Abort during `diskutil list` -> listRemovableVolumes and actOnRemovableVolume both propagate AbortError (not Fail('not_removable')).
    const acList = new AbortController();
    const listCtx = makeCtx({
      platform: 'darwin',
      hasBinary: (p) => p === DARWIN_DISKUTIL_PATH,
      signal: acList.signal,
      run: async (_file, args) => {
        if (args[0] === 'list') acList.abort();
        throw new DOMException('Aborted', 'AbortError');
      },
    });
    const listErr = await listRemovableVolumes(listCtx).catch((e: unknown) => e);
    expect(listErr).toBeInstanceOf(DOMException);
    expect((listErr as DOMException).name).toBe('AbortError');

    const acAct = new AbortController();
    const actCtx = makeCtx({
      platform: 'darwin',
      hasBinary: (p) => p === DARWIN_DISKUTIL_PATH,
      signal: acAct.signal,
      run: async (_file, args) => {
        if (args[0] === 'list') acAct.abort();
        throw new DOMException('Aborted', 'AbortError');
      },
    });
    const actErr = await actOnRemovableVolume(actCtx, 'disk4s2', 'unmount').catch((e: unknown) => e);
    expect(actErr).not.toBeInstanceOf(Fail);
    expect((actErr as DOMException).name).toBe('AbortError');

    // 2. Abort mid-scan during `diskutil info` -> rejects with AbortError instead of partial/empty list.
    const acInfo = new AbortController();
    const infoCtx = makeCtx({
      platform: 'darwin',
      hasBinary: (p) => p === DARWIN_DISKUTIL_PATH,
      signal: acInfo.signal,
      run: async (_file, args) => {
        if (args[0] === 'list') return { exitCode: 0, stdout: DARWIN_LIST_EXTERNAL, stderr: '' };
        acInfo.abort();
        throw new DOMException('Aborted', 'AbortError');
      },
    });
    const infoErr = await listRemovableVolumes(infoCtx).catch((e: unknown) => e);
    expect(infoErr).toBeInstanceOf(DOMException);
    expect((infoErr as DOMException).name).toBe('AbortError');
  });

  test('Linux eject tolerates udisksctl NotMounted without space on sibling unmount', async () => {
    const calls: string[][] = [];
    const ctx = makeCtx({
      run: async (_file, args) => {
        calls.push(args);
        if (args[0] === '--help') return { exitCode: 0, stdout: LSBLK_HELP_237, stderr: '' };
        if (args[0] === '--json') return { exitCode: 0, stdout: LSBLK_JSON_237, stderr: '' };
        if (args[0] === 'unmount') {
          return { exitCode: 1, stdout: '', stderr: 'Error unmounting /dev/sdb1: GDBus.Error:org.freedesktop.UDisks2.Error.NotMounted' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    await actOnRemovableVolume(ctx, '/dev/sdb1', 'eject');
    expect(calls.some((a) => a[0] === 'power-off' && a.includes('/dev/sdb'))).toBe(true);
  });

  test('classifies macOS dissentingPid unmount failures as volume_busy', () => {
    expect(
      classifyDarwinVolumeError('Volume USB_DATA on disk4s2 failed to unmount: dissented by PID 4321 (/bin/zsh) dissentingPid=4321').code,
    ).toBe('volume_busy');
  });
});

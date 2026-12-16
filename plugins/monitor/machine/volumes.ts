// Removable / external storage volume adapter (docs/features/34-system-monitor.md):
// on-demand discovery and mount / unmount / safe-eject for external USB, SD/MMC
// and Thunderbolt storage on Linux and macOS, completely decoupled from 2 s
// metrics polling.
//
// Linux:
//   - Resolves lsblk at fixed absolute paths (/usr/bin/lsblk, /bin/lsblk),
//     probes its supported columns once (cached per adapter) to tolerate old
//     util-linux releases (2.37+ MOUNTPOINTS, 2.33+ PATH/FSUSED/FSAVAIL,
//     2.27+ --json/MOUNTPOINT), and falls back to /sys/block/* + /proc/self/mountinfo
//     + /proc/mounts when --json is unavailable (e.g. CentOS 7 util-linux 2.23).
//   - Executes mount / unmount / power-off via fixed-path udisksctl with
//     `--no-user-interaction` and `stdin: 'ignore'` (preventing pkttyagent hangs
//     on SSH inactive seats), killing the process group on timeout/abort and
//     classifying polkit_denied, volume_busy, udisks_missing, not_removable and
//     fs_unsupported errors.
//
// macOS:
//   - Calls fixed /usr/sbin/diskutil (list -plist external physical + info -plist),
//     excluding internal and synthetic OS containers, and runs mount/unmount/eject
//     with dissentingPid classified as volume_busy.
//
// Safety invariant:
//   - Every mount / unmount / eject re-runs live discovery first and refuses
//     any device not in the freshly verified removable/external list or carrying
//     (or sharing a whole disk with) a protected system or node-data mount point.
import { accessSync, constants as fsConstants } from 'node:fs';
import { spawn } from 'node:child_process';
import { posix } from 'node:path';
import { Fail } from '../../../backend/shared/lib/fail.ts';
import { mapLimit } from '../../../backend/shared/lib/wait.ts';
import type { Bounded } from './io.ts';
import { parseUint } from './num.ts';
import type { RemovableVolume, VolumeActResult, VolumeAction, VolumesList } from './types.ts';

/** Standard absolute paths probed for Linux & macOS volume tools (never PATH-hijacked). */
export const LINUX_LSBLK_PATHS = ['/usr/bin/lsblk', '/bin/lsblk'] as const;
export const LINUX_UDISKSCTL_PATHS = ['/usr/bin/udisksctl', '/bin/udisksctl'] as const;
export const DARWIN_DISKUTIL_PATH = '/usr/sbin/diskutil';

/** Result of a fixed-argv subprocess execution. */
export interface VolumeCmdResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

/** Injectable runner for unit tests without root or physical USB hardware. */
export type VolumeCmdRunner = (
  file: string,
  args: string[],
  opts: { env: Record<string, string>; timeoutMs: number; signal?: AbortSignal },
) => Promise<VolumeCmdResult>;

/** Injectable binary existence check (defaults to fs.accessSync X_OK). */
export type BinaryCheck = (path: string) => boolean;

export interface VolumeContext {
  platform: string;
  io: Bounded;
  procRoot: string;
  sysRoot: string;
  statfsMs: number;
  readMs: number;
  cmdTimeoutMs: number;
  env: Record<string, string>;
  signal: AbortSignal;
  /** User home and node data directories that must never be unmounted/ejected. */
  protectedRoots?: readonly string[];
  /** Node's own data directories (base/host/run): neither ancestors nor descendants may be touched. */
  dataRoots?: readonly string[];
  /** Optional test overrides. */
  run?: VolumeCmdRunner;
  hasBinary?: BinaryCheck;
  lsblkPaths?: readonly string[];
  udisksctlPaths?: readonly string[];
  diskutilPath?: string;
}

export interface MountEntry {
  device: string;
  mountPoint: string;
  fsType?: string;
  readOnly?: boolean;
}

interface ScanOutcome {
  supported: boolean;
  toolMissing?: boolean;
  volumes: RemovableVolume[];
  /** Whole-disk paths (Linux `/dev/sdb` or macOS `disk4`) that host at least one
   * protected mount point on any partition and therefore must never be ejected. */
  protectedWholeDisks: Set<string>;
}

const DEFAULT_TIMEOUT_MS = 20_000;

/** Exact mount points that are always protected from unmount / eject. */
const PROTECTED_EXACT = new Set([
  '/',
  '/boot',
  '/home',
  '/root',
  '/Users',
  '/System',
  '/usr',
  '/var',
  '/etc',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/opt',
  '/proc',
  '/sys',
  '/dev',
  '/run',
  '/tmp',
  '/private',
]);

/** Mount-point prefixes whose entire subtrees are protected (note: /run/media/*,
 * /media/*, /mnt/* and /Volumes/* are deliberately NOT in this list). */
const PROTECTED_PREFIXES = ['/boot', '/System', '/usr', '/etc', '/proc', '/sys', '/dev', '/private/var'] as const;

const LINUX_DEV_RE = /^\/dev\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DARWIN_DEV_RE = /^disk\d+(?:s\d+)*$/;
const SKIP_LINUX_DEV_RE = /^(?:loop|ram|zram|sr|fd|dm-|md\d)/;

/** Normalizes a POSIX path without a trailing slash (except '/'). */
function normMount(p: string): string {
  const n = posix.normalize(p.trim());
  return n.length > 1 && n.endsWith('/') ? n.slice(0, -1) : n;
}

function isSameOrAncestor(ancestor: string, target: string): boolean {
  if (ancestor === target) return true;
  if (ancestor === '/') return target.startsWith('/');
  return target.startsWith(ancestor + '/');
}

/** Whether `mountPoint` is a critical system directory or protects the user's
 * home / node data directories from accidental unmount or eject. */
export function isProtectedMount(
  mountPoint: string | undefined,
  protectedRoots: readonly string[] = [],
  dataRoots: readonly string[] = [],
): boolean {
  if (!mountPoint || !mountPoint.startsWith('/')) return false;
  const mp = normMount(mountPoint);
  if (PROTECTED_EXACT.has(mp)) return true;
  for (const prefix of PROTECTED_PREFIXES) {
    if (isSameOrAncestor(prefix, mp)) return true;
  }
  for (const raw of protectedRoots) {
    if (!raw || !raw.startsWith('/')) continue;
    const root = normMount(raw);
    if (isSameOrAncestor(mp, root)) return true;
  }
  for (const raw of dataRoots) {
    if (!raw || !raw.startsWith('/')) continue;
    const root = normMount(raw);
    if (isSameOrAncestor(mp, root) || isSameOrAncestor(root, mp)) return true;
  }
  return false;
}

function defaultHasBinary(path: string): boolean {
  try {
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findBinary(candidates: readonly string[], check: BinaryCheck): string | null {
  for (const p of candidates) {
    if (check(p)) return p;
  }
  return null;
}

/** Runs a volume tool with `stdin: 'ignore'`, `LC_ALL=C`, and process-group
 * termination on timeout or AbortSignal so a wedged tool or polkit agent can
 * never hang the node. */
export async function execVolumeCmd(
  file: string,
  args: string[],
  opts: { env: Record<string, string>; timeoutMs: number; signal?: AbortSignal },
): Promise<VolumeCmdResult> {
  opts.signal?.throwIfAborted();
  return new Promise<VolumeCmdResult>((resolve, reject) => {
    const child = spawn(file, args, {
      env: { ...opts.env, LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    const MAX_OUT = 16 << 20;
    const MAX_ERR = 1 << 20;
    let timedOut = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const killGroup = (sig: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // already exited
        }
      }
    };

    const forceStop = () => {
      killGroup('SIGTERM');
      killTimer = setTimeout(() => killGroup('SIGKILL'), 1000);
      killTimer.unref?.();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      forceStop();
    }, opts.timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      forceStop();
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal?.removeEventListener('abort', onAbort);
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (outLen < MAX_OUT) {
        outChunks.push(chunk);
        outLen += chunk.length;
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (errLen < MAX_ERR) {
        errChunks.push(chunk);
        errLen += chunk.length;
      }
    });
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (opts.signal?.aborted) {
        reject(opts.signal.reason ?? new DOMException('Aborted', 'AbortError'));
        return;
      }
      resolve({
        exitCode: code,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        timedOut,
      });
    });
  });
}

// =============================================================================
// Linux: proc mounts, lsblk version probing + JSON parsing, /sys/block fallback
// =============================================================================

function unescapeProcMount(s: string): string {
  return s.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)));
}

/** Parses `/proc/self/mountinfo` into a map keyed by block device path, keeping
 * every mount point (including bind mounts) so a secondary protected mount can
 * never be masked by a non-protected mount of the same device. */
export function parseProcMountInfo(raw: string): Map<string, MountEntry[]> {
  const out = new Map<string, MountEntry[]>();
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(' ');
    const sep = parts.indexOf('-');
    if (sep < 5 || sep + 2 >= parts.length) continue;
    const mountPoint = unescapeProcMount(parts[4]!);
    const mountOpts = parts[5]!.split(',');
    const fsType = parts[sep + 1]!;
    const source = unescapeProcMount(parts[sep + 2]!);
    if (!source.startsWith('/dev/')) continue;
    let list = out.get(source);
    if (!list) out.set(source, (list = []));
    if (!list.some((e) => e.mountPoint === mountPoint)) {
      list.push({ device: source, mountPoint, fsType, readOnly: mountOpts.includes('ro') });
    }
  }
  return out;
}

/** Parses `/proc/mounts` into a map keyed by block device path (keeping all
 * mount points per device). */
export function parseProcMountsMap(raw: string): Map<string, MountEntry[]> {
  const out = new Map<string, MountEntry[]>();
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 4) continue;
    const device = unescapeProcMount(parts[0]!);
    if (!device.startsWith('/dev/')) continue;
    const mountPoint = unescapeProcMount(parts[1]!);
    const fsType = parts[2]!;
    const opts = parts[3]!.split(',');
    let list = out.get(device);
    if (!list) out.set(device, (list = []));
    if (!list.some((e) => e.mountPoint === mountPoint)) {
      list.push({ device, mountPoint, fsType, readOnly: opts.includes('ro') });
    }
  }
  return out;
}

function mergeMountMaps(primary: Map<string, MountEntry[]>, secondary: Map<string, MountEntry[]>): Map<string, MountEntry[]> {
  for (const [dev, entries] of secondary) {
    let list = primary.get(dev);
    if (!list) primary.set(dev, (list = []));
    for (const entry of entries) {
      if (!list.some((e) => e.mountPoint === entry.mountPoint)) list.push(entry);
    }
  }
  return primary;
}

export interface LsblkCapabilities {
  hasJson: boolean;
  columns: Set<string>;
}

/** Parses `lsblk --help` output to discover whether `--json` and specific
 * columns (`MOUNTPOINTS`, `PATH`, `FSUSED`, `FSAVAIL`, `HOTPLUG`, ...) exist. */
export function parseLsblkHelp(helpOutput: string): LsblkCapabilities {
  const hasJson = /(?:^|\s)(?:-J,\s*)?--json(?:\s|,|$)/m.test(helpOutput);
  const columns = new Set<string>();
  const lines = helpOutput.split('\n');
  let inColumns = false;
  for (const line of lines) {
    if (/available\s+(?:output\s+)?columns/i.test(line)) {
      inColumns = true;
      continue;
    }
    if (!inColumns) continue;
    if (line.trim() === '') continue;
    if (!/^\s+/.test(line)) {
      inColumns = false;
      continue;
    }
    const m = /^\s+([A-Z][A-Z0-9:_-]*)\s+/.exec(line);
    if (m) columns.add(m[1]!);
  }
  return { hasJson, columns };
}

/** Selects the richest column list supported by an `lsblk` binary's `--help` output. */
export function selectLsblkColumns(available: ReadonlySet<string>): string[] {
  const has = (col: string) => available.size === 0 || available.has(col);
  const cols: string[] = [];
  for (const c of ['NAME', 'KNAME', 'PKNAME']) {
    if (has(c)) cols.push(c);
  }
  if (has('PATH')) cols.push('PATH');
  for (const c of ['TRAN', 'RM', 'HOTPLUG', 'TYPE', 'FSTYPE', 'LABEL', 'SIZE']) {
    if (has(c)) cols.push(c);
  }
  if (has('FSUSED')) cols.push('FSUSED');
  if (has('FSAVAIL')) cols.push('FSAVAIL');
  if (has('MOUNTPOINTS')) cols.push('MOUNTPOINTS');
  else if (has('MOUNTPOINT')) cols.push('MOUNTPOINT');
  for (const c of ['MODEL', 'RO']) {
    if (has(c)) cols.push(c);
  }
  return cols;
}

/** Fallback column tiers tried if `--help` cannot be parsed or a probed flag fails. */
const LSBLK_COLUMN_TIERS: readonly (readonly string[])[] = [
  [
    'NAME',
    'KNAME',
    'PKNAME',
    'PATH',
    'TRAN',
    'RM',
    'HOTPLUG',
    'TYPE',
    'FSTYPE',
    'LABEL',
    'SIZE',
    'FSUSED',
    'FSAVAIL',
    'MOUNTPOINTS',
    'MODEL',
    'RO',
  ],
  [
    'NAME',
    'KNAME',
    'PKNAME',
    'PATH',
    'TRAN',
    'RM',
    'HOTPLUG',
    'TYPE',
    'FSTYPE',
    'LABEL',
    'SIZE',
    'FSUSED',
    'FSAVAIL',
    'MOUNTPOINT',
    'MODEL',
    'RO',
  ],
  ['NAME', 'KNAME', 'PKNAME', 'TRAN', 'RM', 'HOTPLUG', 'TYPE', 'FSTYPE', 'LABEL', 'SIZE', 'MOUNTPOINT', 'MODEL', 'RO'],
  ['NAME', 'KNAME', 'PKNAME', 'TRAN', 'RM', 'TYPE', 'FSTYPE', 'LABEL', 'SIZE', 'MOUNTPOINT', 'MODEL', 'RO'],
];

interface LsblkProbeCache {
  strategy: { kind: 'lsblk'; bin: string; cols: string[] } | { kind: 'sysfs' };
}

const lsblkCache = new WeakMap<Bounded, Map<string, LsblkProbeCache>>();

function getLsblkCache(io: Bounded): Map<string, LsblkProbeCache> {
  let m = lsblkCache.get(io);
  if (!m) lsblkCache.set(io, (m = new Map()));
  return m;
}

function parseBoolField(v: unknown): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    return s === '1' || s === 'true' || s === 'yes';
  }
  return false;
}

function parseNumField(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return Math.floor(v);
  if (typeof v === 'string') {
    const n = parseUint(v.trim());
    return n === null ? undefined : n;
  }
  return undefined;
}

function parseStrField(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t ? t : undefined;
}

function busOfLinux(tran: string | undefined, kname: string): RemovableVolume['bus'] {
  const t = tran?.toLowerCase();
  if (t === 'usb') return 'usb';
  if (t === 'mmc' || kname.startsWith('mmcblk')) return 'mmc';
  if (t === 'thunderbolt') return 'thunderbolt';
  return 'external';
}

interface RawLsblkNode {
  name?: unknown;
  kname?: unknown;
  pkname?: unknown;
  path?: unknown;
  tran?: unknown;
  rm?: unknown;
  hotplug?: unknown;
  type?: unknown;
  fstype?: unknown;
  label?: unknown;
  size?: unknown;
  fsused?: unknown;
  fsavail?: unknown;
  mountpoint?: unknown;
  mountpoints?: unknown;
  model?: unknown;
  ro?: unknown;
  children?: unknown;
}

function collectMountPoints(node: RawLsblkNode, devPath: string, mountsByDev?: ReadonlyMap<string, MountEntry[]>): string[] {
  const out: string[] = [];
  if (Array.isArray(node.mountpoints)) {
    for (const mp of node.mountpoints) {
      if (typeof mp === 'string' && mp.startsWith('/') && !out.includes(mp)) out.push(mp);
    }
  }
  if (typeof node.mountpoint === 'string' && node.mountpoint.startsWith('/') && !out.includes(node.mountpoint)) {
    out.push(node.mountpoint);
  }
  for (const entry of mountsByDev?.get(devPath) ?? []) {
    if (entry.mountPoint && !out.includes(entry.mountPoint)) out.push(entry.mountPoint);
  }
  return out;
}

/** Parses `lsblk --json -b` output across util-linux 2.27 through 2.40+. */
export function parseLsblkJson(
  raw: string,
  opts: {
    protectedRoots?: readonly string[];
    dataRoots?: readonly string[];
    mountsByDev?: ReadonlyMap<string, MountEntry[]>;
  } = {},
): { volumes: RemovableVolume[]; protectedWholeDisks: Set<string> } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { volumes: [], protectedWholeDisks: new Set() };
  }
  const devices = Array.isArray((parsed as { blockdevices?: unknown })?.blockdevices)
    ? (parsed as { blockdevices: RawLsblkNode[] }).blockdevices
    : [];

  const protectedWholeDisks = new Set<string>();
  const volumes: RemovableVolume[] = [];
  const protectedRoots = opts.protectedRoots ?? [];
  const dataRoots = opts.dataRoots ?? [];

  const scanSubtreeProtected = (node: RawLsblkNode, wholeDisk: string) => {
    const kname = parseStrField(node.kname) ?? parseStrField(node.name) ?? '';
    const devPath = parseStrField(node.path) ?? (kname ? `/dev/${kname}` : '');
    const mps = devPath ? collectMountPoints(node, devPath, opts.mountsByDev) : [];
    for (const mp of mps) {
      if (isProtectedMount(mp, protectedRoots, dataRoots)) {
        protectedWholeDisks.add(wholeDisk);
      }
    }
    if (Array.isArray(node.children)) {
      for (const ch of node.children) scanSubtreeProtected(ch as RawLsblkNode, wholeDisk);
    }
  };

  for (const disk of devices) {
    const diskKname = parseStrField(disk.kname) ?? parseStrField(disk.name);
    if (!diskKname || SKIP_LINUX_DEV_RE.test(diskKname)) continue;
    const diskType = parseStrField(disk.type)?.toLowerCase();
    if (diskType === 'loop' || diskType === 'rom') continue;

    const wholeDisk = parseStrField(disk.path) ?? `/dev/${diskKname}`;
    scanSubtreeProtected(disk, wholeDisk);

    const diskTran = parseStrField(disk.tran)?.toLowerCase();
    const diskRm = parseBoolField(disk.rm);
    const diskHotplug = parseBoolField(disk.hotplug);
    const diskModel = parseStrField(disk.model);
    const diskEligible =
      diskTran === 'usb' || diskTran === 'mmc' || diskTran === 'thunderbolt' || diskRm || diskHotplug || diskKname.startsWith('mmcblk');
    if (!diskEligible) continue;

    // If an internal SATA/NVMe drive reports hotplug=1 and hosts a protected
    // OS mount (like /), do not list it as a removable USB device at all.
    if (protectedWholeDisks.has(wholeDisk) && diskTran !== 'usb' && diskTran !== 'mmc' && diskTran !== 'thunderbolt' && !diskRm) {
      continue;
    }

    const children = Array.isArray(disk.children) ? (disk.children as RawLsblkNode[]) : [];
    const candidates: RawLsblkNode[] = [];
    const collectLeaves = (nodes: RawLsblkNode[]) => {
      for (const n of nodes) {
        const type = parseStrField(n.type)?.toLowerCase();
        if (type === 'loop' || type === 'rom') continue;
        const sub = Array.isArray(n.children) ? (n.children as RawLsblkNode[]) : [];
        if (sub.length > 0 && (type !== 'part' || sub.some((c) => parseStrField(c.type)?.toLowerCase() === 'part'))) {
          collectLeaves(sub);
        } else {
          candidates.push(n);
        }
      }
    };

    if (children.length > 0) {
      collectLeaves(children);
    } else {
      candidates.push(disk);
    }

    for (const node of candidates) {
      const kname = parseStrField(node.kname) ?? parseStrField(node.name);
      if (!kname || SKIP_LINUX_DEV_RE.test(kname)) continue;
      const devPath = parseStrField(node.path) ?? `/dev/${kname}`;
      if (!LINUX_DEV_RE.test(devPath)) continue;

      const procMounts = opts.mountsByDev?.get(devPath) ?? [];
      const fsType = parseStrField(node.fstype) ?? procMounts[0]?.fsType;
      if (fsType === 'swap' || fsType === 'LVM2_member' || fsType === 'crypto_LUKS') continue;

      const totalBytes = parseNumField(node.size) ?? 0;
      const mps = collectMountPoints(node, devPath, opts.mountsByDev);
      // Skip 0-byte or 1 KiB MBR extended partition containers that are not mounted and have no filesystem.
      if (totalBytes <= 1024 && !fsType && mps.length === 0) continue;

      if (mps.some((mp) => isProtectedMount(mp, protectedRoots, dataRoots))) continue;

      const mountPoint = mps[0];
      const mounted = Boolean(mountPoint);
      const usedBytes = mounted ? parseNumField(node.fsused) : undefined;
      const availBytes = mounted ? parseNumField(node.fsavail) : undefined;
      const readOnly = parseBoolField(node.ro) || procMounts.some((e) => e.readOnly) || false;
      const label = parseStrField(node.label) ?? diskModel ?? parseStrField(node.name) ?? kname;
      const tran = parseStrField(node.tran)?.toLowerCase() ?? diskTran;

      volumes.push({
        id: devPath,
        wholeDisk,
        label,
        ...(diskModel ? { model: diskModel } : {}),
        ...(fsType ? { fsType } : {}),
        bus: busOfLinux(tran, kname),
        mounted,
        ...(mountPoint ? { mountPoint } : {}),
        ...(readOnly ? { readOnly: true } : {}),
        ejectable: !protectedWholeDisks.has(wholeDisk),
        totalBytes,
        ...(usedBytes !== undefined ? { usedBytes } : {}),
        ...(availBytes !== undefined ? { availBytes } : {}),
      });
    }
  }

  volumes.sort((a, b) => a.id.localeCompare(b.id));
  return { volumes, protectedWholeDisks };
}

/** Fallback Linux scanner reading `/sys/block/*` + `/proc/self/mountinfo` +
 * `/proc/mounts` directly (used on old util-linux < 2.27 such as CentOS 7, or
 * whenever `lsblk` is absent or refuses `--json`). */
export async function scanSysfsVolumes(
  ctx: Pick<VolumeContext, 'io' | 'sysRoot' | 'procRoot' | 'readMs' | 'statfsMs' | 'protectedRoots' | 'dataRoots'>,
): Promise<{ volumes: RemovableVolume[]; protectedWholeDisks: Set<string> }> {
  const { io, sysRoot, procRoot, readMs, statfsMs } = ctx;
  const protectedRoots = ctx.protectedRoots ?? [];
  const dataRoots = ctx.dataRoots ?? [];
  const [blockNames, mountinfoRaw, mountsRaw] = await Promise.all([
    io.names(posix.join(sysRoot, 'block'), readMs),
    io.text(posix.join(procRoot, 'self', 'mountinfo'), readMs),
    io.text(posix.join(procRoot, 'mounts'), readMs),
  ]);
  const mountsByDev = mountinfoRaw ? parseProcMountInfo(mountinfoRaw) : new Map<string, MountEntry[]>();
  if (mountsRaw) mergeMountMaps(mountsByDev, parseProcMountsMap(mountsRaw));

  const protectedWholeDisks = new Set<string>();
  const volumes: RemovableVolume[] = [];
  if (!blockNames) return { volumes, protectedWholeDisks };

  for (const dev of [...blockNames].sort()) {
    if (SKIP_LINUX_DEV_RE.test(dev)) continue;
    const blockDir = posix.join(sysRoot, 'block', dev);
    const [rmRaw, sizeRaw, roRaw, modelRaw, devLink, blockLink, entries] = await Promise.all([
      io.text(posix.join(blockDir, 'removable'), readMs),
      io.text(posix.join(blockDir, 'size'), readMs),
      io.text(posix.join(blockDir, 'ro'), readMs),
      io.text(posix.join(blockDir, 'device', 'model'), readMs),
      io.link(posix.join(blockDir, 'device'), readMs),
      io.link(blockDir, readMs),
      io.names(blockDir, readMs),
    ]);

    const wholeDisk = `/dev/${dev}`;
    const rm = rmRaw?.trim() === '1';
    const linkHint = `${devLink ?? ''} ${blockLink ?? ''}`.toLowerCase();
    let tran: string | undefined;
    if (linkHint.includes('/usb')) tran = 'usb';
    else if (linkHint.includes('/mmc') || dev.startsWith('mmcblk')) tran = 'mmc';
    else if (linkHint.includes('/thunderbolt')) tran = 'thunderbolt';

    const diskEligible = tran === 'usb' || tran === 'mmc' || tran === 'thunderbolt' || rm;
    const model = modelRaw?.trim() || undefined;
    const diskSize = (parseUint(sizeRaw?.trim() ?? '') ?? 0) * 512;

    // Discover partition subdirectories (e.g. sdb1, nvme0n1p1, mmcblk0p1).
    const partNames: string[] = [];
    for (const child of (entries ?? []).sort()) {
      if (!child.startsWith(dev) || child === dev) continue;
      const partFlag = await io.text(posix.join(blockDir, child, 'partition'), readMs);
      if (partFlag !== null) partNames.push(child);
    }

    const inspectIds = partNames.length > 0 ? partNames : [dev];
    for (const kname of [dev, ...partNames]) {
      for (const m of mountsByDev.get(`/dev/${kname}`) ?? []) {
        if (isProtectedMount(m.mountPoint, protectedRoots, dataRoots)) {
          protectedWholeDisks.add(wholeDisk);
        }
      }
    }

    if (!diskEligible) continue;
    if (diskSize <= 0) continue;

    for (const kname of inspectIds) {
      const devPath = `/dev/${kname}`;
      if (!LINUX_DEV_RE.test(devPath)) continue;
      const mList = mountsByDev.get(devPath) ?? [];
      if (mList.some((m) => isProtectedMount(m.mountPoint, protectedRoots, dataRoots))) continue;
      const m = mList[0];

      let totalBytes = diskSize;
      let ro = roRaw?.trim() === '1';
      if (kname !== dev) {
        const [pSizeRaw, pRoRaw] = await Promise.all([
          io.text(posix.join(blockDir, kname, 'size'), readMs),
          io.text(posix.join(blockDir, kname, 'ro'), readMs),
        ]);
        totalBytes = (parseUint(pSizeRaw?.trim() ?? '') ?? 0) * 512;
        if (pRoRaw !== null) ro = pRoRaw.trim() === '1';
      }
      // Skip 0-byte or 1 KiB MBR extended partition containers.
      if (totalBytes <= 1024 && !m) continue;

      const mounted = Boolean(m?.mountPoint);
      let usedBytes: number | undefined;
      let availBytes: number | undefined;
      if (mounted && m?.mountPoint) {
        const st = await io.statfs(m.mountPoint, statfsMs);
        if (st && st.blocks > 0) {
          const total = st.blocks * st.bsize;
          const free = st.bfree * st.bsize;
          usedBytes = total > free ? total - free : 0;
          availBytes = st.bavail * st.bsize;
        }
      }

      const readOnly = ro || mList.some((e) => e.readOnly);
      volumes.push({
        id: devPath,
        wholeDisk,
        label: model ?? kname,
        ...(model ? { model } : {}),
        ...(m?.fsType ? { fsType: m.fsType } : {}),
        bus: busOfLinux(tran, kname),
        mounted,
        ...(m?.mountPoint ? { mountPoint: m.mountPoint } : {}),
        ...(readOnly ? { readOnly: true } : {}),
        ejectable: !protectedWholeDisks.has(wholeDisk),
        totalBytes,
        ...(usedBytes !== undefined ? { usedBytes } : {}),
        ...(availBytes !== undefined ? { availBytes } : {}),
      });
    }
  }

  volumes.sort((a, b) => a.id.localeCompare(b.id));
  return { volumes, protectedWholeDisks };
}

async function hydrateLinuxStatfs(volumes: RemovableVolume[], io: Bounded, statfsMs: number): Promise<void> {
  await Promise.all(
    volumes.map(async (v) => {
      if (!v.mounted || !v.mountPoint) return;
      if (v.usedBytes !== undefined && v.availBytes !== undefined) return;
      const st = await io.statfs(v.mountPoint, statfsMs);
      if (!st || st.blocks === 0) return;
      const total = st.blocks * st.bsize;
      const free = st.bfree * st.bsize;
      if (v.usedBytes === undefined) v.usedBytes = total > free ? total - free : 0;
      if (v.availBytes === undefined) v.availBytes = st.bavail * st.bsize;
    }),
  );
}

async function scanLinuxVolumes(ctx: VolumeContext): Promise<ScanOutcome> {
  const run = ctx.run ?? execVolumeCmd;
  const hasBinary = ctx.hasBinary ?? defaultHasBinary;
  const lsblkPath = findBinary(ctx.lsblkPaths ?? LINUX_LSBLK_PATHS, hasBinary);
  const udisksctlPath = findBinary(ctx.udisksctlPaths ?? LINUX_UDISKSCTL_PATHS, hasBinary);
  const toolMissing = udisksctlPath === null;

  const [mountinfoRaw, mountsRaw] = await Promise.all([
    ctx.io.text(posix.join(ctx.procRoot, 'self', 'mountinfo'), ctx.readMs),
    ctx.io.text(posix.join(ctx.procRoot, 'mounts'), ctx.readMs),
  ]);
  const mountsByDev = mountinfoRaw ? parseProcMountInfo(mountinfoRaw) : new Map<string, MountEntry[]>();
  if (mountsRaw) mergeMountMaps(mountsByDev, parseProcMountsMap(mountsRaw));

  if (!lsblkPath) {
    const sys = await scanSysfsVolumes(ctx);
    return { supported: true, ...(toolMissing ? { toolMissing: true } : {}), ...sys };
  }

  const cache = getLsblkCache(ctx.io);
  let cached = cache.get(lsblkPath);
  if (!cached) {
    const help = await run(lsblkPath, ['--help'], { env: ctx.env, timeoutMs: ctx.cmdTimeoutMs, signal: ctx.signal }).catch(() => null);
    ctx.signal.throwIfAborted();
    if (help && help.exitCode === 0) {
      const caps = parseLsblkHelp(help.stdout);
      if (!caps.hasJson) {
        cached = { strategy: { kind: 'sysfs' } };
      } else {
        cached = { strategy: { kind: 'lsblk', bin: lsblkPath, cols: selectLsblkColumns(caps.columns) } };
      }
      cache.set(lsblkPath, cached);
    }
  }

  if (cached?.strategy.kind === 'sysfs') {
    const sys = await scanSysfsVolumes(ctx);
    return { supported: true, ...(toolMissing ? { toolMissing: true } : {}), ...sys };
  }

  const tryColumns: readonly (readonly string[])[] =
    cached?.strategy.kind === 'lsblk' ? [cached.strategy.cols, ...LSBLK_COLUMN_TIERS] : LSBLK_COLUMN_TIERS;

  let timedOutOrFailedWithoutExit = false;
  for (const cols of tryColumns) {
    const res = await run(lsblkPath, ['--json', '-b', '-o', cols.join(',')], {
      env: ctx.env,
      timeoutMs: ctx.cmdTimeoutMs,
      signal: ctx.signal,
    }).catch(() => null);
    ctx.signal.throwIfAborted();
    if (!res || res.timedOut) {
      timedOutOrFailedWithoutExit = true;
      continue;
    }
    if (res.exitCode === 0 && res.stdout.trim().startsWith('{')) {
      cache.set(lsblkPath, { strategy: { kind: 'lsblk', bin: lsblkPath, cols: [...cols] } });
      const parsed = parseLsblkJson(res.stdout, {
        protectedRoots: ctx.protectedRoots,
        dataRoots: ctx.dataRoots,
        mountsByDev,
      });
      await hydrateLinuxStatfs(parsed.volumes, ctx.io, ctx.statfsMs);
      return { supported: true, ...(toolMissing ? { toolMissing: true } : {}), ...parsed };
    }
  }

  // Every lsblk --json invocation exited non-zero (old util-linux without --json):
  // cache sysfs fallback only when no transient spawn/timeout failure occurred.
  if (!timedOutOrFailedWithoutExit) cache.set(lsblkPath, { strategy: { kind: 'sysfs' } });
  const sys = await scanSysfsVolumes(ctx);
  return { supported: true, ...(toolMissing ? { toolMissing: true } : {}), ...sys };
}

/** Fixed argument vector for `/usr/bin/udisksctl` (never invokes a shell,
 * always passes `--no-user-interaction`). */
export function buildLinuxVolumeCmd(action: VolumeAction, target: string): string[] {
  const sub = action === 'eject' ? 'power-off' : action;
  return [sub, '--no-user-interaction', '-b', target];
}

/** Classifies `udisksctl` failures into structured error codes. */
export function classifyLinuxVolumeError(stderr: string, stdout = ''): Fail {
  const text = `${stderr}\n${stdout}`.trim();
  const lower = text.toLowerCase();
  if (
    lower.includes('notauthorized') ||
    lower.includes('polkit') ||
    lower.includes('not authorized') ||
    lower.includes('authentication is required')
  ) {
    return new Fail('polkit_denied', 403, text || 'polkit authorization denied on inactive remote session');
  }
  if (
    lower.includes('targetbusy') ||
    lower.includes('devicebusy') ||
    lower.includes('target is busy') ||
    lower.includes('resource busy') ||
    lower.includes('currently in use') ||
    lower.includes('is busy')
  ) {
    return new Fail('volume_busy', 409, text || 'volume is currently busy');
  }
  if (
    lower.includes('unknown filesystem') ||
    lower.includes('unsupported filesystem') ||
    lower.includes('wrong fs type') ||
    lower.includes('filesystemnotsupported') ||
    lower.includes('unrecognized')
  ) {
    return new Fail('fs_unsupported', 400, text || 'filesystem type is not supported');
  }
  if (lower.includes('not a removable') || lower.includes('not_removable')) {
    return new Fail('not_removable', 400, text || 'device is not removable');
  }
  return new Fail('volume_failed', 500, text || 'volume operation failed');
}

function parseUdisksMountedAt(stdout: string): string | undefined {
  const m = /Mounted\s+\S+\s+at\s+(.+?)\.?\s*$/m.exec(stdout);
  return m?.[1]?.startsWith('/') ? m[1] : undefined;
}

// =============================================================================
// macOS: Apple XML plist parser & /usr/sbin/diskutil adapter
// =============================================================================

function decodeXmlEntities(s: string): string {
  return s.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&');
}

/** Minimal zero-dependency Apple XML plist parser for `diskutil -plist` output. */
export function parsePlist(xml: string): unknown {
  const tokens: Array<{ kind: 'open' | 'close' | 'self'; tag: string } | { kind: 'text'; value: string }> = [];
  const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[\s\S]*?>|<(\/)?([A-Za-z0-9_-]+)(?:\s[^>]*)?(\/)?>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    if (m[2]) {
      const closing = Boolean(m[1]);
      const selfClosing = Boolean(m[3]);
      tokens.push({ kind: closing ? 'close' : selfClosing ? 'self' : 'open', tag: m[2] });
    } else if (m[4] !== undefined) {
      tokens.push({ kind: 'text', value: m[4] });
    }
  }

  let idx = 0;
  const skipWs = () => {
    while (idx < tokens.length) {
      const tok = tokens[idx]!;
      if (tok.kind === 'text' && tok.value.trim() === '') idx++;
      else break;
    }
  };

  const readTextUntilClose = (tag: string): string => {
    let text = '';
    while (idx < tokens.length) {
      const tok = tokens[idx++]!;
      if (tok.kind === 'close' && tok.tag === tag) break;
      if (tok.kind === 'text') text += tok.value;
    }
    return decodeXmlEntities(text);
  };

  const parseValue = (): unknown => {
    skipWs();
    if (idx >= tokens.length) return undefined;
    const tok = tokens[idx++]!;
    if (tok.kind === 'self') {
      if (tok.tag === 'true') return true;
      if (tok.tag === 'false') return false;
      if (tok.tag === 'array') return [];
      if (tok.tag === 'dict') return {};
      if (tok.tag === 'string') return '';
      return undefined;
    }
    if (tok.kind !== 'open') return undefined;
    if (tok.tag === 'plist') {
      const v = parseValue();
      skipWs();
      if (tokens[idx]?.kind === 'close' && (tokens[idx] as { tag: string }).tag === 'plist') idx++;
      return v;
    }
    if (tok.tag === 'dict') {
      const obj: Record<string, unknown> = {};
      while (idx < tokens.length) {
        skipWs();
        const cur = tokens[idx];
        if (!cur) break;
        if (cur.kind === 'close' && cur.tag === 'dict') {
          idx++;
          break;
        }
        if (cur.kind === 'open' && cur.tag === 'key') {
          idx++;
          const key = readTextUntilClose('key');
          obj[key] = parseValue();
        } else {
          idx++;
        }
      }
      return obj;
    }
    if (tok.tag === 'array') {
      const arr: unknown[] = [];
      while (idx < tokens.length) {
        skipWs();
        const cur = tokens[idx];
        if (!cur) break;
        if (cur.kind === 'close' && cur.tag === 'array') {
          idx++;
          break;
        }
        arr.push(parseValue());
      }
      return arr;
    }
    if (tok.tag === 'string' || tok.tag === 'date' || tok.tag === 'data') {
      return readTextUntilClose(tok.tag);
    }
    if (tok.tag === 'integer') {
      const n = Number(readTextUntilClose('integer').trim());
      return Number.isFinite(n) ? n : 0;
    }
    if (tok.tag === 'real') {
      const n = Number(readTextUntilClose('real').trim());
      return Number.isFinite(n) ? n : 0;
    }
    if (tok.tag === 'true') {
      readTextUntilClose('true');
      return true;
    }
    if (tok.tag === 'false') {
      readTextUntilClose('false');
      return false;
    }
    return undefined;
  };

  return parseValue();
}

const DARWIN_SKIP_CONTENTS = new Set([
  'EFI',
  'Apple_partition_map',
  'GUID_partition_scheme',
  'FDisk_partition_scheme',
  'Apple_APFS_ISC',
  'Apple_APFS_Recovery',
  'Apple_Boot',
  'Apple_KernelCoreDump',
]);

export interface DarwinListDisk {
  wholeDisk: string;
  candidates: Array<{ id: string; content?: string }>;
}

/** Parses `diskutil list -plist external physical` output. */
export function parseDarwinDiskList(plistXml: string): DarwinListDisk[] {
  const doc = parsePlist(plistXml) as { AllDisksAndPartitions?: unknown } | undefined;
  const list = Array.isArray(doc?.AllDisksAndPartitions) ? (doc.AllDisksAndPartitions as Record<string, unknown>[]) : [];
  const out: DarwinListDisk[] = [];
  for (const d of list) {
    const wholeDisk = parseStrField(d.DeviceIdentifier);
    if (!wholeDisk || !DARWIN_DEV_RE.test(wholeDisk)) continue;
    const candidates: Array<{ id: string; content?: string }> = [];
    const parts = Array.isArray(d.Partitions) ? (d.Partitions as Record<string, unknown>[]) : [];
    const apfsVols = Array.isArray(d.APFSVolumes) ? (d.APFSVolumes as Record<string, unknown>[]) : [];
    if (apfsVols.length > 0) {
      for (const v of apfsVols) {
        const id = parseStrField(v.DeviceIdentifier);
        if (id && DARWIN_DEV_RE.test(id)) candidates.push({ id, content: parseStrField(v.Content) });
      }
    } else if (parts.length > 0) {
      for (const p of parts) {
        const id = parseStrField(p.DeviceIdentifier);
        const content = parseStrField(p.Content);
        if (!id || !DARWIN_DEV_RE.test(id)) continue;
        if (content && DARWIN_SKIP_CONTENTS.has(content)) continue;
        candidates.push({ id, content });
      }
    } else {
      const content = parseStrField(d.Content);
      if (!content || !DARWIN_SKIP_CONTENTS.has(content)) {
        candidates.push({ id: wholeDisk, content });
      }
    }
    out.push({ wholeDisk, candidates });
  }
  return out;
}

function busOfDarwin(protocol: string | undefined): RemovableVolume['bus'] {
  const p = (protocol ?? '').toLowerCase();
  if (p.includes('usb')) return 'usb';
  if (p.includes('thunderbolt')) return 'thunderbolt';
  if (p.includes('sd') || p.includes('mmc') || p.includes('secure digital')) return 'mmc';
  return 'external';
}

/** Builds a `RemovableVolume` from `diskutil info -plist` dictionaries, or null
 * if internal, synthetic OS container, or carrying a protected mount point. */
export function buildDarwinVolume(
  info: Record<string, unknown>,
  parentInfo: Record<string, unknown> | undefined,
  opts: { protectedRoots?: readonly string[]; dataRoots?: readonly string[]; wholeDiskFallback?: string } = {},
): { volume: RemovableVolume | null; protectedMount: boolean; wholeDisk?: string } {
  const id = parseStrField(info.DeviceIdentifier);
  if (!id || !DARWIN_DEV_RE.test(id)) return { volume: null, protectedMount: false };
  const wholeDisk = parseStrField(info.ParentWholeDisk) ?? opts.wholeDiskFallback ?? id;
  const mountPoint = parseStrField(info.MountPoint);
  const protectedMount = isProtectedMount(mountPoint, opts.protectedRoots, opts.dataRoots);
  if (protectedMount) return { volume: null, protectedMount: true, wholeDisk };

  // Exclude internal drives and synthetic OS containers.
  if (info.Internal === true || parentInfo?.Internal === true) return { volume: null, protectedMount: false, wholeDisk };
  if (info.OSInternal === true || parentInfo?.OSInternal === true) return { volume: null, protectedMount: false, wholeDisk };
  if (parseStrField(info.VirtualOrPhysical) === 'Virtual' && (!parentInfo || parseStrField(parentInfo.VirtualOrPhysical) === 'Virtual')) {
    return { volume: null, protectedMount: false, wholeDisk };
  }

  const totalBytes = parseNumField(info.VolumeSize) ?? parseNumField(info.TotalSize) ?? parseNumField(info.Size) ?? 0;
  const mounted = Boolean(mountPoint);
  const availBytes = mounted
    ? (parseNumField(info.VolumeFreeSpace) ?? parseNumField(info.APFSContainerFree) ?? parseNumField(info.FreeSpace))
    : undefined;
  const usedBytes = mounted && availBytes !== undefined && totalBytes >= availBytes ? totalBytes - availBytes : undefined;

  const model = parseStrField(parentInfo?.MediaName) ?? parseStrField(info.IORegistryEntryName) ?? parseStrField(info.MediaName);
  const label = parseStrField(info.VolumeName) ?? model ?? id;
  const fsType = parseStrField(info.FilesystemType) ?? parseStrField(info.FilesystemName);
  const busProtocol = parseStrField(info.BusProtocol) ?? parseStrField(parentInfo?.BusProtocol);
  const readOnly = info.WritableVolume === false || info.WritableMedia === false || info.ReadOnlyVolume === true;
  const ejectable =
    typeof info.Ejectable === 'boolean'
      ? info.Ejectable
      : typeof parentInfo?.Ejectable === 'boolean'
        ? (parentInfo.Ejectable as boolean)
        : true;

  return {
    protectedMount: false,
    wholeDisk,
    volume: {
      id,
      wholeDisk,
      label,
      ...(model ? { model } : {}),
      ...(fsType ? { fsType } : {}),
      bus: busOfDarwin(busProtocol),
      mounted,
      ...(mountPoint ? { mountPoint } : {}),
      ...(readOnly ? { readOnly: true } : {}),
      ejectable,
      totalBytes,
      ...(usedBytes !== undefined ? { usedBytes } : {}),
      ...(availBytes !== undefined ? { availBytes } : {}),
    },
  };
}

async function scanDarwinVolumes(ctx: VolumeContext): Promise<ScanOutcome> {
  ctx.signal.throwIfAborted();
  const run = ctx.run ?? execVolumeCmd;
  const hasBinary = ctx.hasBinary ?? defaultHasBinary;
  const diskutil = ctx.diskutilPath ?? DARWIN_DISKUTIL_PATH;
  if (!hasBinary(diskutil)) {
    return { supported: true, toolMissing: true, volumes: [], protectedWholeDisks: new Set() };
  }

  const listRes = await run(diskutil, ['list', '-plist', 'external', 'physical'], {
    env: ctx.env,
    timeoutMs: ctx.cmdTimeoutMs,
    signal: ctx.signal,
  }).catch(() => null);
  ctx.signal.throwIfAborted();
  if (!listRes || listRes.exitCode !== 0) {
    return { supported: true, volumes: [], protectedWholeDisks: new Set() };
  }

  const disks = parseDarwinDiskList(listRes.stdout);
  const infoOf = async (id: string): Promise<Record<string, unknown> | null> => {
    ctx.signal.throwIfAborted();
    const r = await run(diskutil, ['info', '-plist', id], {
      env: ctx.env,
      timeoutMs: ctx.cmdTimeoutMs,
      signal: ctx.signal,
    }).catch(() => null);
    ctx.signal.throwIfAborted();
    if (!r || r.exitCode !== 0) return null;
    const doc = parsePlist(r.stdout);
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? (doc as Record<string, unknown>) : null;
  };

  const parentInfos = new Map<string, Record<string, unknown>>();
  await mapLimit(disks, 4, async (d) => {
    const pInfo = await infoOf(d.wholeDisk);
    if (pInfo) parentInfos.set(d.wholeDisk, pInfo);
  });

  const protectedWholeDisks = new Set<string>();
  const volumes: RemovableVolume[] = [];

  for (const d of disks) {
    const parentInfo = parentInfos.get(d.wholeDisk);
    const items = await mapLimit(d.candidates, 4, async (cand) => ({ cand, info: await infoOf(cand.id) }));
    for (const { cand, info } of items) {
      if (!info) continue;
      // If a physical external partition is an APFS container store, inspect
      // the synthesized external container's volumes while tracking its physical wholeDisk.
      const apfsRef = parseStrField(info.APFSContainerReference);
      if (cand.content === 'Apple_APFS' && apfsRef && DARWIN_DEV_RE.test(apfsRef)) {
        const containerList = await run(diskutil, ['list', '-plist', apfsRef], {
          env: ctx.env,
          timeoutMs: ctx.cmdTimeoutMs,
          signal: ctx.signal,
        }).catch(() => null);
        ctx.signal.throwIfAborted();
        if (containerList && containerList.exitCode === 0) {
          const apfsDisks = parseDarwinDiskList(containerList.stdout);
          for (const ad of apfsDisks) {
            const subInfos = await mapLimit(ad.candidates, 4, (c) => infoOf(c.id));
            for (const sub of subInfos) {
              if (!sub) continue;
              const built = buildDarwinVolume(sub, parentInfo, {
                protectedRoots: ctx.protectedRoots,
                dataRoots: ctx.dataRoots,
                wholeDiskFallback: d.wholeDisk,
              });
              if (built.protectedMount) protectedWholeDisks.add(d.wholeDisk);
              if (built.volume) {
                volumes.push({ ...built.volume, wholeDisk: d.wholeDisk });
              }
            }
          }
          continue;
        }
      }

      const built = buildDarwinVolume(info, parentInfo, {
        protectedRoots: ctx.protectedRoots,
        dataRoots: ctx.dataRoots,
        wholeDiskFallback: d.wholeDisk,
      });
      if (built.protectedMount) protectedWholeDisks.add(d.wholeDisk);
      if (built.volume) volumes.push(built.volume);
    }
  }

  for (const v of volumes) {
    if (v.wholeDisk && protectedWholeDisks.has(v.wholeDisk)) v.ejectable = false;
  }
  volumes.sort((a, b) => a.id.localeCompare(b.id));
  return { supported: true, volumes, protectedWholeDisks };
}

/** Fixed argument vector for `/usr/sbin/diskutil`. */
export function buildDarwinVolumeCmd(action: VolumeAction, target: string): string[] {
  return [action, target];
}

/** Classifies macOS `diskutil` failures into structured error codes. */
export function classifyDarwinVolumeError(stderr: string, stdout = ''): Fail {
  const text = `${stderr}\n${stdout}`.trim();
  const lower = text.toLowerCase();
  if (
    lower.includes('dissentingpid') ||
    lower.includes('dissented by pid') ||
    lower.includes('in use') ||
    lower.includes('resource busy') ||
    lower.includes('failed to unmount') ||
    lower.includes('at least one volume could not be unmounted')
  ) {
    return new Fail('volume_busy', 409, text || 'volume is currently busy');
  }
  if (lower.includes('permission denied') || lower.includes('not authorized') || lower.includes('operation not permitted')) {
    return new Fail('polkit_denied', 403, text || 'permission denied for volume operation');
  }
  if (lower.includes('unsupported') || lower.includes('not mountable') || lower.includes('unrecognized file system')) {
    return new Fail('fs_unsupported', 400, text || 'filesystem is not supported');
  }
  return new Fail('volume_failed', 500, text || 'diskutil operation failed');
}

// =============================================================================
// Public API: listRemovableVolumes & actOnRemovableVolume
// =============================================================================

async function scanVolumes(ctx: VolumeContext): Promise<ScanOutcome> {
  if (ctx.platform === 'linux') return scanLinuxVolumes(ctx);
  if (ctx.platform === 'darwin') return scanDarwinVolumes(ctx);
  return { supported: false, volumes: [], protectedWholeDisks: new Set() };
}

/** Lists external/removable storage volumes on the machine (on-demand). */
export async function listRemovableVolumes(ctx: VolumeContext): Promise<VolumesList> {
  const res = await scanVolumes(ctx);
  return {
    supported: res.supported,
    ...(res.toolMissing ? { toolMissing: true } : {}),
    volumes: res.volumes,
  };
}

/** Mounts, unmounts or safely ejects a removable volume after re-verifying
 * live on the machine that the device is external/removable and carries no
 * protected system or node-data mount point. */
export async function actOnRemovableVolume(ctx: VolumeContext, id: string, action: VolumeAction): Promise<VolumeActResult> {
  if (ctx.platform !== 'linux' && ctx.platform !== 'darwin') {
    throw new Fail('unsupported', 501, 'removable volumes are not supported on this platform');
  }
  const validId = ctx.platform === 'linux' ? LINUX_DEV_RE.test(id) : DARWIN_DEV_RE.test(id);
  if (!validId) {
    throw new Fail('not_removable', 400, `refusing invalid block device id ${JSON.stringify(id)}`);
  }

  // Mandatory live re-verification against freshly scanned removable volumes.
  const snap = await scanVolumes(ctx);
  const vol = snap.volumes.find((v) => v.id === id);
  if (!vol) {
    throw new Fail('not_removable', 400, `device ${id} is not a removable external volume`);
  }
  if (isProtectedMount(vol.mountPoint, ctx.protectedRoots, ctx.dataRoots)) {
    throw new Fail('not_removable', 400, `refusing to ${action} protected mount ${vol.mountPoint}`);
  }
  const whole = vol.wholeDisk ?? vol.id;
  if (action === 'eject') {
    const validWhole = ctx.platform === 'linux' ? LINUX_DEV_RE.test(whole) : DARWIN_DEV_RE.test(whole);
    if (!validWhole || snap.protectedWholeDisks.has(whole) || !vol.ejectable) {
      throw new Fail('not_removable', 400, `refusing to eject disk ${whole}`);
    }
  }

  const run = ctx.run ?? execVolumeCmd;
  const hasBinary = ctx.hasBinary ?? defaultHasBinary;
  const timeoutMs = Math.max(ctx.cmdTimeoutMs, DEFAULT_TIMEOUT_MS);

  if (ctx.platform === 'linux') {
    const udisksctl = findBinary(ctx.udisksctlPaths ?? LINUX_UDISKSCTL_PATHS, hasBinary);
    if (!udisksctl) {
      throw new Fail('udisks_missing', 501, 'udisksctl is not installed on this machine');
    }
    const isAlreadyMounted = (stderr: string, stdout: string) => {
      const lower = `${stderr}\n${stdout}`.toLowerCase();
      return lower.includes('alreadymounted') || lower.includes('already mounted');
    };
    const isNotMounted = (stderr: string, stdout: string) => {
      const lower = `${stderr}\n${stdout}`.toLowerCase();
      return lower.includes('notmounted') || lower.includes('not mounted');
    };
    if (action === 'eject') {
      // Unmount every mounted partition on the same removable whole disk first.
      const siblings = snap.volumes.filter((v) => (v.wholeDisk ?? v.id) === whole && v.mounted);
      for (const s of siblings) {
        if (isProtectedMount(s.mountPoint, ctx.protectedRoots, ctx.dataRoots)) {
          throw new Fail('not_removable', 400, `refusing to unmount protected mount ${s.mountPoint}`);
        }
        const uRes = await run(udisksctl, buildLinuxVolumeCmd('unmount', s.id), { env: ctx.env, timeoutMs, signal: ctx.signal });
        if (uRes.timedOut) throw new Fail('volume_failed', 504, 'volume operation timed out');
        if (uRes.exitCode !== 0 && !isNotMounted(uRes.stderr, uRes.stdout)) {
          throw classifyLinuxVolumeError(uRes.stderr, uRes.stdout);
        }
      }
      const pRes = await run(udisksctl, buildLinuxVolumeCmd('eject', whole), { env: ctx.env, timeoutMs, signal: ctx.signal });
      if (pRes.timedOut) throw new Fail('volume_failed', 504, 'volume operation timed out');
      if (pRes.exitCode !== 0) {
        throw classifyLinuxVolumeError(pRes.stderr, pRes.stdout);
      }
      return {};
    }

    const res = await run(udisksctl, buildLinuxVolumeCmd(action, vol.id), { env: ctx.env, timeoutMs, signal: ctx.signal });
    if (res.timedOut) throw new Fail('volume_failed', 504, 'volume operation timed out');
    if (res.exitCode !== 0) {
      const idempotent =
        (action === 'mount' && isAlreadyMounted(res.stderr, res.stdout)) || (action === 'unmount' && isNotMounted(res.stderr, res.stdout));
      if (!idempotent) throw classifyLinuxVolumeError(res.stderr, res.stdout);
    }
    const parsedMount = action === 'mount' ? parseUdisksMountedAt(res.stdout) : undefined;
    const after = await scanVolumes(ctx);
    const updated = after.volumes.find((v) => v.id === vol.id);
    const mountPoint = updated?.mountPoint ?? parsedMount;
    return { ...(updated ? { volume: updated } : {}), ...(mountPoint ? { mountPoint } : {}) };
  }

  // macOS
  const diskutil = ctx.diskutilPath ?? DARWIN_DISKUTIL_PATH;
  if (!hasBinary(diskutil)) {
    throw new Fail('volume_failed', 501, 'diskutil is not available on this machine');
  }
  const target = action === 'eject' ? whole : vol.id;
  const res = await run(diskutil, buildDarwinVolumeCmd(action, target), { env: ctx.env, timeoutMs, signal: ctx.signal });
  if (res.timedOut) throw new Fail('volume_failed', 504, 'volume operation timed out');
  if (res.exitCode !== 0) {
    throw classifyDarwinVolumeError(res.stderr, res.stdout);
  }
  if (action === 'eject') return {};
  const after = await scanVolumes(ctx);
  const updated = after.volumes.find((v) => v.id === vol.id);
  const mountPoint = updated?.mountPoint;
  return { ...(updated ? { volume: updated } : {}), ...(mountPoint ? { mountPoint } : {}) };
}

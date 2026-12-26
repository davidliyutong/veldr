// Hardware temperatures and fan speeds: Linux's hwmon class (with the
// thermal zones when hwmon has no temperature), and on macOS the battery's
// temperature, the one macOS gives without root or the SMC and IOHID
// interfaces.
import { join } from 'node:path';
import { mapLimit } from '../../../backend/shared/lib/wait.ts';
import type { Bounded } from './io.ts';
import { parseNum, round1, truncateBytes } from './num.ts';
import type { Fan, Sensors, Temp } from './types.ts';

/** Bounds each of a sample's temperature and fan lists. */
export const MAX_SENSORS = 128;
/** Bounds the hwmon and thermal zone directories scanned. */
const MAX_CHIPS = 64;
/** Concurrency cap for sysfs sensor reads. */
const SENSOR_CONCURRENCY = 16;
/** TTL for static hwmon/thermal topology, labels, and threshold limits. */
const SENSOR_CACHE_TTL_MS = 60_000;
/** Outside this range (°C) a reading is an unconnected input or an error
 * value (-128, 255…), not a temperature. */
const MIN_C = -50;
const MAX_C = 200;

interface CachedTempChannel {
  readonly chip: string;
  readonly label: string;
  readonly inputPath: string;
  readonly highC?: number;
  readonly critC?: number;
}

interface CachedFanChannel {
  readonly chip: string;
  readonly label: string;
  readonly inputPath: string;
  readonly minRpm?: number;
  readonly maxRpm?: number;
}

interface CachedThermalChannel {
  readonly label: string;
  readonly tempPath: string;
  readonly highC?: number;
  readonly critC?: number;
}

interface SensorCache {
  readonly sysRoot: string;
  readonly until: number;
  readonly temps: readonly CachedTempChannel[];
  readonly fans: readonly CachedFanChannel[];
  thermals?: readonly CachedThermalChannel[];
}

const sensorCache = new WeakMap<Bounded, SensorCache>();

/** a before b, with runs of digits compared by value ("Core 2" before
 * "Core 10"). */
export function naturalLess(a: string, b: string): boolean {
  let i = 0;
  let j = 0;
  const digits = (s: string, k: number) => {
    let n = k;
    while (n < s.length && s.charCodeAt(n) >= 48 && s.charCodeAt(n) <= 57) n++;
    return n;
  };
  while (i < a.length && j < b.length) {
    const ea = digits(a, i);
    const eb = digits(b, j);
    if (ea > i && eb > j) {
      const na = a.slice(i, ea).replace(/^0+/, '');
      const nb = b.slice(j, eb).replace(/^0+/, '');
      if (na.length !== nb.length) return na.length < nb.length;
      if (na !== nb) return na < nb;
      i = ea;
      j = eb;
      continue;
    }
    if (a[i] !== b[j]) return a[i] < b[j];
    i++;
    j++;
  }
  return a.length - i < b.length - j;
}

const order = (x: { chip: string; label: string }, y: { chip: string; label: string }): number => {
  const less = (p: string, q: string) => naturalLess(p, q);
  if (x.chip !== y.chip) return less(x.chip, y.chip) ? -1 : less(y.chip, x.chip) ? 1 : 0;
  return less(x.label, y.label) ? -1 : less(y.label, x.label) ? 1 : 0;
};

/** Drops implausible temperatures and sorts both lists; undefined when
 * nothing is left. */
export function finishSensors(s: { temps: Temp[]; fans: Fan[] }): Sensors | undefined {
  const temps = s.temps.filter((t) => t.tempC >= MIN_C && t.tempC <= MAX_C).sort(order);
  const fans = [...s.fans].sort(order);
  if (!temps.length && !fans.length) return undefined;
  return { ...(temps.length ? { temps } : {}), ...(fans.length ? { fans } : {}) };
}

/** root's entries named prefix<N>, in order of N, at most MAX_CHIPS. */
async function numbered(io: Bounded, root: string, prefix: string, ms: number): Promise<string[]> {
  const names = (await io.names(root, ms)) ?? [];
  return names
    .flatMap((n) => {
      const rest = n.startsWith(prefix) ? n.slice(prefix.length) : null;
      return rest !== null && /^\d+$/.test(rest) ? [{ n, i: Number(rest) }] : [];
    })
    .sort((a, b) => a.i - b.i)
    .slice(0, MAX_CHIPS)
    .map((d) => d.n);
}

/** N of a file <kind>N_input. */
function sensorIndex(name: string, pattern: RegExp): number | null {
  const m = pattern.exec(name);
  return m ? Number(m[1]) : null;
}
const TEMP_INPUT = /^temp(\d+)_input$/;
const FAN_INPUT = /^fan(\d+)_input$/;

/** The temperatures and fans of the hwmon class under sysRoot (normally
 * /sys): hwmon*\/name names the chip (a second chip of one driver is told
 * apart by its directory), tempN_input in millidegrees Celsius with
 * tempN_label, _max and _crit, fanN_input in RPM with fanN_label, _min and
 * _max; without a temperature there, the thermal zones' (thermal_zone*\/type
 * and temp, their hot or passive and critical trip points). */
export async function sysfsSensors(io: Bounded, sysRoot: string, ms: number, signal?: AbortSignal): Promise<Sensors | undefined> {
  signal?.throwIfAborted();
  const text = async (p: string) => {
    signal?.throwIfAborted();
    const s = await io.text(p, ms);
    return s === null ? '' : truncateBytes(s.trim(), 64);
  };
  const num = async (p: string) => {
    const s = await text(p);
    return s === '' ? null : parseNum(s);
  };
  const milliC = async (p: string) => {
    const v = await num(p);
    return v === null ? null : round1(v / 1000);
  };
  const now = performance.now();
  const existing = sensorCache.get(io);
  let cached = existing && existing.sysRoot === sysRoot && now < existing.until ? existing : undefined;

  if (!cached) {
    const hwmon = join(sysRoot, 'class', 'hwmon');
    const hwmonDirs = await numbered(io, hwmon, 'hwmon', ms);
    const rawChips = await mapLimit(hwmonDirs, SENSOR_CONCURRENCY, async (d) => {
      signal?.throwIfAborted();
      const dir = join(hwmon, d);
      const names = await io.names(dir, ms);
      if (!names) return null;
      const fileSet = new Set(names);
      const rawName = fileSet.has('name') ? await text(join(dir, 'name')) : '';
      return { d, dir, names, fileSet, rawName };
    });

    const seen = new Map<string, number>();
    const tempSpecs: Array<{ chip: string; dir: string; n: number; fileSet: Set<string> }> = [];
    const fanSpecs: Array<{ chip: string; dir: string; n: number; fileSet: Set<string> }> = [];
    for (const rc of rawChips) {
      if (!rc) continue;
      let chip = rc.rawName || rc.d;
      seen.set(chip, (seen.get(chip) ?? 0) + 1);
      if (seen.get(chip)! > 1) chip += ` (${rc.d})`;
      const ts = rc.names
        .map((n) => sensorIndex(n, TEMP_INPUT))
        .filter((n): n is number => n !== null)
        .sort((a, b) => a - b);
      const fs = rc.names
        .map((n) => sensorIndex(n, FAN_INPUT))
        .filter((n): n is number => n !== null)
        .sort((a, b) => a - b);
      for (const n of ts) tempSpecs.push({ chip, dir: rc.dir, n, fileSet: rc.fileSet });
      for (const n of fs) fanSpecs.push({ chip, dir: rc.dir, n, fileSet: rc.fileSet });
    }

    const [cachedTemps, cachedFans] = await Promise.all([
      mapLimit(tempSpecs, SENSOR_CONCURRENCY, async ({ chip, dir, n, fileSet }): Promise<CachedTempChannel> => {
        signal?.throwIfAborted();
        const base = `temp${n}`;
        const p = join(dir, base);
        const [rawLabel, high, crit] = await Promise.all([
          fileSet.has(base + '_label') ? text(p + '_label') : Promise.resolve(''),
          fileSet.has(base + '_max') ? milliC(p + '_max') : Promise.resolve(null),
          fileSet.has(base + '_crit') ? milliC(p + '_crit') : Promise.resolve(null),
        ]);
        return {
          chip,
          label: rawLabel || base,
          inputPath: p + '_input',
          ...(high !== null && high > 0 && high <= MAX_C ? { highC: high } : {}),
          ...(crit !== null && crit > 0 && crit <= MAX_C ? { critC: crit } : {}),
        };
      }),
      mapLimit(fanSpecs, SENSOR_CONCURRENCY, async ({ chip, dir, n, fileSet }): Promise<CachedFanChannel> => {
        signal?.throwIfAborted();
        const base = `fan${n}`;
        const p = join(dir, base);
        const [rawLabel, min, max] = await Promise.all([
          fileSet.has(base + '_label') ? text(p + '_label') : Promise.resolve(''),
          fileSet.has(base + '_min') ? num(p + '_min') : Promise.resolve(null),
          fileSet.has(base + '_max') ? num(p + '_max') : Promise.resolve(null),
        ]);
        return {
          chip,
          label: rawLabel || base,
          inputPath: p + '_input',
          ...(min !== null && min > 0 ? { minRpm: round1(min) } : {}),
          ...(max !== null && max > 0 ? { maxRpm: round1(max) } : {}),
        };
      }),
    ]);

    signal?.throwIfAborted();
    cached = {
      sysRoot,
      until: performance.now() + SENSOR_CACHE_TTL_MS,
      temps: cachedTemps,
      fans: cachedFans,
    };
    sensorCache.set(io, cached);
  }

  const [tempVals, fanVals] = await Promise.all([
    mapLimit(cached.temps, SENSOR_CONCURRENCY, (ch) => milliC(ch.inputPath)),
    mapLimit(cached.fans, SENSOR_CONCURRENCY, (ch) => num(ch.inputPath)),
  ]);

  const temps: Temp[] = [];
  for (let i = 0; i < cached.temps.length && temps.length < MAX_SENSORS; i++) {
    const c = tempVals[i];
    if (c === null) continue;
    const ch = cached.temps[i];
    temps.push({
      chip: ch.chip,
      label: ch.label,
      tempC: c,
      ...(ch.highC !== undefined ? { highC: ch.highC } : {}),
      ...(ch.critC !== undefined ? { critC: ch.critC } : {}),
    });
  }

  const fans: Fan[] = [];
  for (let i = 0; i < cached.fans.length && fans.length < MAX_SENSORS; i++) {
    const rpm = fanVals[i];
    if (rpm === null || rpm < 0) continue;
    const ch = cached.fans[i];
    fans.push({
      chip: ch.chip,
      label: ch.label,
      rpm,
      ...(ch.minRpm !== undefined ? { minRpm: ch.minRpm } : {}),
      ...(ch.maxRpm !== undefined ? { maxRpm: ch.maxRpm } : {}),
    });
  }

  if (!temps.length) {
    signal?.throwIfAborted();
    let thermals = cached.thermals;
    if (!thermals) {
      const thermal = join(sysRoot, 'class', 'thermal');
      const zoneDirs = await numbered(io, thermal, 'thermal_zone', ms);
      const built = await mapLimit(zoneDirs, SENSOR_CONCURRENCY, async (d): Promise<CachedThermalChannel | null> => {
        signal?.throwIfAborted();
        const dir = join(thermal, d);
        const names = await io.names(dir, ms);
        if (!names) return null;
        const fileSet = new Set(names);
        if (!fileSet.has('temp')) return null;
        const label = (fileSet.has('type') ? await text(join(dir, 'type')) : '') || d;
        let highC: number | undefined;
        let critC: number | undefined;
        for (let i = 0; i < 16; i++) {
          const typeFile = `trip_point_${i}_type`;
          if (!fileSet.has(typeFile)) break;
          const kind = await text(join(dir, typeFile));
          if (!kind) break;
          const tempFile = `trip_point_${i}_temp`;
          if (!fileSet.has(tempFile)) continue;
          const v = await milliC(join(dir, tempFile));
          if (v === null || v <= 0 || v > MAX_C) continue;
          if (kind === 'critical' && (critC === undefined || v < critC)) critC = v;
          else if ((kind === 'hot' || kind === 'passive') && (highC === undefined || v < highC)) highC = v;
        }
        return {
          label,
          tempPath: join(dir, 'temp'),
          ...(highC !== undefined ? { highC } : {}),
          ...(critC !== undefined ? { critC } : {}),
        };
      });
      signal?.throwIfAborted();
      thermals = built.filter((x): x is CachedThermalChannel => x !== null);
      cached.thermals = thermals;
    }
    const thermalVals = await mapLimit(thermals, SENSOR_CONCURRENCY, (ch) => milliC(ch.tempPath));
    for (let i = 0; i < thermals.length && temps.length < MAX_SENSORS; i++) {
      const c = thermalVals[i];
      if (c === null) continue;
      const ch = thermals[i];
      temps.push({
        chip: 'thermal',
        label: ch.label,
        tempC: c,
        ...(ch.highC !== undefined ? { highC: ch.highC } : {}),
        ...(ch.critC !== undefined ? { critC: ch.critC } : {}),
      });
    }
  }
  return finishSensors({ temps, fans });
}

/** The battery's temperature from `ioreg -rn AppleSmartBattery -d 1 -w0`, whose
 * "Temperature" key is in hundredths of a degree Celsius. */
export function parseBatteryTemp(raw: string): Sensors | undefined {
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('"Temperature" = ')) continue;
    const v = parseNum(t.slice('"Temperature" = '.length));
    if (v === null) return undefined;
    return finishSensors({ temps: [{ chip: 'battery', label: 'Battery', tempC: round1(v / 100) }], fans: [] });
  }
  return undefined;
}

// A zip archive of a few files, stored without compression: what several
// exports download as one file. Names are UTF-8 (general purpose flag 11);
// sizes stay under 4 GiB (no Zip64), which the callers' bounded exports
// never reach.

export interface ZipEntry {
  name: string;
  data: Uint8Array | string;
  /** The file's time; now when absent. */
  date?: Date;
}

const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** The CRC-32 (IEEE) of bytes. */
export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A date in MS-DOS form: [time, date], local time, from 1980. */
function dosTime(d: Date): [number, number] {
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  return [
    (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  ];
}

/** Names made unique in the archive: a repeated one gets " (2)", " (3)"
 * before its extension. */
export function uniqueNames(names: readonly string[]): string[] {
  const key = (name: string) => name.normalize('NFC').toLowerCase();
  const seen = new Set<string>();
  const next = new Map<string, number>();
  return names.map((name) => {
    let out = name;
    const dot = name.lastIndexOf('.');
    const [stem, ext] = dot > name.lastIndexOf('/') + 1 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
    const base = key(name);
    let i = next.get(base) ?? 2;
    while (seen.has(key(out))) out = `${stem} (${i++})${ext}`;
    next.set(base, i);
    seen.add(key(out));
    return out;
  });
}

/** The archive of entries, in their order. */
export function zip(entries: readonly ZipEntry[]): Uint8Array<ArrayBuffer> {
  if (entries.length > 65535) throw new RangeError('ZIP64 required');
  const enc = new TextEncoder();
  const names = uniqueNames(entries.map((e) => e.name));
  const files = entries.map((e, i) => {
    const data = typeof e.data === 'string' ? enc.encode(e.data) : e.data;
    const name = enc.encode(names[i]);
    // Info-ZIP Unicode Path, including the CRC of the actual header name.
    const extra = name.some((b) => b >= 128) ? name.length + 9 : 0;
    if (name.length > 65535 || extra > 65535) throw new RangeError('ZIP name too long');
    return { name, extra, data, crc: crc32(data), time: dosTime(e.date ?? new Date()) };
  });
  const size = files.reduce((n, f) => n + 30 + f.name.length + f.data.length + 46 + f.name.length + 2 * f.extra, 22);
  if (size > 0xffffffff) throw new RangeError('ZIP64 required');
  const out = new Uint8Array(size);
  const v = new DataView(out.buffer);
  let at = 0;
  const offsets: number[] = [];
  // Version 2.0, UTF-8 names, stored.
  const head = (sig: number, f: (typeof files)[number], central: boolean) => {
    v.setUint32(at, sig, true);
    at += 4;
    if (central) {
      // Apple unzip recodes DOS paths even with bit 11 and Unicode Path.
      v.setUint16(at, (3 << 8) | 20, true);
      at += 2;
    }
    v.setUint16(at, 20, true);
    v.setUint16(at + 2, 1 << 11, true);
    v.setUint16(at + 4, 0, true);
    v.setUint16(at + 6, f.time[0], true);
    v.setUint16(at + 8, f.time[1], true);
    v.setUint32(at + 10, f.crc, true);
    v.setUint32(at + 14, f.data.length, true);
    v.setUint32(at + 18, f.data.length, true);
    v.setUint16(at + 22, f.name.length, true);
    v.setUint16(at + 24, f.extra, true);
    at += 26;
  };
  const writeName = (f: (typeof files)[number]) => {
    out.set(f.name, at);
    at += f.name.length;
    if (!f.extra) return;
    v.setUint16(at, 0x7075, true);
    v.setUint16(at + 2, f.extra - 4, true);
    out[at + 4] = 1;
    v.setUint32(at + 5, crc32(f.name), true);
    out.set(f.name, at + 9);
    at += f.extra;
  };
  for (const f of files) {
    offsets.push(at);
    head(0x04034b50, f, false);
    writeName(f);
    out.set(f.data, at);
    at += f.data.length;
  }
  const dir = at;
  files.forEach((f, i) => {
    head(0x02014b50, f, true);
    // Comment length, disk, internal and external attributes, offset.
    v.setUint16(at, 0, true);
    v.setUint16(at + 2, 0, true);
    v.setUint16(at + 4, 0, true);
    v.setUint32(at + 6, 0o100644 << 16, true);
    v.setUint32(at + 10, offsets[i], true);
    at += 14;
    writeName(f);
  });
  v.setUint32(at, 0x06054b50, true);
  v.setUint16(at + 4, 0, true);
  v.setUint16(at + 6, 0, true);
  v.setUint16(at + 8, files.length, true);
  v.setUint16(at + 10, files.length, true);
  v.setUint32(at + 12, at - dir, true);
  v.setUint32(at + 16, dir, true);
  v.setUint16(at + 20, 0, true);
  return out;
}

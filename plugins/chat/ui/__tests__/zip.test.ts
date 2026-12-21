// The stored zip of several exports (plugins/chat/ui/zip.ts): read back entry by entry,
// with node's CRC-32 and UTF-8 names.
import { describe, expect, it } from 'vitest';
import { crc32, uniqueNames, zip } from '../zip';

// Node's zlib, without its types in the browser project.
const zlibModule = 'node:zlib';
const { crc32: nodeCrc32 } = (await import(/* @vite-ignore */ zlibModule)) as { crc32(b: Uint8Array): number };

/** The entries of an archive, from its central directory. */
function read(z: Uint8Array): Array<{ name: string; data: string; crc: number; flags: number }> {
  const v = new DataView(z.buffer, z.byteOffset, z.byteLength);
  const end = z.length - 22;
  expect(v.getUint32(end, true)).toBe(0x06054b50);
  const count = v.getUint16(end + 10, true);
  let at = v.getUint32(end + 16, true);
  const dec = new TextDecoder();
  const out = [];
  for (let i = 0; i < count; i++) {
    expect(v.getUint32(at, true)).toBe(0x02014b50);
    const flags = v.getUint16(at + 8, true);
    const crc = v.getUint32(at + 16, true);
    const size = v.getUint32(at + 24, true);
    const nameLen = v.getUint16(at + 28, true);
    const local = v.getUint32(at + 42, true);
    const name = dec.decode(z.subarray(at + 46, at + 46 + nameLen));
    expect(v.getUint32(local, true)).toBe(0x04034b50);
    const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
    out.push({ name, data: dec.decode(z.subarray(start, start + size)), crc, flags });
    at += 46 + nameLen + v.getUint16(at + 30, true);
  }
  return out;
}

describe('zip', () => {
  it('computes CRC-32 as zlib does', () => {
    for (const s of ['', 'a', 'hello, world', '对话 🌏'.repeat(100)]) {
      const b = new TextEncoder().encode(s);
      expect(crc32(b)).toBe(nodeCrc32(b));
    }
  });

  it('stores entries in order, UTF-8 names, read back as written', () => {
    const z = zip([
      { name: '对话-one.md', data: '# 一' },
      { name: 'two.json', data: new TextEncoder().encode('{"a":1}') },
    ]);
    const got = read(z);
    expect(got.map((e) => [e.name, e.data])).toEqual([
      ['对话-one.md', '# 一'],
      ['two.json', '{"a":1}'],
    ]);
    expect(got.every((e) => e.flags === 1 << 11)).toBe(true);
    expect(got[0].crc).toBe(nodeCrc32(new TextEncoder().encode('# 一')));
    expect(read(zip([]))).toEqual([]);
  });

  it('resolves normalized and nested collisions on the basename before encoding', () => {
    const names = ['项目.v1/空', '项目.v1/空', '资料/Café.md', '资料/Cafe\u0301.MD', '资料/.记录', '资料/.记录'];
    const files = read(zip(names.map((name, i) => ({ name, data: String(i) }))));
    expect(files.map((f) => f.name)).toEqual([
      '项目.v1/空',
      '项目.v1/空 (2)',
      '资料/Café.md',
      '资料/Cafe\u0301 (2).MD',
      '资料/.记录',
      '资料/.记录 (2)',
    ]);
    expect(files.map((f) => f.data)).toEqual(['0', '1', '2', '3', '4', '5']);
  });

  it('rejects names above the Unicode extra field limit, including a suffix added for a collision', () => {
    const name = '文'.repeat(21842);
    const entry = { name, data: '' };
    expect(read(zip([entry]))[0]?.name).toBe(name);
    expect(() => zip([entry, entry])).toThrow(RangeError);
    expect(() => zip([{ name: 'x'.repeat(65536), data: '' }])).toThrow(RangeError);
  });

  it('makes repeated names unique, ignoring case', () => {
    expect(uniqueNames(['a.md', 'A.md', 'a.md', 'b'])).toEqual(['a.md', 'A (2).md', 'a (3).md', 'b']);
  });
});

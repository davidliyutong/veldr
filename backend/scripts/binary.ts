// Inspect foreign binaries without executing them. A renamed glibc build
// cannot serve a musl machine, even when the CPU and file digest match.
type Kind = 'program' | 'addon' | 'portable-program' | 'portable-library';

export function verifyBinary(file: Buffer, target: string, name: string, kind: Kind = 'program') {
  const fail = (): never => {
    throw Error(`wrong platform or binary format for ${name} (expected ${target})`);
  };
  if (file.length < 64) fail();
  const arm = target.includes('-arm64');
  const library = kind === 'addon' || kind === 'portable-library';
  if (target.startsWith('darwin-')) {
    if (
      file.readUInt32LE(0) !== 0xfeedfacf ||
      file.readUInt32LE(4) !== (arm ? 0x100000c : 0x1000007) ||
      file.readUInt32LE(12) !== (library ? 6 : 2)
    )
      fail();
  } else if (target.startsWith('windows-')) {
    const pe = file.readUInt32LE(60);
    if (
      file.readUInt16LE(0) !== 0x5a4d ||
      pe > file.length - 26 ||
      file.readUInt32LE(pe) !== 0x4550 ||
      file.readUInt16LE(pe + 4) !== (arm ? 0xaa64 : 0x8664) ||
      file.readUInt16LE(pe + 24) !== 0x20b ||
      Boolean(file.readUInt16LE(pe + 22) & 0x2000) !== library
    )
      fail();
  } else if (target.startsWith('linux-')) {
    if (
      file.readUInt32LE(0) !== 0x464c457f ||
      file[4] !== 2 ||
      file[5] !== 1 ||
      file.readUInt16LE(18) !== (arm ? 183 : 62) ||
      ![2, 3].includes(file.readUInt16LE(16))
    )
      fail();
    const phoff = Number(file.readBigUInt64LE(32));
    const count = file.readUInt16LE(56);
    if (file.readUInt16LE(54) !== 56 || !count || phoff < 64 || phoff + count * 56 > file.length) fail();
    const musl = target.endsWith('-musl');
    let loader = '';
    for (let i = 0; i < count; ++i) {
      const header = phoff + i * 56;
      if (file.readUInt32LE(header) !== 3) continue; // PT_INTERP
      const offset = Number(file.readBigUInt64LE(header + 8));
      const size = Number(file.readBigUInt64LE(header + 32));
      if (loader || size < 2 || size > 256 || offset + size > file.length || file[offset + size - 1] !== 0) fail();
      loader = file.toString('ascii', offset, offset + size - 1);
    }
    if (library) {
      if (loader || file.readUInt16LE(16) !== 3) fail();
      // These cdylibs always import libc. Match an entire dynamic string.
      if (kind === 'addon' && !file.includes(musl ? '\0libc.so\0' : '\0libc.so.6\0')) fail();
    } else if (kind === 'portable-program') {
      if (loader) fail();
    } else if (musl ? loader && !loader.includes('/ld-musl-') : !loader.includes('/ld-linux-')) fail();
  } else fail();
}

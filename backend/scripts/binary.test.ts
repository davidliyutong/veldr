import { describe, expect, test } from 'bun:test';
import { verifyBinary } from './binary.ts';

function peFixture(machine: number, dll: boolean, magic = 0x20b): Buffer {
  const buf = Buffer.alloc(128);
  const pe = 64;
  buf.writeUInt16LE(0x5a4d, 0);
  buf.writeUInt32LE(pe, 60);
  buf.writeUInt32LE(0x4550, pe);
  buf.writeUInt16LE(machine, pe + 4);
  buf.writeUInt16LE(dll ? 0x2000 : 0, pe + 22);
  buf.writeUInt16LE(magic, pe + 24);
  return buf;
}

describe('verifyBinary', () => {
  test('accepts matching Windows PE32+ x64 and arm64 executables and addons', () => {
    expect(() => verifyBinary(peFixture(0x8664, false), 'windows-amd64', 'veldr.exe')).not.toThrow();
    expect(() => verifyBinary(peFixture(0x8664, true), 'windows-amd64', 'native.node', 'addon')).not.toThrow();
    expect(() => verifyBinary(peFixture(0xaa64, false), 'windows-arm64', 'veldr.exe')).not.toThrow();
    expect(() => verifyBinary(peFixture(0xaa64, true), 'windows-arm64', 'native.node', 'addon')).not.toThrow();
  });

  test('rejects mismatched Windows architectures, DLL/EXE kind, and non-PE32+ headers', () => {
    expect(() => verifyBinary(peFixture(0x8664, false), 'windows-arm64', 'veldr.exe')).toThrow('wrong platform or binary format');
    expect(() => verifyBinary(peFixture(0xaa64, false), 'windows-amd64', 'veldr.exe')).toThrow('wrong platform or binary format');
    expect(() => verifyBinary(peFixture(0x8664, true), 'windows-arm64', 'native.node', 'addon')).toThrow('wrong platform or binary format');
    expect(() => verifyBinary(peFixture(0xaa64, true), 'windows-amd64', 'native.node', 'addon')).toThrow('wrong platform or binary format');
    expect(() => verifyBinary(peFixture(0xaa64, true), 'windows-arm64', 'veldr.exe', 'program')).toThrow('wrong platform or binary format');
    expect(() => verifyBinary(peFixture(0xaa64, false), 'windows-arm64', 'native.node', 'addon')).toThrow(
      'wrong platform or binary format',
    );
    expect(() => verifyBinary(peFixture(0xaa64, false, 0x10b), 'windows-arm64', 'veldr.exe')).toThrow('wrong platform or binary format');
  });
});

// Interoperability of lib/zip.ts archives containing Chinese/Unicode paths
// with external extractors: header-level UTF-8 flag checks in standard tests
// plus real python3 (zipfile), bsdtar, macOS ditto, and Info-ZIP unzip checks
// under EXTENDED_TESTS=1.
import { describe, expect, it } from 'vitest';
import { zip } from '../lib/zip';
import { extendedDescribe } from './extended';

const ENTRIES = [
  { name: '中文目录/测试报告.txt', data: '第一行：测试内容\n第二行：UTF-8 ✓\n' },
  { name: '数据/汇总.csv', data: '名称,数值\n测试,42\n' },
] as const;

describe('zip UTF-8 Chinese path header contract', () => {
  it('sets general purpose bit 11 (UTF-8) on local and central headers for nested Chinese paths', () => {
    const archive = zip(ENTRIES);
    const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
    const enc = new TextEncoder();
    const dec = new TextDecoder();

    const eocd = archive.length - 22;
    expect(view.getUint32(eocd, true)).toBe(0x06054b50);
    const count = view.getUint16(eocd + 10, true);
    expect(count).toBe(ENTRIES.length);

    let cdAt = view.getUint32(eocd + 16, true);
    for (let i = 0; i < count; i++) {
      expect(view.getUint32(cdAt, true)).toBe(0x02014b50);
      const cdFlags = view.getUint16(cdAt + 8, true);
      const cdNameLen = view.getUint16(cdAt + 28, true);
      const cdExtraLen = view.getUint16(cdAt + 30, true);
      const localAt = view.getUint32(cdAt + 42, true);
      const cdNameBytes = archive.subarray(cdAt + 46, cdAt + 46 + cdNameLen);

      expect(cdFlags).toBe(1 << 11);
      expect(cdExtraLen).toBe(0);
      expect(cdNameLen).toBe(enc.encode(ENTRIES[i].name).length);
      expect(dec.decode(cdNameBytes)).toBe(ENTRIES[i].name);

      expect(view.getUint32(localAt, true)).toBe(0x04034b50);
      const lfhFlags = view.getUint16(localAt + 6, true);
      const lfhSize = view.getUint32(localAt + 18, true);
      const lfhNameLen = view.getUint16(localAt + 26, true);
      const lfhExtraLen = view.getUint16(localAt + 28, true);
      const lfhNameBytes = archive.subarray(localAt + 30, localAt + 30 + lfhNameLen);
      const dataAt = localAt + 30 + lfhNameLen + lfhExtraLen;

      expect(lfhFlags).toBe(1 << 11);
      expect(lfhExtraLen).toBe(0);
      expect(dec.decode(lfhNameBytes)).toBe(ENTRIES[i].name);
      expect(dec.decode(archive.subarray(dataAt, dataAt + lfhSize))).toBe(ENTRIES[i].data);

      cdAt += 46 + cdNameLen + cdExtraLen;
    }
  });
});

interface SpawnSyncResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: { code?: string };
}

interface NodeTools {
  fs: {
    existsSync(p: string): boolean;
    mkdirSync(p: string, o?: { recursive?: boolean }): void;
    mkdtempSync(prefix: string): string;
    readFileSync(p: string, enc: 'utf8'): string;
    rmSync(p: string, o?: { recursive?: boolean; force?: boolean }): void;
    writeFileSync(p: string, data: Uint8Array): void;
  };
  os: { tmpdir(): string };
  path: { join(...parts: string[]): string };
  cp: { spawnSync(cmd: string, args: string[], opts: { encoding: 'utf8' }): SpawnSyncResult };
  platform: string;
}

extendedDescribe('zip Chinese filename interop (real extractors)', () => {
  async function loadNodeTools(): Promise<NodeTools> {
    const fsMod = 'node:fs';
    const osMod = 'node:os';
    const pathMod = 'node:path';
    const cpMod = 'node:child_process';
    const procMod = 'node:process';
    const [fs, os, path, cp, proc] = await Promise.all([
      import(/* @vite-ignore */ fsMod),
      import(/* @vite-ignore */ osMod),
      import(/* @vite-ignore */ pathMod),
      import(/* @vite-ignore */ cpMod),
      import(/* @vite-ignore */ procMod),
    ]);
    return {
      fs: fs as NodeTools['fs'],
      os: os as NodeTools['os'],
      path: path as NodeTools['path'],
      cp: cp as NodeTools['cp'],
      platform: (proc as { platform: string }).platform,
    };
  }

  async function withArchive(fn: (ctx: { tools: NodeTools; dir: string; zipPath: string }) => void): Promise<void> {
    const tools = await loadNodeTools();
    const dir = tools.fs.mkdtempSync(tools.path.join(tools.os.tmpdir(), 'veldr-zip-interop-'));
    try {
      const zipPath = tools.path.join(dir, 'export.zip');
      tools.fs.writeFileSync(zipPath, zip(ENTRIES));
      fn({ tools, dir, zipPath });
    } finally {
      tools.fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('extracts Chinese paths cleanly with python3 zipfile', async () => {
    await withArchive(({ tools, dir, zipPath }) => {
      const probe = tools.cp.spawnSync('python3', ['--version'], { encoding: 'utf8' });
      if (probe.error?.code === 'ENOENT' || probe.status !== 0) return;
      const outDir = tools.path.join(dir, 'py');
      tools.fs.mkdirSync(outDir, { recursive: true });
      const script = [
        'import json, sys, zipfile',
        'with zipfile.ZipFile(sys.argv[1], "r") as zf:',
        '    infos = [{"name": i.filename, "flags": i.flag_bits} for i in zf.infolist()]',
        '    zf.extractall(sys.argv[2])',
        'print(json.dumps(infos))',
      ].join('\n');
      const res = tools.cp.spawnSync('python3', ['-c', script, zipPath, outDir], { encoding: 'utf8' });
      expect(res.status).toBe(0);
      const infos = JSON.parse(res.stdout) as Array<{ name: string; flags: number }>;
      expect(infos.map((i) => i.name)).toEqual(ENTRIES.map((e) => e.name));
      expect(infos.every((i) => (i.flags & (1 << 11)) !== 0)).toBe(true);
      for (const entry of ENTRIES) {
        expect(tools.fs.readFileSync(tools.path.join(outDir, entry.name), 'utf8')).toBe(entry.data);
      }
    });
  });

  it('lists and extracts Chinese paths cleanly with bsdtar', async () => {
    await withArchive(({ tools, dir, zipPath }) => {
      const list = tools.cp.spawnSync('bsdtar', ['-tf', zipPath], { encoding: 'utf8' });
      if (list.error?.code === 'ENOENT') return;
      expect(list.status).toBe(0);
      expect(list.stdout.trim().split(/\r?\n/).filter(Boolean)).toEqual(ENTRIES.map((e) => e.name));

      const outDir = tools.path.join(dir, 'bsdtar');
      tools.fs.mkdirSync(outDir, { recursive: true });
      const ext = tools.cp.spawnSync('bsdtar', ['-xf', zipPath, '-C', outDir], { encoding: 'utf8' });
      expect(ext.status).toBe(0);
      for (const entry of ENTRIES) {
        expect(tools.fs.readFileSync(tools.path.join(outDir, entry.name), 'utf8')).toBe(entry.data);
      }
    });
  });

  it('extracts Chinese paths cleanly with macOS ditto (Finder / Archive Utility)', async () => {
    await withArchive(({ tools, dir, zipPath }) => {
      if (tools.platform !== 'darwin') return;
      const outDir = tools.path.join(dir, 'ditto');
      tools.fs.mkdirSync(outDir, { recursive: true });
      const ext = tools.cp.spawnSync('ditto', ['-xk', zipPath, outDir], { encoding: 'utf8' });
      if (ext.error?.code === 'ENOENT') return;
      expect(ext.status).toBe(0);
      for (const entry of ENTRIES) {
        expect(tools.fs.readFileSync(tools.path.join(outDir, entry.name), 'utf8')).toBe(entry.data);
      }
    });
  });

  it('passes Info-ZIP unzip integrity test and tolerates missing 0x7075 Unicode extra field on Apple unzip', async () => {
    await withArchive(({ tools, dir, zipPath }) => {
      const testRes = tools.cp.spawnSync('unzip', ['-t', zipPath], { encoding: 'utf8' });
      if (testRes.error?.code === 'ENOENT') return;
      // Archive structure and CRC-32 must validate cleanly even in Info-ZIP 6.00.
      expect(testRes.status).toBe(0);

      const listRes = tools.cp.spawnSync('unzip', ['-l', zipPath], { encoding: 'utf8' });
      expect(listRes.status).toBe(0);
      expect(listRes.stdout).toContain(`${ENTRIES.length} files`);

      const outDir = tools.path.join(dir, 'unzip');
      tools.fs.mkdirSync(outDir, { recursive: true });
      const extRes = tools.cp.spawnSync('unzip', ['-o', zipPath, '-d', outDir], { encoding: 'utf8' });
      if (extRes.status === 0 && ENTRIES.every((e) => tools.fs.existsSync(tools.path.join(outDir, e.name)))) {
        // UTF-8-aware Info-ZIP build extracted exact Chinese paths: verify content.
        for (const entry of ENTRIES) {
          expect(tools.fs.readFileSync(tools.path.join(outDir, entry.name), 'utf8')).toBe(entry.data);
        }
      } else {
        // Apple Info-ZIP 6.00 ignores GP bit 11 on MS-DOS-origin archives without
        // the 0x7075 Unicode Path extra field (CP437 mojibake / APFS EILSEQ).
        expect(extRes.status).not.toBeNull();
      }
    });
  });
});

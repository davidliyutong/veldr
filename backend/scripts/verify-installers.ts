// Run in the builder's OS after signing. Each extracted app is checked by
// a separate process so its loaded transport cannot pin the mounted image.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { NAME } from '../shared/lib/brand.ts';
import { sha256File } from '../shared/host/checksum.ts';
import { desktopReceipt, REQUIRED_DESKTOP_MATRIX } from './release-verify.ts';

function extract(path: string, ext: string, temp: string, inspect: (root: string) => void) {
  const run = (exe: string, args: string[]) =>
    execFileSync(exe, args, { cwd: temp, stdio: ['ignore', 'ignore', 'inherit'], timeout: 180_000 });
  switch (ext) {
    case 'dmg': {
      const mount = join(temp, 'volume');
      mkdirSync(mount);
      run('hdiutil', ['attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mount, path]);
      try {
        inspect(mount);
      } finally {
        run('hdiutil', ['detach', mount]);
      }
      break;
    }
    case 'zip':
      run('ditto', ['-x', '-k', path, temp]);
      inspect(temp);
      break;
    case 'AppImage':
      run(path, ['--appimage-extract']);
      inspect(join(temp, 'squashfs-root'));
      break;
    case 'deb':
      run('dpkg-deb', ['-x', path, temp]);
      inspect(join(temp, 'opt', NAME));
      break;
    case 'exe': {
      // Read NSIS without running an installer or changing the machine.
      // Reuse the checksum-pinned toolset that just built this installer.
      const tool = execFileSync(
        'node',
        [
          '-e',
          "const builder=require('node:module').createRequire(require.resolve('electron-builder'));" +
            "builder('app-builder-lib/out/toolsets/7zip').getPath7za().then(p=>process.stdout.write(p))",
        ],
        { cwd: resolve('desktop'), encoding: 'utf8', timeout: 30_000 },
      ).trim();
      // The Windows toolset reads the embedded 7z stream directly. It
      // doesn't include the full NSIS decoder used by desktop 7-Zip.
      run(tool, ['x', '-t7z', '-y', path]);
      inspect(temp);
      break;
    }
    default:
      throw Error('unsupported installer');
  }
}

export async function verifyInstallers(
  platform: string,
  arch: string,
  version: string,
  entries: ReadonlyMap<string, string>,
  verifier: string,
) {
  const target = REQUIRED_DESKTOP_MATRIX.find((t) => t.arch === arch && t.platform === platform);
  if (!target || !/^[0-9A-Za-z.+-]+$/.test(version)) throw Error('invalid desktop installer target');
  const receiptDir = resolve('dist/desktop/evidence');
  mkdirSync(receiptDir, { recursive: true });
  for (const { ext, archToken } of target.artifacts) {
    const file = NAME + '-' + version + '-' + platform + '-' + archToken + '.' + ext;
    const path = resolve('dist/desktop', file);
    const receipt = join(receiptDir, file + '.json');
    rmSync(receipt, { force: true });
    console.log('Verifying ' + file);
    const digest = await sha256File(path, { noFollow: true });
    const temp = mkdtempSync(join(tmpdir(), 'hie-package-'));
    try {
      extract(path, ext, temp, (root) => {
        execFileSync(process.execPath, [verifier, 'extracted', root], { stdio: 'inherit', timeout: 300_000 });
      });
      if ((await sha256File(path, { noFollow: true })) !== digest) throw Error('installer changed during verification');
      writeFileSync(receipt, desktopReceipt(file, digest, entries), { flag: 'wx' });
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
}

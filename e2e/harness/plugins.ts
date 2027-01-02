import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { Page } from '@playwright/test';
import { paths, repoRoot } from './paths';

export async function openPluginSettings(page: Page) {
  await page.locator('.sidebar-head button').last().click();
  await page.locator('.settings-nav button[data-page="plugins"]').click();
  return page.locator('[data-plugins-page]');
}

export function pluginCli(cwd: string, env: NodeJS.ProcessEnv) {
  return (...args: string[]) => {
    // These are test-owned fixtures. Authorize only the exact bytes just built.
    if ((args[0] === 'install' || args[0] === 'update') && !args.includes('--allow-unsigned')) {
      const file = resolve(cwd, args[1]!);
      args.push('--allow-unsigned', createHash('sha256').update(readFileSync(file)).digest('hex'));
    }
    return JSON.parse(execFileSync(paths.hub, ['plugin', ...args], { cwd, env, encoding: 'utf8', timeout: 30_000 }));
  };
}

export function nextProject(work: string, id: string, options: { reload?: boolean; compatible?: boolean } = {}) {
  const src = join(work, id);
  cpSync(join(repoRoot, 'plugins', id), src, {
    recursive: true,
    filter: (file) => !['tests', '__tests__', 'node_modules', 'manifest.gen.ts'].includes(basename(file)),
  });
  const file = join(src, 'manifest.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  if (manifest.native) {
    // An exported source project also needs the separately built modules.
    // Keep the checksum file with them so pack verifies every target.
    const native = join(repoRoot, 'dist', 'native');
    cpSync(native, join(src, manifest.native.rust, 'dist'), {
      recursive: true,
      filter: (file) =>
        file === native || basename(file) === 'SHA256SUMS' || (basename(file).startsWith(id + '-') && file.endsWith('.node')),
    });
  }
  const [major, minor] = manifest.version.split('.');
  manifest.version = options.compatible ? major + '.' + (Number(minor) + 1) + '.0' : Number(major) + 1 + '.0.0';
  if (options.reload !== undefined) manifest.hub.reload = options.reload;
  writeFileSync(file, JSON.stringify(manifest));
  return { src, manifest, zip: join(work, id + '.zip') };
}

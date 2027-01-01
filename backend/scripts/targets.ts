// Shell entry point for the same targets the hub deploys. Windows only
// hosts the desktop hub, so it has no machine key or release archive.
import { MACHINE_KEYS, MACHINE_TARGETS } from '../kernel/machines/transport/builds.ts';
import { PLATFORMS } from './hcdist.ts';

export function compileTarget(key: string): string {
  if (key === 'windows-amd64') return 'bun-windows-x64-baseline';
  if (key === 'windows-arm64') return 'bun-windows-arm64';
  if (!Object.hasOwn(MACHINE_TARGETS, key)) throw new Error(`unsupported build platform: ${key}`);
  return MACHINE_TARGETS[key]!;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--machines') console.log(MACHINE_KEYS.map((k) => k.replace('-', '/')).join(' '));
  else if (args.length === 1 && args[0] === '--hc') console.log(PLATFORMS.join(' '));
  else if (args[0] === '--check') {
    if (args.length < 2) throw new Error('no build platforms selected');
    for (const platform of args.slice(1)) {
      const key = platform.replace('/', '-');
      if (key.replace('-', '/') !== platform) throw new Error(`expected os/arch: ${platform}`);
      compileTarget(key);
    }
  } else if (args.length === 1) console.log(compileTarget(args[0]!));
  else throw new Error('expected one build platform');
}

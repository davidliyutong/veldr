import { posix } from 'node:path';
import { readRegular } from '#shared/host/regular.ts';
import { importModule } from '#shared/plugins/loader.ts';
import type { MachineModule } from '#shared/plugins/machine.ts';
import type { MachineSide, ServiceSide } from '#machine/feature.ts';
import { machineWorker } from '#machine/state-worker.ts';
import { sdk } from './workbench-sdk.ts';

import {
  createPluginNativeLoader,
  currentNativePlatform,
  isMachineNativePlatform,
  pluginNativeExtractedFilename,
} from '#shared/plugins/native.ts';

export function packagedNativeLoader(m: MachineModule, directory: string): <T = Record<string, unknown>>() => T {
  const plat = currentNativePlatform();
  const spec = plat && isMachineNativePlatform(plat) ? m.native?.[plat] : undefined;
  if (spec) {
    return createPluginNativeLoader({
      pluginId: m.id,
      installed: {
        path: posix.join(directory, 'native', pluginNativeExtractedFilename(m.id, spec.integrity)),
        integrity: spec.integrity,
        size: spec.size,
      },
    });
  }
  return <T = Record<string, unknown>>(): T => {
    throw new Error(`Native addon for plugin "${m.id}" is not available for platform ${plat ?? `${process.platform}-${process.arch}`}`);
  };
}

export interface InstalledProgram {
  module: MachineModule;
  directory: string;
}

// Only the private node control socket supplies this path and digest.
export async function installedProgram<T extends MachineSide | ServiceSide>({ module: m, directory }: InstalledProgram): Promise<T> {
  if (!m.service || m.api !== 'workbench') throw Error('expected machine service');
  const bytes = await readRegular(posix.join(directory, 'machine.mjs'), m.size, { noFollow: true });
  if (!bytes || bytes.length !== m.size) throw Error('missing machine service');
  const mod = await importModule(bytes, m.integrity, sdk);
  const worker: typeof machineWorker = (config) => {
    if (config.kind !== m.id) throw Error('unknown plugin worker');
    return machineWorker({ kind: 'package', config, bytes, integrity: m.integrity });
  };
  const side: T = mod.createPlugin({ worker });
  if (side.protocol.id !== m.id) throw Error('wrong machine service');
  return side;
}

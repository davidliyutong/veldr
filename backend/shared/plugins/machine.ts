import { z } from 'zod';
import { actionNames, packageManifest, requireCompatible } from './package.ts';
import { MAX_MODULE, MAX_NATIVE_MODULE, type Distribution } from './archive.ts';
import { MACHINE_NATIVE_PLATFORMS, type MachineNativePlatform } from './native.ts';

export const MAX_CATALOG_BYTES = 2 << 20;
export const SYNC_TIMEOUT = 90_000;
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const machineNativePlatform = z.enum(MACHINE_NATIVE_PLATFORMS);
const nativeMeta = z.strictObject({
  integrity: sha256,
  size: z.int().positive().max(MAX_NATIVE_MODULE),
});
const { id, version, engines } = packageManifest.shape;
const entry = z.strictObject({
  id,
  version,
  engines,
  api: packageManifest.shape.api,
  digest: sha256,
  integrity: sha256,
  actions: actionNames,
  size: z.int().positive().max(MAX_MODULE),
  native: z.partialRecord(machineNativePlatform, nativeMeta).optional(),
});

export type MachineModule = z.output<typeof entry>;
export const machineCatalog = z
  .strictObject({
    owner: sha256,
    entries: z.array(entry).max(512),
  })
  .refine(({ entries }) => new Set(entries.map((e) => e.id)).size === entries.length, 'duplicate module');

export function machineModule(pack: Distribution): MachineModule {
  const { manifest: m } = pack;
  let native: Partial<Record<MachineNativePlatform, { integrity: string; size: number }>> | undefined;
  if (m.native?.targets.includes('machine') && m.nativeArtifacts) {
    const picked: Partial<Record<MachineNativePlatform, { integrity: string; size: number }>> = {};
    for (const platform of MACHINE_NATIVE_PLATFORMS) {
      const spec = m.nativeArtifacts[platform];
      if (!spec) continue;
      picked[platform] = { integrity: spec.integrity, size: spec.size };
    }
    if (Object.keys(picked).length > 0) native = picked;
  }
  return entry.parse({
    id: m.id,
    ...(m.api && { api: m.api }),
    version: m.version,
    engines: m.engines,
    digest: pack.digest,
    integrity: m.integrity.machine,
    actions: m.contributes?.actions,
    size: pack.modules.machine?.length,
    ...(native && { native }),
  });
}

export function encodeCatalog(owner: string, packages: readonly Distribution[]) {
  const inventory = machineCatalog.parse({ owner, entries: packages.map(machineModule) });
  const body = Buffer.from(JSON.stringify(inventory));
  if (body.length > MAX_CATALOG_BYTES) throw Error('machine plugin catalog too large');
  return body;
}

export function decodeCatalog(raw: unknown, reserved: ReadonlySet<string>) {
  const result = machineCatalog.parse(raw);
  for (const m of result.entries) {
    if (reserved.has(m.id)) throw Error('reserved machine id: ' + m.id);
    requireCompatible(m);
  }
  return result;
}

// Shared catalog/release staleness comparison for in-flight AI model and
// runtime downloads (models/manager.ts and native/runtime-manager.ts).
import { aiRuntimeUrlOf, type AiRuntimePlatform, type AiRuntimeRelease } from '../../../backend/shared/ai-runtime/manifest.ts';
import type { CatalogModel } from '../../../backend/shared/artifacts/model-catalog.ts';

export interface PinnedFileSpec {
  readonly key: string;
  readonly name: string;
  readonly url: string;
  readonly sha256: string;
}

export interface PinnedArtifactSpec {
  readonly id: string;
  readonly version: string;
  readonly abi?: number;
  readonly role?: string;
  readonly requires?: readonly string[];
  readonly files: readonly PinnedFileSpec[];
}

/** Projects a catalog model entry into its download-identifying pinned spec. */
export function modelArtifactSpec(m: CatalogModel): PinnedArtifactSpec {
  return {
    id: m.id,
    version: m.version,
    abi: m.abi,
    role: m.role,
    ...(m.requires ? { requires: m.requires } : {}),
    files: m.files.map((f) => ({ key: f.key, name: f.filename, url: f.url, sha256: f.sha256 })),
  };
}

/** Projects a runtime release and host platform into its download-identifying pinned spec. */
export function runtimeArtifactSpec(rel: AiRuntimeRelease, platform: AiRuntimePlatform | null): PinnedArtifactSpec | undefined {
  if (!platform) return undefined;
  const art = rel.artifacts[platform];
  if (!art) return undefined;
  return {
    id: `${rel.repo}:${platform}`,
    version: rel.version,
    files: [{ key: platform, name: art.name, url: aiRuntimeUrlOf(art, rel), sha256: art.sha256 }],
  };
}

/** Whether an in-flight download spec still matches the current catalog/release spec. */
export function isSpecCurrent(inFlight: PinnedArtifactSpec, current: PinnedArtifactSpec | undefined): boolean {
  if (!current) return false;
  if (inFlight.id !== current.id || inFlight.version !== current.version) return false;
  if (inFlight.abi !== current.abi || inFlight.role !== current.role) return false;
  const reqA = inFlight.requires ?? [];
  const reqB = current.requires ?? [];
  if (reqA.length !== reqB.length || reqA.some((id, i) => id !== reqB[i])) return false;
  if (inFlight.files.length !== current.files.length) return false;
  for (let i = 0; i < inFlight.files.length; i++) {
    const a = inFlight.files[i]!;
    const b = current.files[i]!;
    if (a.key !== b.key || a.name !== b.name || a.url !== b.url || a.sha256 !== b.sha256) return false;
  }
  return true;
}

/** Whether every in-flight spec in a multi-artifact install still matches the current catalog. */
export function areSpecsCurrent(
  inFlight: readonly PinnedArtifactSpec[],
  resolveCurrent: (id: string) => PinnedArtifactSpec | undefined,
): boolean {
  return inFlight.every((spec) => isSpecCurrent(spec, resolveCurrent(spec.id)));
}

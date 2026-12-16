// Typed HTTP client for Hub managed external dependency endpoints (/api/p/deps/*).
import { shareResident, type ResidentInstaller } from '@host/resident';
import { registerCoreMessages } from '@host/registry';
import { ApiError, answer, jsonInit, request } from '@host/http';
import { onReconnect } from '@host/reconnect';

export type DepsChannel = 'pinned' | 'stable' | 'beta';
export type ManifestChannel = 'stable' | 'beta';
export type ManagedDepId = 'claude-agent-sdk' | 'subscription-gates' | 'code-server' | 'ai-runtime' | 'model-catalog';
export type PinSource = 'compiled' | 'manifest' | 'override';
export type DepHealthStatus = 'ok' | 'update_available' | 'overridden' | 'degraded';

export interface DepOverrideRecord {
  version: string;
  file?: string;
  integrity?: string;
  entry?: string;
  entrySha256?: string;
  sha256?: string;
  minVersion?: string;
  pinnedAt: string;
  pinnedBy: string;
  reason?: string;
  previous?: Omit<DepOverrideRecord, 'previous'>;
}

export interface DepsStatusResponse {
  overrideRevision?: string;
  overridesInvalid?: boolean;
  channel: DepsChannel;
  manifestUrl: string;
  autoCheck: boolean;
  offline: boolean;
  lastCheckedAt: string | null;
  manifestSeq: number;
  manifestPublishedAt: string | null;
  manifestExpiresAt: string | null;
  manifestChannel: ManifestChannel | null;
  manifestActive: boolean;
  manifestCacheIssue?: 'invalid' | 'unverified';
  overrides: Partial<Record<ManagedDepId, DepOverrideRecord>>;
  effective: {
    'claude-agent-sdk': {
      version: string;
      file: string;
      integrity: string;
      entrySha256: string;
      source: PinSource;
    };
    'subscription-gates': {
      version: string;
      gates: Record<string, { minVersion?: string; verified?: boolean }>;
      source: PinSource;
    };
    'code-server': { version: string; source: PinSource };
    'ai-runtime': { version: string; source: PinSource };
    'model-catalog': { version: string; sha256: string; contentSha256?: string; source: PinSource };
  };
}

export interface DepsDiffEntry {
  id: ManagedDepId;
  from: string;
  to: string;
}

export interface DepsCheckResponse {
  ok: true;
  seq: number;
  channel: ManifestChannel;
  publishedAt: string;
  expiresAt: string | null;
  checkedAt: string;
  keyId: string;
  changed: DepsDiffEntry[];
  status: DepsStatusResponse;
}

export interface DepsOverrideRequest {
  expectedRevision?: string;
  id: ManagedDepId;
  version?: string;
  file?: string;
  integrity?: string;
  entry?: string;
  entrySha256?: string;
  sha256?: string;
  minVersion?: string;
  reason?: string;
  resolveFromRegistry?: boolean;
  confirmUnverifiedPin?: boolean;
}

export interface DepsOverrideResponse {
  ok: true;
  id: ManagedDepId;
  override: DepOverrideRecord;
  status: DepsStatusResponse;
}

export interface DepsRollbackResponse {
  ok: true;
  id: ManagedDepId;
  rolledBack: boolean;
  mode: 'removed' | 'restored_previous' | 'none';
  status: DepsStatusResponse;
}

export interface ManagedDepDoctorItem {
  id: ManagedDepId;
  compiledVersion: string;
  manifestVersion: string | null;
  overrideVersion: string | null;
  effectiveVersion: string;
  source: PinSource;
  status: DepHealthStatus;
  override?: {
    pinnedAt: string;
    pinnedBy: string;
    reason?: string;
    hasPrevious: boolean;
  };
}

export interface HubProviderDoctorItem {
  id: string;
  type: string;
  enabled: boolean;
  available: boolean;
  isolation?: string;
  reason?: string;
}

export interface MachineDepDoctorItem {
  id: string;
  label: string;
  status: string;
  platform?: string;
  core?: { kind: 'internal' | 'herdr-core'; version?: string };
  sdk: {
    state: 'ready' | 'failed' | 'unknown';
    version?: string;
    checkedAt?: string;
    errorCode?: string;
  };
  clis: Array<{
    kind: string;
    available: boolean;
    version?: string;
    reason?: string;
  }>;
}

export interface DependencyDoctorReport {
  manifestCacheIssue?: DepsStatusResponse['manifestCacheIssue'];
  overrideRevision?: string;
  overridesInvalid?: boolean;
  generatedAt: string;
  channel: DepsChannel;
  manifestUrl: string;
  autoCheck: boolean;
  offline: boolean;
  manifest: {
    seq: number;
    channel: string | null;
    publishedAt: string | null;
    expiresAt: string | null;
    checkedAt: string | null;
    keyId: string | null;
    active: boolean;
  };
  dependencies: ManagedDepDoctorItem[];
  hubProviders: HubProviderDoctorItem[];
  machines: MachineDepDoctorItem[];
}

export async function checkDepsUpdates(
  body?: { channel?: ManifestChannel; manifestUrl?: string },
  signal?: AbortSignal,
): Promise<DepsCheckResponse> {
  return answer<DepsCheckResponse>(await request('/api/p/deps/check', { ...jsonInit('POST', body), signal }));
}

export async function setDepOverride(body: DepsOverrideRequest, signal?: AbortSignal): Promise<DepsOverrideResponse> {
  return answer<DepsOverrideResponse>(await request('/api/p/deps/override', { ...jsonInit('PUT', body), signal }));
}

export async function rollbackDepOverride(
  id: ManagedDepId,
  opts: { toPrevious?: boolean; expectedRevision?: string; signal?: AbortSignal } = {},
): Promise<DepsRollbackResponse> {
  const params = new URLSearchParams();
  if (opts.toPrevious) params.set('toPrevious', '1');
  if (opts.expectedRevision !== undefined) params.set('expectedRevision', opts.expectedRevision);
  const qs = params.size ? '?' + params.toString() : '';
  return answer<DepsRollbackResponse>(
    await request(`/api/p/deps/override/${encodeURIComponent(id)}${qs}`, { method: 'DELETE', signal: opts.signal }),
  );
}

export async function getDepsDoctor(signal?: AbortSignal): Promise<DependencyDoctorReport> {
  return answer<DependencyDoctorReport>(await request('/api/p/deps/doctor', { signal }));
}

const depsListeners = new Set<() => void>();

/** Subscribes to /ws `{ plugin: 'deps', data: { t: 'changed' } }` and /ws reconnect events. */
export function onDepsChanged(fn: () => void): () => void {
  const listener = () => fn();
  depsListeners.add(listener);
  return () => {
    depsListeners.delete(listener);
  };
}

export function notifyDepsChanged(): void {
  for (const fn of [...depsListeners]) if (depsListeners.has(fn)) fn();
}

const installReconnect = shareResident((own) => own(onReconnect(notifyDepsChanged)));

export const installMessages: ResidentInstaller = (plan) => {
  installReconnect(plan);
  registerCoreMessages(plan, 'deps', (_m, data) => {
    if (data && typeof data === 'object' && (data as { t?: unknown }).t === 'changed') notifyDepsChanged();
  });
};

export interface PriceRevision {
  sequence: number;
  verifiedAt: string;
  expiresAt: string;
  sha256: string;
  version: string;
  revision: string;
  signer: string;
}
export interface PricingStatus {
  unavailable?: { active: boolean; available: boolean };
  attemptedAt?: string;
  checkedAt?: string;
  failure?: string;
  automatic?: boolean;
  configured?: boolean;
  offline?: boolean;
  version: string;
  bundled: string;
  active?: PriceRevision;
  available?: PriceRevision;
  stale: boolean;
}

export async function pricingStatus(signal: AbortSignal) {
  const status = await answer<PricingStatus>(await request('/api/p/deps/pricing', { signal }));
  const digest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  if (
    !status ||
    (status.unavailable !== undefined &&
      (typeof status.unavailable?.active !== 'boolean' || typeof status.unavailable?.available !== 'boolean')) ||
    !digest(status.version) ||
    !digest(status.bundled) ||
    [status.active, status.available].some(
      (row) => row && (!digest(row.version) || !digest(row.revision) || !Number.isSafeInteger(row.sequence)),
    )
  )
    throw new ApiError('invalid_result');
  return status;
}
export async function stagePricing(raw: string, signature: string, signal: AbortSignal) {
  return answer<PriceRevision>(await request('/api/p/deps/pricing/import', { ...jsonInit('POST', { raw, signature }), signal }));
}
export async function applyPricing(revision: string, signal: AbortSignal) {
  return answer<{ version: string }>(await request('/api/p/deps/pricing/apply', { ...jsonInit('POST', { revision }), signal }));
}

export async function checkPricing(signal: AbortSignal) {
  return answer<PriceRevision>(await request('/api/p/deps/pricing/check', { method: 'POST', signal }));
}

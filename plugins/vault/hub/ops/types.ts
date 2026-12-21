import type { manifest } from '../../manifest.gen.ts';
type Context = PluginContext<typeof manifest>;
// Shared types, constants, errors, utilities and host contract for the vault
// hub operations (plugins/vault/hub/vault.ts).
import type { SerialQueue } from '../../../../backend/plugin-api/async.ts';
import type { PluginContext } from '../../../../backend/plugin-api/plugin.ts';
import type { Ctx } from '../../../../backend/plugin-api/http.ts';
import { MAX_VAULT_PROCESSES, type VaultProcess, type VaultRun } from '../../../../backend/plugin-api/agentproto.ts';
import type { Access, AccessLogOptions } from '../accesslog.ts';
import type { WorkerAccessLog } from '../accesslog-worker.ts';
import { unb64, unb64url } from '../crypto.ts';
import type { Desktop } from '../desktop.ts';
import type { Gate, Purpose } from '../gate.ts';
import type { Authenticator, Store, StoreOptions, Window } from '../store.ts';
import { verifyAssertion, type Assertion } from '../webauthn.ts';

export const MAX_NAMES = 64;
export const NOISY_EVERY = 60_000;
export const CHANGED_EVERY = 1000;
export const LOCK_CHECK_EVERY = 60_000;

/** The proof's purposes: biometric unlock ('session') and authenticator
 * enrollment ('register'). */
export const For = { Session: 'session', Register: 'register' } as const;

export interface VaultOptions {
  /** The desktop app's verify key of this launch (its hello); without one
   * no desktop proof or relay is taken. */
  verifyKey?: string;
  /** The vault's file; by default beside the settings file. */
  path?: string;
  /** Tests: the store's new derivation, the clocks, the limits that are
   * settings otherwise, and steps run inside the key's lock. */
  store?: StoreOptions;
  mono?: () => number;
  autoLockMs?: number;
  lockCheckMs?: number;
  noisyEveryMs?: number;
  changedEveryMs?: number;
  accessLog?: Partial<AccessLogOptions>;
  keyStep?: () => void | Promise<void>;
  /** Run inside the key's lock between an authenticator's write and its
   * unlock entry's. */
  addStep?: () => void | Promise<void>;
  /** Tests: wraps access-log recording (next runs the real recorder). */
  record?: (c: Ctx | null, event: string, rec: Omit<Access, 'id'>, next: () => Promise<boolean>) => Promise<boolean>;
}

/** A WebAuthn assertion (base64url) sent with registration or PRF unlock. */
export interface ProofBody {
  nonce?: string;
  mac?: string | null;
  credential?: string | null;
  clientDataJSON?: string | null;
  authenticatorData?: string | null;
  signature?: string | null;
}

export interface WorkspaceEnvResult {
  presets: string[];
  env: Record<string, string>;
  names: string[];
  missing: string[];
  locked: boolean;
  logFailed?: boolean;
  corrupt?: boolean;
}

/** An unlock as a page sends it in POST /unlock: the desktop app's entry
 * and relay, or a credential's PRF output with its assertion. */
export interface UnlockBody {
  nonce: string;
  id?: string | null;
  relay?: string | null;
  prf?: { credential?: string | null; output?: string | null } | null;
  assertion?: ProofBody | null;
}

export interface UnlockResult {
  id: string;
  kind: string;
  /** Why a wrap that opened was refused (its secret left the authenticator). */
  reason: string;
  /** Why the entry was removed (vault.unlock_removed). */
  removed: string;
  window: Window;
  err: unknown;
}

/** A proof that does not hold; a counter that did not grow is a copy of
 * the authenticator. */
export class ProofError extends Error {}
export class CounterError extends ProofError {}
export const proofError = () => new ProofError('the proof does not hold');

/** Internal host interface passed by Vault to its operation submodules. */
export interface VaultHost {
  readonly ctx: Context;
  readonly o: VaultOptions;
  readonly desktop: Desktop | undefined;
  readonly gate: Gate;
  readonly keyMu: SerialQueue;
  stopped(): boolean;
  now(): Date;
  open(): Store;
  accessLog(): WorkerAccessLog;
  passphraseDays(): number;
  runLimits(): VaultRun;
  changed(): void;
  audit(c: Ctx | null, event: string, fields: Record<string, unknown>): void;
  touch(): void;
  refuseProof(c: Ctx, e: unknown, p: Purpose): never;
  /** The active unlock generation, or null while locked. */
  unlockGeneration(): number | null;
  record(c: Ctx | null, event: string, rec: Omit<Access, 'id'>): Promise<boolean>;
  /** Registers a released secret value with SecretRedactor until vault lock/stop. */
  registerSecret?(value: string, tag?: string): void;
}

export const clip = (s: string | undefined, n: number) => (s && s.length > n ? s.slice(0, n) : (s ?? ''));
export const assertionOf = (p: ProofBody): Assertion => ({
  credential: unb64url(p.credential),
  clientDataJSON: unb64url(p.clientDataJSON),
  authenticatorData: unb64url(p.authenticatorData),
  signature: unb64url(p.signature),
});

/** The counter an assertion of authenticator a for challenge signed: one
 * that does not grow is a copy of the authenticator (those that do not
 * count always say 0). */
export async function assertionCount(a: Authenticator, pb: ProofBody, challenge: Buffer): Promise<number> {
  let count: number;
  try {
    count = await verifyAssertion(a.alg ?? 0, unb64(a.publicKey), assertionOf(pb), {
      challenge,
      origin: a.origin ?? '',
      rpId: a.rpId ?? '',
    });
  } catch {
    throw proofError();
  }
  const last = a.signCount ?? 0;
  if ((count !== 0 || last !== 0) && count <= last) throw new CounterError('the counter did not grow');
  return count;
}

/** The shorter of two auto-lock times, where 0 is never (the longest). */
export function shorter(a: number, b: number): number {
  if (a <= 0) return Math.max(b, 0);
  if (b <= 0) return a;
  return Math.min(a, b);
}

export const clipProcess = (ps: VaultProcess[]): VaultProcess[] =>
  ps.slice(0, MAX_VAULT_PROCESSES).map((x) => ({ pid: Number(x.pid) || 0, ...(x.name ? { name: clip(String(x.name), 64) } : {}) }));

/** An access's fields in the audit log: names, never values. */
export function accessFields(a: Access): Record<string, unknown> {
  const f: Record<string, unknown> = { tool: a.tool, names: a.names ?? null, result: a.result };
  for (const [k, v] of [
    ['machine', a.m],
    ['client', a.client],
    ['terminal', a.terminal],
    ['cwd', a.cwd],
    ['user_agent', a.userAgent],
  ] as const)
    if (v) f[k] = v;
  if (a.process?.length) f.process = a.process;
  return f;
}

/** p, or a failure after ms. */
export function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<never>((_, reject) => (t = setTimeout(() => reject(new Error('timed out')), ms)))]).finally(() =>
    clearTimeout(t),
  );
}

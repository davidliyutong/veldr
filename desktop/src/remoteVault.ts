// Remote vault user-presence proof & unlock router (PLAN.md §6.8):
//
//   - Local mode (`hubId === 'local'`): delegates to the built-in Hub's launch
//     verifier (stdio-hello random verifyKey + local `/api/p/vault/proof/:nonce`).
//   - Remote mode (`hubId !== 'local'`): derives the session's `verifyKey` from
//     the active Noise IK hublink handshake hash (`deriveSessionVerifyKey`),
//     fetches `/api/p/vault/proof/:nonce` over THAT remote hublink session, and
//     signs proofs / seals relays strictly under that session's verify key.
//   - Reconnecting a remote Hub yields a fresh Noise handshake hash and thus a
//     fresh verify key; stale verifiers are immediately discarded.
//   - Never falls back to the local built-in Hub's verifyKey for a remote window.
import { deriveSessionVerifyKey } from '../../backend/shared/proto/hublink/index';
import { defaultRedactor } from '../../web/src/lib/redact';
import { APP_ORIGIN } from './origin';
import { sendHublinkRequest, type RemoteSessionProvider } from './remoteRouter';
import { verifier, type Verifier, type VerifyDeps } from './verify';

export type SharedVerifyDeps = Omit<VerifyDeps, 'purpose'>;

export interface RemoteVaultRouterOptions {
  /** Local built-in Hub verifier (stdio-hello verifyKey). */
  readonly localVerifier: () => Verifier | undefined;
  readonly sessions: RemoteSessionProvider;
  /** Shared OS biometric / Secure Enclave / Windows Hello / unlockStore deps. */
  readonly baseDeps: SharedVerifyDeps;
  readonly purposeTimeoutMs?: number;
}

interface CachedRemoteVerifier {
  readonly verifyKey: string;
  readonly verifier: Verifier;
  readonly unregisterSecret: () => void;
}

/** Routes vault biometric proof / unlock / enroll IPC calls to either the local
 * launch verifier or a per-session Noise-derived remote verifier. */
export class RemoteVaultRouter {
  private readonly cache = new Map<string, CachedRemoteVerifier>();
  private readonly purposeTimeoutMs: number;

  constructor(private readonly opts: RemoteVaultRouterOptions) {
    this.purposeTimeoutMs = opts.purposeTimeoutMs ?? 5_000;
  }

  /** Returns the active `Verifier` for `hubId`, or `undefined` when unavailable. */
  verifierFor(hubId: string): Verifier | undefined {
    if (hubId === 'local') {
      return this.opts.localVerifier();
    }
    const snap = this.opts.sessions.snapshot(hubId);
    const session = snap.session;
    if (snap.state !== 'connected' || !session || !session.encrypted || !session.handshakeHash) {
      this.invalidate(hubId);
      return undefined;
    }
    const derivedKey = deriveSessionVerifyKey(session.handshakeHash);
    if (session.verifyKey && session.verifyKey !== derivedKey) {
      this.invalidate(hubId);
      return undefined;
    }
    const existing = this.cache.get(hubId);
    if (existing && existing.verifyKey === derivedKey) {
      return existing.verifier;
    }
    existing?.unregisterSecret();
    const unregisterSecret = defaultRedactor.register(derivedKey, `remote-verify-${hubId}`);
    const v = verifier(derivedKey, {
      ...this.opts.baseDeps,
      purpose: async (nonce: string) => {
        const cur = this.opts.sessions.snapshot(hubId);
        if (cur.state !== 'connected' || cur.session !== session) return undefined;
        const url = new URL(`/api/p/vault/proof/${encodeURIComponent(nonce)}`, APP_ORIGIN).href;
        const res = await sendHublinkRequest(
          session,
          new Request(url, { method: 'GET', signal: AbortSignal.timeout(this.purposeTimeoutMs) }),
        );
        return res.ok ? await res.json() : undefined;
      },
    });
    this.cache.set(hubId, { verifyKey: derivedKey, verifier: v, unregisterSecret });
    return v;
  }

  /** Evicts any cached verifier for `hubId` (called on disconnect, revoke, or removal). */
  invalidate(hubId: string): void {
    const existing = this.cache.get(hubId);
    if (existing) {
      existing.unregisterSecret();
      this.cache.delete(hubId);
    }
  }

  async available(hubId: string): Promise<'touchid' | 'hello' | null> {
    const v = this.verifierFor(hubId);
    return v ? await v.available() : null;
  }

  async prove(hubId: string, nonce: unknown): Promise<string | null> {
    const v = this.verifierFor(hubId);
    return v ? await v.prove(nonce) : null;
  }

  async canUnlock(hubId: string): Promise<boolean> {
    const v = this.verifierFor(hubId);
    return v ? await v.canUnlock() : false;
  }

  async unlock(hubId: string, nonce: unknown): Promise<Awaited<ReturnType<Verifier['unlock']>>> {
    const v = this.verifierFor(hubId);
    return v ? await v.unlock(nonce) : null;
  }

  async enroll(hubId: string, nonce: unknown): Promise<Awaited<ReturnType<Verifier['enroll']>>> {
    const v = this.verifierFor(hubId);
    return v ? await v.enroll(nonce) : null;
  }
}

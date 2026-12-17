// A price publication is a separate signed document. Older dependency
// manifests can discard unknown fields, including a price update.
import { z } from '../../../backend/shared/vendor/zod.ts';
import { MAX_MANIFEST_BYTES, MAX_SIG_BYTES, verifySignedJson, type ManifestPublicKey } from '../../../backend/shared/artifacts/manifest.ts';
import { Fail } from '../../../backend/shared/lib/fail.ts';
import { createPricing, PRICING_RULES } from './index.ts';

export const publication = z.strictObject({
  raw: z.string().min(1).max(MAX_MANIFEST_BYTES),
  signature: z.string().min(1).max(MAX_SIG_BYTES),
});
export type Publication = z.output<typeof publication>;
const header = z.strictObject({
  format: z.literal('pricing.v1'),
  currency: z.literal('USD'),
  unit: z.literal('million-tokens'),
  minRules: z.int().positive(),
  maxRules: z.int().positive(),
  sequence: z.int().positive(),
  verifiedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  providers: z.unknown(),
});

// The signed envelope has its own revision. A later verification of
// identical rates must not invalidate already computed usage reports.
export function verifyPricing(input: Publication, keys: readonly ManifestPublicKey[], now: number) {
  const verified = verifySignedJson(input.raw, input.signature, keys);
  if (!verified.ok) throw new Fail(verified.code, 400);
  const parsed = header.safeParse(verified.parsed);
  if (!parsed.success) throw new Fail('manifest_invalid_schema', 400);
  const { providers, verifiedAt, expiresAt, minRules, maxRules, sequence, sha256 } = parsed.data;
  if (
    minRules > PRICING_RULES ||
    maxRules < PRICING_RULES ||
    !Number.isFinite(now) ||
    Date.parse(verifiedAt) > now ||
    Date.parse(verifiedAt) >= Date.parse(expiresAt)
  )
    throw new Fail('manifest_invalid_schema', 400);
  let snapshot;
  try {
    snapshot = createPricing(providers);
  } catch {
    throw new Fail('manifest_invalid_schema', 400);
  }
  if (snapshot.digest !== sha256) throw new Fail('manifest_invalid_schema', 400);
  const info = Object.freeze({
    sequence,
    verifiedAt,
    expiresAt,
    sha256,
    version: snapshot.version,
    revision: verified.rawSha256,
    signer: verified.keyId,
  });
  return Object.freeze({ info, snapshot, publication: Object.freeze({ ...input }) });
}
export type VerifiedPricing = ReturnType<typeof verifyPricing>;
export type PublicationInfo = VerifiedPricing['info'];

// Prepare the reviewed repository snapshot for a separate signing process.
// No candidate URL, input path, arbitrary key or signing credentials here.
import { parseArgs } from 'node:util';
import { z } from '../../../backend/shared/vendor/zod.ts';
import { MAX_MANIFEST_BYTES } from '../../../backend/shared/artifacts/manifest.ts';
import { bundledPricing, PRICING_RULES } from '../shared/index.ts';

export function prepare(sequence: number, verifiedAt: string, expiresAt: string, now: number) {
  const time = z.iso.datetime();
  if (
    !Number.isSafeInteger(sequence) ||
    sequence < 1 ||
    !Number.isFinite(now) ||
    !time.safeParse(verifiedAt).success ||
    !time.safeParse(expiresAt).success ||
    Date.parse(verifiedAt) > now ||
    Date.parse(expiresAt) <= now
  )
    throw new Error('invalid sequence or verification period');
  const raw =
    JSON.stringify({
      format: 'pricing.v1',
      currency: 'USD',
      unit: 'million-tokens',
      minRules: PRICING_RULES,
      maxRules: PRICING_RULES,
      sequence,
      verifiedAt,
      expiresAt,
      sha256: bundledPricing.digest,
      providers: bundledPricing.providers,
    }) + '\n';
  if (Buffer.byteLength(raw) > MAX_MANIFEST_BYTES) throw new Error('price publication is too large');
  return raw;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { sequence: { type: 'string' }, 'verified-at': { type: 'string' }, 'expires-at': { type: 'string' } },
  });
  try {
    process.stdout.write(prepare(Number(values.sequence), values['verified-at'] ?? '', values['expires-at'] ?? '', Date.now()));
  } catch {
    console.error('Provide a positive --sequence and UTC --verified-at and --expires-at timestamps spanning the current time.');
    process.exitCode = 2;
  }
}

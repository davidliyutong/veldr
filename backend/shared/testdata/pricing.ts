import { generateKeyPairSync, sign } from 'node:crypto';
import { bundledPricing, createPricing, PRICING_RULES } from '../../../plugins/pricing/shared/index.ts';
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const keys = [{ id: 'fixture', pem: publicKey.export({ format: 'pem', type: 'spki' }).toString() }];
const start = Date.UTC(2026, 11, 1);
const expiry = start + 3600000;
function signed(doc: unknown) {
  const raw = JSON.stringify(doc);
  return { raw, signature: sign(null, Buffer.from(raw), privateKey).toString('base64') };
}
function price(sequence: number, input = 9, extra: Record<string, unknown> = {}) {
  const providers = structuredClone(bundledPricing.providers);
  providers.codex['gpt-5.99'] = {
    aliases: ['gpt-10', 'gpt-6.99'],
    source: 'https://example.org/evidence',
    tiers: [{ inputMax: null, input, output: 9, cached: 0 }],
  };
  return signed({
    format: 'pricing.v1',
    unit: 'million-tokens',
    currency: 'USD',
    sequence,
    minRules: PRICING_RULES,
    maxRules: PRICING_RULES,
    verifiedAt: new Date(start).toISOString(),
    expiresAt: new Date(expiry).toISOString(),
    sha256: createPricing(providers).digest,
    providers,
    ...extra,
  });
}

export { keys, start, expiry, price };

// Summarize authorized observations already fetched for Settings and Usage.
// Never retain a machine, model, file, price, token count or provider name.
import { useAccess } from '../platform/access';

const digest = (s?: string) => (typeof s === 'string' && /^[0-9a-f]{64}$/.test(s) ? s.slice(0, 12) : null);
function timestamp(s?: string) {
  if (typeof s !== 'string' || s.length > 36 || !Number.isFinite(Date.parse(s))) return null;
  return new Date(s).toISOString();
}
type Revision = { verifiedAt: string; version: string };
type Status = { version: string; active?: Revision; available?: Revision; attemptedAt?: string; checkedAt?: string };
type Costs = {
  priceVersion?: string;
  machines: Record<string, { priceVersion?: string; prefixConflicts?: number; unpriced?: string[]; disabled?: boolean; error?: string }>;
};

function statusSummary(s: Status) {
  return {
    sourceVerifiedAt: timestamp(s.available?.verifiedAt ?? s.active?.verifiedAt),
    attemptedAt: timestamp(s.attemptedAt),
    checkedAt: timestamp(s.checkedAt),
    available: digest(s.available?.version),
    active: digest(s.version),
  };
}
function costSummary(s: Costs) {
  const nodes: {
    version: string | null;
    state: 'missing' | 'different' | 'matched' | 'unavailable';
    unpriced: number;
    ambiguous: number | null;
  }[] = [];
  const machines = Object.values(s.machines ?? {});
  const expected = digest(s.priceVersion);
  for (const machine of machines.slice(0, 128)) {
    const version = digest(machine?.priceVersion);
    const state =
      !machine || machine.error || machine.disabled
        ? 'unavailable'
        : !version || !expected
          ? 'missing'
          : machine.priceVersion === s.priceVersion
            ? 'matched'
            : 'different';
    const unpriced = Array.isArray(machine?.unpriced) ? machine.unpriced.length : 0;
    const n = machine?.prefixConflicts;
    const ambiguous = state === 'matched' && typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= unpriced ? n : null;
    nodes.push({ version, state, unpriced, ambiguous });
  }
  const complete = nodes.length > 0 && nodes.length === machines.length && nodes.every((n) => n.ambiguous !== null);
  return {
    expected,
    nodes,
    omitted: machines.length - nodes.length,
    ambiguous: complete ? nodes.reduce((sum, n) => sum + n.ambiguous!, 0) : null,
  };
}

export function pricingObserver() {
  let status: ReturnType<typeof statusSummary> | undefined;
  let costs: ReturnType<typeof costSummary> | undefined;
  let epoch = 0;
  return {
    clear() {
      epoch++;
      status = undefined;
      costs = undefined;
    },
    capture() {
      const generation = epoch;
      return {
        status(value: Status) {
          if (generation === epoch) status = statusSummary(value);
        },
        costs(value: Costs) {
          if (generation === epoch) costs = costSummary(value);
        },
      };
    },
    snapshot() {
      return structuredClone({ status: status ?? null, costs: costs ?? null });
    },
  };
}
export const pricingEvidence = pricingObserver();
useAccess.subscribe(pricingEvidence.clear);

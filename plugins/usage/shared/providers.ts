// The AI usage feature's providers, derived from the kinds of coding agents
// (shared/agents/kinds.ts: usageProvider, usageLimits, transcript) and the
// providers that are no agent's: what both the hub (settings.ts, hub.ts)
// and the machines (machine/env.ts, machine/session.ts) list. A provider's
// reader is the machine side's (machine/limits.ts READERS, machine/scan.ts,
// machine/session.ts); one without a reader is listed and reads nothing.
import { all } from '../../../backend/shared/contracts/agents.ts';

/** Providers that are no coding agent's: DeepSeek's API balance. */
export const OTHER_PROVIDERS: readonly string[] = Object.freeze(['deepseek']);

const agents = all().filter((k) => k.usageProvider);

/** The providers whose subscriptions' rate limits are read (a kind's
 * usageLimits), in the order of the kinds: the status bar's choices. */
export const LIMITS_PROVIDERS: readonly string[] = Object.freeze(agents.filter((k) => k.usageLimits).map((k) => k.usageProvider!));

/** The providers, in the order the UIs list them: the agents' whose rate
 * limits are read, those that are no agent's, then the agents' with spend
 * only (OpenCode, a client of many providers without a quota of its own). */
export const PROVIDERS: readonly string[] = Object.freeze([
  ...LIMITS_PROVIDERS,
  ...OTHER_PROVIDERS,
  ...agents.filter((k) => !k.usageLimits).map((k) => k.usageProvider!),
]);

/** The providers whose sessions can be priced: the agents' whose
 * transcripts are read (a kind's transcript). */
export const SESSION_PROVIDERS: ReadonlySet<string> = new Set(agents.filter((k) => k.transcript).map((k) => k.usageProvider!));

// How a one-shot run of an agent's CLI fails (claude/oneshot.ts,
// codex/oneshot.ts, acp/oneshot.ts, run for the AI assistant): a code the
// UI translates, chosen only from what the CLI or its SDK states in its
// structured data (an error's kind, an HTTP status, a JSON-RPC code), and
// what the agent said as the failure's detail, which the UI shows as it is
// after the code's text. A failure whose kind the data does not state is
// provider_error: its text (a usage limit worded as the agent words it,
// with its reset time) still reaches the user. The text is never matched.
import { Fail } from '../../../backend/shared/lib/fail.ts';

/** The codes a one-shot run fails with when the agent itself failed. */
export const OneshotCode = {
  /** The account's rate or usage limit was reached; it comes back later. */
  RateLimited: 'rate_limited',
  /** The account is out of credit or billing refused the request. */
  QuotaExceeded: 'quota_exceeded',
  /** The agent is not signed in, or its sign-in was refused. */
  AuthRequired: 'auth_required',
  /** Anything else the agent failed with. */
  ProviderError: 'provider_error',
} as const;
export type OneshotCode = (typeof OneshotCode)[keyof typeof OneshotCode];

/** The failure of a run of agent (its name, for the log) with code: what
 * the agent said (its own text, the detail), else why for the log. */
export function oneshotFail(code: OneshotCode, agent: string, said: string, why = 'failed'): Fail {
  const message = `${agent}: ${said || why}`;
  const o = { detail: said };
  switch (code) {
    case OneshotCode.RateLimited:
      return new Fail(OneshotCode.RateLimited, 429, message, o);
    case OneshotCode.QuotaExceeded:
      return new Fail(OneshotCode.QuotaExceeded, 502, message, o);
    case OneshotCode.AuthRequired:
      return new Fail(OneshotCode.AuthRequired, 503, message, o);
    case OneshotCode.ProviderError:
      return new Fail(OneshotCode.ProviderError, 502, message, o);
  }
}

/** The most of an agent's standard error said of a run it ended early. */
const MAX_STDERR_SAID = 300;

/** The end of what an agent that ended early wrote to its standard error
 * (agentproc.ts AgentProcess.stderr): its last words are why. */
export function stderrSaid(stderr: string): string {
  const s = stderr.trim();
  return s.length > MAX_STDERR_SAID ? '…' + s.slice(s.length - MAX_STDERR_SAID + 1) : s;
}

/** The code an HTTP status the agent reports for its model's endpoint
 * states, if it states one. */
export function httpStatusCode(status: number | null | undefined): OneshotCode | undefined {
  switch (status) {
    case 401:
      return OneshotCode.AuthRequired;
    case 402:
      return OneshotCode.QuotaExceeded;
    case 429:
      return OneshotCode.RateLimited;
  }
  return undefined;
}

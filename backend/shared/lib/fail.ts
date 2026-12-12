// The one way a request fails: throw a Fail. The hub's router answers it
// as {error: code, message, detail?} with its status and audits the code;
// a machine's agent answers it as a refused reply with the code
// ({ok: false, code, error, detail?}). Handlers do not write error
// responses themselves. The code is what the UI reads (it shows translated
// text for it); the message is for logs and developers. The detail is what
// a program or service outside the hub said about the failure (a provider
// or an agent's CLI, git, ssh, the system, a database engine): the UI
// shows it as it is after the code's text, since no translation can say
// it (a usage limit's wording and reset time, git's refusal). It is never
// the hub's own prose.
import { defaultRedactor } from './redact.ts';

/** The header that carries a failure's code where the answer's body is
 * the message as plain text (a file or a download opened in a browser tab:
 * features/files/hub.ts plainErrors). */
export const ERROR_CODE_HEADER = 'X-Error-Code';

/** A failure's answer. */
export type FailBody = {
  error: string;
  message: string;
  detail?: string;
};

export interface FailOptions {
  /** What a program or service outside the hub said (Fail.detail). */
  detail?: string;
}

export class Fail extends Error {
  readonly code: string;
  readonly status: number;
  /** What a program or service outside the hub said, verbatim but cleaned
   * of control characters and secrets (shared/lib/redact.ts) and bounded;
   * undefined when it said nothing. */
  readonly detail?: string;

  constructor(code: string, status = 400, message = code, o: FailOptions = {}) {
    super(defaultRedactor.redactText(message));
    this.code = code;
    this.status = status;
    const detail = o.detail === undefined ? '' : defaultRedactor.redactLine(o.detail);
    if (detail) this.detail = detail;
  }

  /** The answer's body. */
  body(): FailBody {
    return this.detail ? { error: this.code, message: this.message, detail: this.detail } : { error: this.code, message: this.message };
  }
}

/** The Fail an error answers as: a Fail as it is; anything else is the
 * server's failure (500 failed), its message kept for the log. */
export function failOf(err: unknown): Fail {
  if (err instanceof Fail) return err;
  return new Fail('failed', 500, err instanceof Error ? err.message : String(err));
}

/** A failed request: the code the hub or the machine gave (or a ClientCode,
 * or http_NNN for an answer without one), its message for the log, the
 * HTTP status (0 when there was no answer), and what a program outside the
 * hub said about it (detail). */
export class ApiError extends Error {
  /** What a program or service outside the hub said (the answer's detail:
   * backend/shared/lib/fail.ts Fail.detail), shown as it is after the
   * code's text; undefined when nothing was said. */
  detail?: string;

  readonly code: string;
  readonly status: number;

  constructor(code: string, message = code, status = 0, detail?: string) {
    super(message);
    this.code = code;
    this.status = status;
    this.name = 'ApiError';
    if (detail) this.detail = detail;
  }
}

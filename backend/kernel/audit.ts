// The audit log (--audit-log): one JSON object per line for each
// security-relevant event (SECURITY.md), with who did it as far as the
// hub can tell: the connection's address, the proxy's X-Forwarded-For and
// the user an authenticating proxy names in the single configured
// --user-header.

/** Who a request or channel comes from. */
export interface Who {
  remote?: string;
  forwardedFor?: string;
  user?: string;
}

/** RFC 9110 HTTP field-name token. */
const HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Whether name is a valid HTTP header field name for --user-header. */
export function validUserHeader(name: string): boolean {
  return HEADER_TOKEN_RE.test(name);
}

/** Who sent a request with these headers over a connection from remote.
 * Reads the authenticated user strictly from the single configured
 * userHeader (--user-header); never falls back to a priority list of
 * unconfigured headers, so spoofed client headers are ignored. */
export function whoOf(headers: Headers, remote: string | undefined, userHeader = ''): Who {
  const who: Who = {};
  if (remote) who.remote = remote;
  const fwd = headers.get('X-Forwarded-For')?.trim();
  if (fwd) who.forwardedFor = fwd;
  const header = userHeader.trim();
  if (header && validUserHeader(header)) {
    const v = headers.get(header)?.trim();
    if (v && !/[\u0000-\u001f\u007f]/.test(v)) who.user = v;
  }
  return who;
}

export type AuditFields = Record<string, unknown>;

/** Records events; the default records nothing. */
export interface Audit {
  log(who: Who | null, event: string, fields?: AuditFields): void;
}

export const noAudit: Audit = { log() {} };

/** An audit log that writes lines with write (an append-only file's). The
 * members are sorted, as the Go hub wrote them. */
export function auditLog(write: (line: string) => void, now: () => Date = () => new Date()): Audit {
  return {
    log(who, event, fields = {}) {
      const rec: AuditFields = { time: now().toISOString(), event };
      if (who?.remote) rec.remote = who.remote;
      if (who?.forwardedFor) rec.forwarded_for = who.forwardedFor;
      if (who?.user) rec.user = who.user;
      Object.assign(rec, fields);
      const sorted = Object.fromEntries(Object.entries(rec).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
      write(JSON.stringify(sorted) + '\n');
    },
  };
}

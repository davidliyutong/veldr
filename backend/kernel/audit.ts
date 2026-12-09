// The audit log (--audit-log): one JSON object per line for each
// security-relevant event (SECURITY.md), with who did it from the
// authenticated transport (Peer.remote, Peer.user from paired hublink
// devices; never from untrusted HTTP proxy headers).

/** Who a request or channel comes from. */
export interface Who {
  remote?: string;
  user?: string;
}

/** Builds Who strictly from authenticated transport metadata (never reads
 * HTTP headers such as X-Forwarded-For or Remote-User). */
export function whoOf(remote?: string, user?: string): Who {
  const who: Who = {};
  if (remote) who.remote = remote;
  if (user) who.user = user;
  return who;
}

export type AuditFields = Record<string, unknown>;

/** Records events; the default records nothing. */
export interface Audit {
  log(who: Who | null, event: string, fields?: AuditFields): void;
}

export const noAudit: Audit = { log() {} };

/** An audit log that writes lines with write (an append-only file's):
 * time, event, remote and user first, then the event's fields. */
export function auditLog(write: (line: string) => void, now: () => Date = () => new Date()): Audit {
  return {
    log(who, event, fields = {}) {
      const rec: AuditFields = { time: now().toISOString(), event };
      if (who?.remote) rec.remote = who.remote;
      if (who?.user) rec.user = who.user;
      Object.assign(rec, fields);
      write(JSON.stringify(rec) + '\n');
    },
  };
}

// Bounded in-memory diagnostic ring buffer for the hub (backend half).
// Every message and detail is scrubbed by SecretRedactor on ingest, and both
// entry count (default 2,000) and total UTF-8 byte size (default 4 MiB) are
// strictly bounded so bursty error storms never grow heap unboundedly.
import type { Logger } from '#shared/lib/log.ts';
import { defaultRedactor, type Redactor } from '#shared/lib/redact.ts';
import type { Audit, AuditFields, Who } from '../audit.ts';

export type DiagnosticSource = 'hub' | 'machine' | 'feature' | 'audit' | 'shell' | 'ui';
export type DiagnosticLevel = 'info' | 'warn' | 'error';

export interface DiagnosticEntry {
  readonly seq: number;
  readonly at: string; // RFC3339
  readonly source: DiagnosticSource;
  readonly channel: string;
  readonly level: DiagnosticLevel;
  readonly machineId?: string;
  readonly pluginId?: string;
  readonly code?: string;
  readonly message: string;
  readonly detail?: string;
}

export interface DiagnosticRecordInput {
  readonly at?: string;
  readonly source: DiagnosticSource;
  readonly channel: string;
  readonly level: DiagnosticLevel;
  readonly machineId?: string;
  readonly pluginId?: string;
  readonly code?: string;
  readonly message: string;
  readonly detail?: string;
}

export interface DiagnosticQuery {
  readonly channel?: string;
  readonly level?: DiagnosticLevel | readonly DiagnosticLevel[];
  readonly since?: number;
  readonly limit?: number;
  readonly q?: string;
  readonly filter?: (entry: DiagnosticEntry) => boolean;
}

export interface DiagnosticQueryResult {
  readonly entries: DiagnosticEntry[];
  readonly channels: string[];
  readonly nextSeq: number;
}

export interface DiagnosticHubOptions {
  /** Maximum number of entries retained (default 2,000). */
  readonly maxEntries?: number;
  /** Maximum total UTF-8 bytes retained across stored entries (default 4 MiB). */
  readonly maxBytes?: number;
  /** Maximum UTF-8 bytes per single entry message (default 4 KiB). */
  readonly maxMessageBytes?: number;
  /** Maximum UTF-8 bytes per single entry detail (default 16 KiB). */
  readonly maxDetailBytes?: number;
  readonly redactor?: Redactor;
  readonly now?: () => Date;
}

export const DEFAULT_MAX_DIAGNOSTIC_ENTRIES = 2_000;
export const DEFAULT_MAX_DIAGNOSTIC_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_MESSAGE_BYTES = 4 * 1024;
const DEFAULT_MAX_DETAIL_BYTES = 16 * 1024;

interface StoredEntry {
  readonly entry: DiagnosticEntry;
  readonly bytes: number;
}

const ERROR_HINT =
  /\b(error|failed|fatal|panic|enospc|erofs|eacces|eperm|sqlite_full|sqlite_corrupt|crashed|refused|denied|corrupt|exception|unhandled)\b/i;
const WARN_HINT =
  /\b(warn|warning|retry|retrying|fallback|fell back|slow retry|stale|lost|timeout|timed out|degraded|ignoring|did not end|did not disconnect)\b/i;

/** Infers a diagnostic severity level from a plain log line. */
export function inferLogLevel(line: string): DiagnosticLevel {
  if (ERROR_HINT.test(line)) return 'error';
  if (WARN_HINT.test(line)) return 'warn';
  return 'info';
}

function estimateBytes(e: DiagnosticEntry): number {
  let bytes = 96; // fixed overhead for seq, at, source, level, keys
  bytes += Buffer.byteLength(e.channel, 'utf8');
  bytes += Buffer.byteLength(e.message, 'utf8');
  if (e.detail) bytes += Buffer.byteLength(e.detail, 'utf8');
  if (e.machineId) bytes += Buffer.byteLength(e.machineId, 'utf8');
  if (e.pluginId) bytes += Buffer.byteLength(e.pluginId, 'utf8');
  if (e.code) bytes += Buffer.byteLength(e.code, 'utf8');
  return bytes;
}

/** Formats an audit event into a compact redacted summary without raw secret values. */
function formatAuditSummary(who: Who | null, event: string, fields?: AuditFields): string {
  const parts: string[] = [event];
  if (who?.user) parts.push(`user=${who.user}`);
  if (who?.remote) parts.push(`remote=${who.remote}`);
  if (fields) {
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined || v === null) continue;
      if (/secret|password|token|key|passphrase|cookie|credential/i.test(k)) {
        parts.push(`${k}=[key]`);
        continue;
      }
      const s = typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v);
      parts.push(`${k}=${s}`);
    }
  }
  return parts.join(' ');
}

export class DiagnosticHub {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly maxMessageBytes: number;
  private readonly maxDetailBytes: number;
  private readonly redactor: Redactor;
  private readonly now: () => Date;
  private readonly ring: StoredEntry[] = [];
  private readonly listeners = new Set<(entry: DiagnosticEntry) => void>();
  private totalBytes = 0;
  private seq = 0;

  constructor(opts: DiagnosticHubOptions = {}) {
    this.maxEntries = Math.max(1, opts.maxEntries ?? DEFAULT_MAX_DIAGNOSTIC_ENTRIES);
    this.maxBytes = Math.max(1024, opts.maxBytes ?? DEFAULT_MAX_DIAGNOSTIC_BYTES);
    this.maxMessageBytes = Math.max(256, opts.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES);
    this.maxDetailBytes = Math.max(256, opts.maxDetailBytes ?? DEFAULT_MAX_DETAIL_BYTES);
    this.redactor = opts.redactor ?? defaultRedactor;
    this.now = opts.now ?? (() => new Date());
  }

  /** Total number of entries currently stored. */
  get size(): number {
    return this.ring.length;
  }

  /** Total estimated UTF-8 bytes currently stored in the ring. */
  get bytes(): number {
    return this.totalBytes;
  }

  /** Latest assigned monotonic sequence number. */
  get currentSeq(): number {
    return this.seq;
  }

  /** Records a new entry after scrubbing message and detail via SecretRedactor. */
  record(input: DiagnosticRecordInput): DiagnosticEntry {
    const message = this.redactor.redactText(input.message, { maxBytes: this.maxMessageBytes });
    const detail =
      input.detail !== undefined && input.detail !== ''
        ? this.redactor.redactText(input.detail, { maxBytes: this.maxDetailBytes })
        : undefined;
    // These two fields determine read access. Never turn a redacted or
    // shortened machine ID into another machine's log.
    const field = (s: string) => this.redactor.redactText(s, { maxBytes: 256 }).replace(/[\r\n]/g, ' ');
    const channel = field(input.channel);
    const machineId = input.machineId ? field(input.machineId) : undefined;
    const changed =
      channel !== input.channel ||
      machineId !== (input.machineId || undefined) ||
      (channel.startsWith('machine:') && machineId !== undefined && channel.slice(8) !== machineId);
    const entry: DiagnosticEntry = {
      seq: ++this.seq,
      at: input.at ? field(input.at) : this.now().toISOString(),
      source: input.source,
      channel: changed ? 'hub' : channel,
      level: input.level,
      ...(!changed && machineId ? { machineId } : {}),
      ...(input.pluginId ? { pluginId: field(input.pluginId) } : {}),
      ...(input.code ? { code: field(input.code) } : {}),
      message,
      ...(detail ? { detail } : {}),
    };
    const bytes = estimateBytes(entry);
    this.ring.push({ entry, bytes });
    this.totalBytes += bytes;
    while (this.ring.length > this.maxEntries || (this.ring.length > 1 && this.totalBytes > this.maxBytes)) {
      const dropped = this.ring.shift()!;
      this.totalBytes -= dropped.bytes;
    }
    for (const fn of this.listeners) {
      try {
        fn(entry);
      } catch {
        // never let a subscriber break diagnostic ingestion
      }
    }
    return entry;
  }

  /** Subscribes to newly recorded entries; returns an unsubscribe callback. */
  subscribe(fn: (entry: DiagnosticEntry) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Clears all retained entries while preserving the monotonic seq counter. */
  clear(): void {
    this.ring.length = 0;
    this.totalBytes = 0;
  }

  query(opts: DiagnosticQuery = {}): DiagnosticQueryResult {
    const filter = opts.filter ?? (() => true);
    const since = typeof opts.since === 'number' && Number.isFinite(opts.since) ? Math.max(0, Math.trunc(opts.since)) : 0;
    const limit = Math.max(1, Math.min(opts.limit ?? 500, this.maxEntries));
    const channel = opts.channel && opts.channel !== 'all' ? opts.channel : undefined;
    const levels = opts.level === undefined ? undefined : new Set<DiagnosticLevel>(Array.isArray(opts.level) ? opts.level : [opts.level]);
    const q = opts.q ? opts.q.trim().toLowerCase() : '';

    const channelSet = new Set<string>();
    const matched: DiagnosticEntry[] = [];

    for (const item of this.ring) {
      const e = item.entry;
      if (!filter(e)) continue;
      channelSet.add(e.channel);
      if (e.seq <= since) continue;
      if (channel && e.channel !== channel) continue;
      if (levels && !levels.has(e.level)) continue;
      if (q) {
        const hay = `${e.channel}\n${e.code ?? ''}\n${e.message}\n${e.detail ?? ''}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      matched.push(e);
    }

    const entries = matched.length > limit ? matched.slice(matched.length - limit) : matched;
    return {
      entries,
      channels: [...channelSet].sort(),
      nextSeq: this.seq,
    };
  }

  /** Zero-change adapter compatible with existing Logger callbacks: forwards the
   * line to downstream (if given) and records a redacted entry in the ring. */
  asLogger(channel: string, meta: { source: DiagnosticSource; machineId?: string; pluginId?: string }, downstream?: Logger): Logger {
    return (line: string) => {
      downstream?.(line);
      if (!line) return;
      this.record({
        source: meta.source,
        channel,
        level: inferLogLevel(line),
        ...(meta.machineId ? { machineId: meta.machineId } : {}),
        ...(meta.pluginId ? { pluginId: meta.pluginId } : {}),
        message: line,
      });
    };
  }

  wrapAudit(audit: Audit): Audit {
    return {
      log: (who, event, fields) => {
        audit.log(who, event, fields);
        const level: DiagnosticLevel =
          event.startsWith('denied.') || (fields && 'error' in fields && Boolean(fields.error)) ? 'warn' : 'info';
        const machineId = typeof fields?.machine === 'string' && fields.machine ? fields.machine : undefined;
        this.record({
          source: 'audit',
          channel: 'audit',
          level,
          ...(machineId ? { machineId } : {}),
          code: event,
          message: formatAuditSummary(who, event, fields),
        });
      },
    };
  }
}

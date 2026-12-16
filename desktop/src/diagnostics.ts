// Bounded in-memory diagnostic ring buffer for the Electron desktop shell.
// Scrubbed on ingest through @workspace/redaction (shared spec/redaction.json)
// and exposed over HOST_ENDPOINTS so the Output panel can surface hub stderr,
// hublink dial errors, forward errors, and renderer crashes even when the local
// or remote hub is offline or crash-looping.
import {
  CONTRACT_LIMITS,
  partitionEvidence,
  type PartitionEvidence,
  type ShellDiagnosticEntry,
  type ShellDiagnosticLevel,
} from '@workspace/desktop-contract';
import { defaultRedactor, type Redactor } from '@workspace/redaction';

export const DEFAULT_SHELL_MAX_ENTRIES = 1_000;
export const DEFAULT_SHELL_MAX_BYTES = 2 * 1024 * 1024;

export interface ShellDiagnosticsOptions {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly redactor?: Redactor;
  readonly now?: () => Date;
  readonly tick?: () => number;
}

export interface ShellDiagnosticInput {
  readonly channel: string;
  readonly level: ShellDiagnosticLevel;
  readonly code?: string;
  readonly message: string;
  readonly detail?: string;
  readonly partition?: PartitionEvidence;
}

interface StoredShellEntry {
  readonly entry: ShellDiagnosticEntry;
  readonly bytes: number;
}

const ERROR_HINT = /\b(error|failed|fatal|panic|enospc|erofs|eacces|crashed|killed|oom|refused|denied|exception|unhandled)\b/i;
const WARN_HINT = /\b(warn|warning|retry|retrying|fallback|disconnect|timeout|timed out|revoked|gone|did-fail-load)\b/i;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/g;

export function inferShellLogLevel(line: string, fallback: ShellDiagnosticLevel = 'info'): ShellDiagnosticLevel {
  if (ERROR_HINT.test(line)) return 'error';
  if (WARN_HINT.test(line)) return 'warn';
  return fallback;
}

function estimateBytes(e: ShellDiagnosticEntry): number {
  let bytes = 128 + (e.partition ? 128 : 0);
  bytes += Buffer.byteLength(e.channel, 'utf8');
  bytes += Buffer.byteLength(e.message, 'utf8');
  if (e.code) bytes += Buffer.byteLength(e.code, 'utf8');
  if (e.detail) bytes += Buffer.byteLength(e.detail, 'utf8');
  return bytes;
}

export class ShellDiagnostics {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly redactor: Redactor;
  private readonly now: () => Date;
  private readonly ring: StoredShellEntry[] = [];
  private readonly listeners = new Set<(entry: ShellDiagnosticEntry) => void>();
  private readonly partials = new Map<string, string>();
  private totalBytes = 0;
  private seq = 0;
  private evicted = 0;
  private readonly tick: () => number;

  constructor(opts: ShellDiagnosticsOptions = {}) {
    this.maxEntries = Math.max(1, opts.maxEntries ?? DEFAULT_SHELL_MAX_ENTRIES);
    this.maxBytes = Math.max(1024, opts.maxBytes ?? DEFAULT_SHELL_MAX_BYTES);
    this.redactor = opts.redactor ?? defaultRedactor;
    this.tick = opts.tick ?? (() => performance.now());
    this.now = opts.now ?? (() => new Date());
  }

  get size(): number {
    return this.ring.length;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  /** Registers an active desktop-shell secret (e.g. verifyKey) with the redactor. */
  registerSecret(secret: string, tag?: string): () => void {
    return this.redactor.register(secret, tag);
  }

  /** Records one redacted diagnostic entry into the bounded ring buffer. */
  record(input: ShellDiagnosticInput): ShellDiagnosticEntry {
    const channel =
      this.redactor.redactText(input.channel).replace(CONTROL_CHARS, '').slice(0, CONTRACT_LIMITS.maxDiagnosticChannelLen) || 'shell';
    const message = this.redactor.redactText(input.message, { maxBytes: CONTRACT_LIMITS.maxDiagnosticMessageLen });
    const detail =
      input.detail !== undefined && input.detail !== ''
        ? this.redactor.redactText(input.detail, { maxBytes: CONTRACT_LIMITS.maxDiagnosticDetailLen })
        : undefined;
    const rawCode = input.code
      ? this.redactor.redactText(input.code).replace(CONTROL_CHARS, '').slice(0, CONTRACT_LIMITS.maxDiagnosticCodeLen)
      : '';
    const code = rawCode || undefined;
    const partition = channel === 'shell:hublink' ? partitionEvidence(input.partition) : undefined;
    const entry: ShellDiagnosticEntry = {
      tickMs: Math.round(this.tick()),
      ...(partition ? { partition } : {}),
      seq: ++this.seq,
      at: this.now().toISOString(),
      channel,
      level: input.level,
      ...(code ? { code } : {}),
      message,
      ...(detail ? { detail } : {}),
    };
    const bytes = estimateBytes(entry);
    this.ring.push({ entry, bytes });
    this.totalBytes += bytes;
    while (this.ring.length > this.maxEntries || (this.ring.length > 1 && this.totalBytes > this.maxBytes)) {
      const dropped = this.ring.shift()!;
      this.totalBytes -= dropped.bytes;
      this.evicted++;
    }
    entry.evicted = this.evicted;
    for (const fn of this.listeners) {
      try {
        fn(entry);
      } catch {
        // never let a subscriber break shell logging
      }
    }
    return entry;
  }

  /** Buffers streaming text chunks (e.g. hub child stderr) and records complete lines. */
  recordLines(channel: string, chunk: string, fallbackLevel: ShellDiagnosticLevel = 'info'): void {
    if (!chunk) return;
    const combined = (this.partials.get(channel) ?? '') + chunk;
    const parts = combined.split(/\r?\n/);
    const tail = parts.pop() ?? '';
    if (tail.length > CONTRACT_LIMITS.maxDiagnosticMessageLen) {
      parts.push(tail);
      this.partials.delete(channel);
    } else if (tail) {
      this.partials.set(channel, tail);
    } else {
      this.partials.delete(channel);
    }
    for (const raw of parts) {
      const line = raw.trimEnd();
      if (!line) continue;
      this.record({
        channel,
        level: inferShellLogLevel(line, fallbackLevel),
        message: line,
      });
    }
  }

  /** Flushes any buffered partial line for a channel (e.g. when a child exits). */
  flushChannel(channel: string, fallbackLevel: ShellDiagnosticLevel = 'info'): void {
    const tail = this.partials.get(channel)?.trimEnd();
    this.partials.delete(channel);
    if (!tail) return;
    this.record({
      channel,
      level: inferShellLogLevel(tail, fallbackLevel),
      message: tail,
    });
  }

  /** Returns up to `limit` most recent entries (capped at CONTRACT_LIMITS.maxDiagnosticEntries). */
  list(limit = CONTRACT_LIMITS.maxDiagnosticEntries): ShellDiagnosticEntry[] {
    const cap = Math.max(1, Math.min(Math.trunc(limit), CONTRACT_LIMITS.maxDiagnosticEntries));
    if (this.ring.length <= cap) return this.ring.map((x) => x.entry);
    return this.ring.slice(this.ring.length - cap).map((x) => x.entry);
  }

  /** Clears retained entries while keeping monotonic seq numbers. */
  clear(): number {
    this.ring.length = 0;
    this.partials.clear();
    this.totalBytes = 0;
    this.evicted = 0;
    return this.seq;
  }

  subscribe(fn: (entry: ShellDiagnosticEntry) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

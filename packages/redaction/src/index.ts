import spec from '../../../spec/redaction.json' with { type: 'json' };

/** The most characters kept by single-line summaries (sanitize / redactLine). */
export const MAX_EXTERNAL_TEXT = 500;

export interface Redactor {
  /** Registers a live in-memory secret (ignores < 6 chars or low-entropy common words).
   * Returns an idempotent dispose callback that unregisters it immediately. */
  register(secret: string, tag?: string): () => void;
  /** Multiline-safe redaction: keeps newlines and indentation, strips dangerous
   * ANSI control sequences and non-newline/tab control chars, scrubs registered
   * secrets and all spec/redaction.json patterns, with optional UTF-8 safe byte cap. */
  redactText(text: string, opts?: { maxBytes?: number }): string;
  /** Single-line summary redaction (backward-compatible with sanitize()). */
  redactLine(text: string, opts?: { key?: string; maxChars?: number }): string;
}

interface CompiledPattern {
  readonly name: string;
  readonly re: RegExp;
  readonly detectRe?: RegExp;
  readonly replacement: string;
}

const PLACEHOLDER = spec.placeholder;
const MIN_SECRET_LENGTH = spec.minSecretLength;
const LOW_ENTROPY_WORDS: ReadonlySet<string> = new Set(spec.commonLowEntropyWords.map((w) => w.toLowerCase()));
const ANSI_RE = new RegExp(spec.ansiPattern, 'g');
const PATTERNS: readonly CompiledPattern[] = spec.patterns.map((p) => ({
  name: p.name,
  re: new RegExp(p.source, p.flags),
  detectRe: p.detect ? new RegExp(p.source, p.flags.replace(/g/g, '')) : undefined,
  replacement: p.replacement,
}));

export const SENSITIVE_QUERY_KEYS: ReadonlySet<string> = new Set(spec.sensitiveQueryKeys.map((k) => k.toLowerCase()));

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: false });

/** Truncates text to at most maxBytes UTF-8 bytes without splitting a multi-byte
 * UTF-8 sequence (never emits U+FFFD). */
export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: '', truncated: text.length > 0 };
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return { text: decoder.decode(bytes.subarray(0, end)), truncated: true };
}

/** Strips sensitive query parameters and userinfo credentials from a parsed URL. */
export function stripSensitiveUrlParts(url: URL): URL {
  url.username = '';
  url.password = '';
  for (const k of [...url.searchParams.keys()]) {
    if (SENSITIVE_QUERY_KEYS.has(k.toLowerCase())) url.searchParams.delete(k);
  }
  return url;
}

/** Detects credential patterns defined in spec/redaction.json inside text,
 * returning matching pattern names (never secret values). */
export function detectSecretPatterns(text: string): string[] {
  const found: string[] = [];
  for (const p of PATTERNS) {
    if (p.detectRe?.test(text)) found.push(p.name);
  }
  return found;
}

function isLowEntropy(secret: string): boolean {
  if (secret.length < MIN_SECRET_LENGTH) return true;
  const trimmed = secret.trim();
  if (trimmed.length < MIN_SECRET_LENGTH) return true;
  if (LOW_ENTROPY_WORDS.has(trimmed.toLowerCase())) return true;
  const distinct = new Set(trimmed);
  return distinct.size <= 2;
}

function applyPatterns(text: string): string {
  let s = text.replace(ANSI_RE, '');
  for (const p of PATTERNS) {
    s = s.replace(p.re, p.replacement);
  }
  return s;
}

function truncateChars(s: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (s.length <= maxChars) return s;
  if (maxChars === 1) return '…';
  let end = maxChars - 1;
  // Avoid cutting in the middle of a UTF-16 surrogate pair.
  if (end > 0) {
    const code = s.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end--;
  }
  return s.slice(0, end) + '…';
}

export class SecretRedactor implements Redactor {
  readonly #counts = new Map<string, number>();
  #ordered?: string[];

  register(secret: string, _tag?: string): () => void {
    if (typeof secret !== 'string' || isLowEntropy(secret)) return () => {};
    const prev = this.#counts.get(secret) ?? 0;
    this.#counts.set(secret, prev + 1);
    if (prev === 0) this.#ordered = undefined;
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const cur = this.#counts.get(secret);
      if (cur === undefined) return;
      if (cur <= 1) {
        this.#counts.delete(secret);
        this.#ordered = undefined;
      } else {
        this.#counts.set(secret, cur - 1);
      }
    };
  }

  #secrets(): readonly string[] {
    return (this.#ordered ??= [...this.#counts.keys()].sort((a, b) => b.length - a.length));
  }

  #scrubRegistered(text: string, extraKey?: string): string {
    let s = text;
    if (extraKey && extraKey.length >= 4) s = s.split(extraKey).join(PLACEHOLDER);
    for (const secret of this.#secrets()) {
      if (s.includes(secret)) s = s.split(secret).join(PLACEHOLDER);
    }
    return s;
  }

  redactText(text: string, opts?: { maxBytes?: number }): string {
    if (!text) return '';
    let s = this.#scrubRegistered(text);
    s = applyPatterns(s);
    s = s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '');
    if (opts?.maxBytes !== undefined) {
      s = truncateUtf8(s, opts.maxBytes).text;
    }
    return s;
  }

  redactLine(text: string, opts?: { key?: string; maxChars?: number }): string {
    const maxChars = opts?.maxChars ?? MAX_EXTERNAL_TEXT;
    let s = this.#scrubRegistered(text, opts?.key);
    s = applyPatterns(s);
    s = s
      .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return truncateChars(s, maxChars);
  }
}

/** Creates an isolated redactor instance (primarily for tests). */
export function createRedactor(): Redactor {
  return new SecretRedactor();
}

/** Process-wide default redactor used by Fail, diagnostics, and feature sanitizers. */
export const defaultRedactor: Redactor = new SecretRedactor();

/** text without escape sequences, control characters, keys, bearer
 * tokens or a URL's credentials (nor key, a secret the caller knows), on
 * one line of at most max characters. */
export function sanitize(text: string, o: { key?: string; max?: number } = {}): string {
  return defaultRedactor.redactLine(text, { key: o.key, maxChars: o.max });
}

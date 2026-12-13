// Minimal TOML literal encoder for Codex CLI `-c key=value` overrides.
// Produces valid TOML literals for strings, numbers, booleans, arrays, and
// inline tables without external dependencies.

const BARE_KEY = /^[A-Za-z0-9_-]+$/;

/** Encodes a single TOML key segment, quoting whenever it contains `.` or
 * other non-bare-key characters so dotted names stay one key rather than
 * splitting into nested tables. */
export function tomlKey(k: string): string {
  return BARE_KEY.test(k) ? k : JSON.stringify(k);
}

/** Encodes a JS value as a valid inline TOML literal. */
export function toTomlLiteral(val: unknown): string {
  if (typeof val === 'string') return JSON.stringify(val);
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : '0';
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (Array.isArray(val)) return `[${val.map((v) => toTomlLiteral(v)).join(', ')}]`;
  if (val && typeof val === 'object') {
    const entries = Object.entries(val as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${tomlKey(k)} = ${toTomlLiteral(v)}`);
    return entries.length === 0 ? '{}' : `{ ${entries.join(', ')} }`;
  }
  return '""';
}

/** Compiles a Codex threadConfig dictionary into `-c key=tomlLiteral` CLI flags. */
export function compileCodexCliFlags(threadConfig: Record<string, unknown>): string[] {
  const flags: string[] = [];
  for (const [k, v] of Object.entries(threadConfig)) {
    if (v === undefined) continue;
    flags.push('-c', `${k}=${toTomlLiteral(v)}`);
  }
  return flags;
}

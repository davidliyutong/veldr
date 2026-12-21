// Unified shrink-only allowlist loader, validator, reconciler, and reporter.
//
// All shrink-only technical-debt allowlists live in `spec/allowlists/<name>.json`
// with a single uniform schema:
//
//   {
//     "schema": 1,
//     "name": "<name>",
//     "description": "<what this allowlist tracks>",
//     "owner": "<repo-relative path to the owning checker/test>",
//     "entries": [
//       { "key": "<unique sorted key>", "reason": "<optional explanation>" }
//     ]
//   }
//
// Shrink-only invariant: every checker reconciles its live findings against its
// allowlist — unlisted findings fail, AND allowlisted keys that no longer occur
// fail as stale entries until removed. `scripts/check.sh` runs this script to
// validate every allowlist's schema/sort-order and print entry counts.
//
// Usage:
//   bun backend/scripts/allowlists.ts --check
//   bun backend/scripts/allowlists.ts --check --root <repo-root>
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

export const ALLOWLISTS_REL_DIR = 'spec/allowlists';

export interface AllowlistEntry {
  key: string;
  reason?: string;
}

export interface AllowlistFile {
  schema: 1;
  name: string;
  description: string;
  owner: string;
  entries: AllowlistEntry[];
}

export interface LoadedAllowlist {
  path: string;
  data: AllowlistFile;
  keys: ReadonlySet<string>;
  reasons: ReadonlyMap<string, string | undefined>;
}

export interface ReconcileResult {
  /** Found violations not present in the allowlist (must be fixed). */
  unexpected: string[];
  /** Allowlisted keys no longer occurring in the codebase (must be removed). */
  stale: string[];
  /** Allowlisted keys still present in the codebase. */
  matched: string[];
}

export interface AllowlistAuditRow {
  name: string;
  path: string;
  owner: string;
  count: number;
  errors: string[];
}

/** Deterministic UTF-16 lexicographical key ordering. */
export function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function validateAllowlistObject(
  raw: unknown,
  expectedName: string,
): { ok: true; data: AllowlistFile } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['root value must be a JSON object'] };
  }
  const obj = raw as Record<string, unknown>;
  const allowedRootKeys = new Set(['schema', 'name', 'description', 'owner', 'entries']);
  for (const k of Object.keys(obj)) {
    if (!allowedRootKeys.has(k)) errors.push(`unknown top-level property '${k}'`);
  }
  if (obj.schema !== 1) errors.push(`schema must be 1 (got ${JSON.stringify(obj.schema)})`);
  if (typeof obj.name !== 'string' || !/^[a-z0-9-]+$/.test(obj.name)) {
    errors.push(`name must match /^[a-z0-9-]+$/ (got ${JSON.stringify(obj.name)})`);
  } else if (obj.name !== expectedName) {
    errors.push(`name '${obj.name}' does not match filename '${expectedName}'`);
  }
  if (typeof obj.description !== 'string' || obj.description.trim().length === 0) {
    errors.push('description must be a non-empty string');
  }
  if (typeof obj.owner !== 'string' || obj.owner.trim().length === 0) {
    errors.push('owner must be a non-empty repo-relative path');
  }
  if (!Array.isArray(obj.entries)) {
    errors.push('entries must be an array');
    return { ok: false, errors };
  }

  const entries: AllowlistEntry[] = [];
  const seen = new Set<string>();
  let prevKey: string | undefined;

  for (let i = 0; i < obj.entries.length; i++) {
    const item = obj.entries[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(`entries[${i}] must be an object { key, reason? }`);
      continue;
    }
    const rec = item as Record<string, unknown>;
    for (const k of Object.keys(rec)) {
      if (k !== 'key' && k !== 'reason') errors.push(`entries[${i}] has unknown property '${k}'`);
    }
    if (typeof rec.key !== 'string' || rec.key.trim().length === 0) {
      errors.push(`entries[${i}].key must be a non-empty string`);
      continue;
    }
    if (rec.reason !== undefined && (typeof rec.reason !== 'string' || rec.reason.trim().length === 0)) {
      errors.push(`entries[${i}].reason must be a non-empty string when present`);
    }
    if (seen.has(rec.key)) {
      errors.push(`duplicate entry key '${rec.key}' at entries[${i}]`);
    } else {
      seen.add(rec.key);
    }
    if (prevKey !== undefined && compareKeys(prevKey, rec.key) > 0) {
      errors.push(`entries are not sorted lexicographically: '${rec.key}' appears after '${prevKey}'`);
    }
    prevKey = rec.key;
    entries.push(rec.reason !== undefined ? { key: rec.key, reason: rec.reason as string } : { key: rec.key });
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    data: {
      schema: 1,
      name: obj.name as string,
      description: obj.description as string,
      owner: obj.owner as string,
      entries,
    },
  };
}

/** Loads and validates `<root>/spec/allowlists/<name>.json`. Throws on missing or
 * invalid allowlist files so checkers fail closed. */
export function loadAllowlist(root: string, name: string): LoadedAllowlist {
  const relPath = `${ALLOWLISTS_REL_DIR}/${name}.json`;
  const absPath = resolve(root, relPath);
  const raw = JSON.parse(readFileSync(absPath, 'utf8')) as unknown;
  const validated = validateAllowlistObject(raw, name);
  if (!validated.ok) {
    throw new Error(`Invalid allowlist ${relPath}: ${validated.errors.join('; ')}`);
  }
  const keys = new Set<string>();
  const reasons = new Map<string, string | undefined>();
  for (const e of validated.data.entries) {
    keys.add(e.key);
    reasons.set(e.key, e.reason);
  }
  return { path: relPath, data: validated.data, keys, reasons };
}

/** Reconciles live findings against an allowlist under the shrink-only rule. */
export function reconcileAllowlist(allowedKeys: Iterable<string>, foundKeys: Iterable<string>): ReconcileResult {
  const allowed = new Set(allowedKeys);
  const found = new Set(foundKeys);
  const unexpected = [...found].filter((k) => !allowed.has(k)).sort(compareKeys);
  const stale = [...allowed].filter((k) => !found.has(k)).sort(compareKeys);
  const matched = [...allowed].filter((k) => found.has(k)).sort(compareKeys);
  return { unexpected, stale, matched };
}

/** Audits every `*.json` file in `<root>/spec/allowlists/`. */
export function auditAllAllowlists(root: string): AllowlistAuditRow[] {
  const dir = resolve(root, ALLOWLISTS_REL_DIR);
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort(compareKeys);

  const rows: AllowlistAuditRow[] = [];
  for (const file of files) {
    const name = file.slice(0, -'.json'.length);
    const relPath = `${ALLOWLISTS_REL_DIR}/${file}`;
    const absPath = join(dir, file);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(absPath, 'utf8'));
    } catch (err) {
      rows.push({
        name,
        path: relPath,
        owner: '?',
        count: 0,
        errors: [`invalid JSON: ${(err as Error).message}`],
      });
      continue;
    }
    const res = validateAllowlistObject(parsed, name);
    if (!res.ok) {
      rows.push({ name, path: relPath, owner: '?', count: 0, errors: res.errors });
      continue;
    }
    const errors: string[] = [];
    if (!existsSync(resolve(root, res.data.owner))) {
      errors.push(`owner path '${res.data.owner}' does not exist`);
    }
    rows.push({
      name: res.data.name,
      path: relPath,
      owner: res.data.owner,
      count: res.data.entries.length,
      errors,
    });
  }
  return rows;
}

/** Formats a readable aligned entry-count summary for all shrink-only allowlists. */
export function formatAllowlistSummary(rows: readonly AllowlistAuditRow[]): string {
  const nameWidth = Math.max(24, ...rows.map((r) => r.name.length));
  const lines: string[] = [];
  let total = 0;
  for (const r of rows) {
    total += r.count;
    const status = r.errors.length > 0 ? ' [INVALID]' : '';
    lines.push(`  ${r.name.padEnd(nameWidth)}  ${String(r.count).padStart(4)}  (${r.owner})${status}`);
  }
  lines.push(`  ${'TOTAL'.padEnd(nameWidth)}  ${String(total).padStart(4)}  across ${rows.length} shrink-only allowlist(s)`);
  return lines.join('\n');
}

// The baseline comes from Git independently of the working tree. Only
// compare keys within the same list, including when counts are equal.
export function addedExceptions(root: string, base: string): string[] {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = git('rev-parse', '--verify', '--end-of-options', base + '^{commit}');
  const paths = new Set(git('ls-tree', '-r', '--name-only', commit, '--', ALLOWLISTS_REL_DIR).split('\n'));
  const added: string[] = [];
  for (const row of auditAllAllowlists(root)) {
    const current = loadAllowlist(root, row.name);
    const previous: string[] = [];
    if (paths.has(row.path)) {
      const old = validateAllowlistObject(JSON.parse(git('show', commit + ':' + row.path)), row.name);
      if (!old.ok) throw new Error('Invalid baseline: ' + row.path);
      previous.push(...old.data.entries.map((e) => e.key));
    }
    for (const key of reconcileAllowlist(previous, current.keys).unexpected) added.push(row.path + ': ' + key);
  }
  return added;
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      check: { type: 'boolean', default: false },
      root: { type: 'string' },
      base: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });
  const root = values.root ? resolve(values.root) : resolve(dirname(import.meta.path), '../..');
  const rows = auditAllAllowlists(root);
  if (rows.length === 0) {
    console.error(`allowlists: no allowlist files found under ${ALLOWLISTS_REL_DIR}/`);
    process.exit(1);
  }
  let bad = 0;
  for (const r of rows) {
    for (const err of r.errors) {
      console.error(`${r.path}: ${err}`);
      bad++;
    }
  }
  console.log(formatAllowlistSummary(rows));
  const base = values.base || process.env.ALLOWLIST_BASE;
  if (values.check && !bad) {
    if (!base) console.warn('allowlists: history not verified (no --base or ALLOWLIST_BASE)');
    else {
      try {
        for (const entry of addedExceptions(root, base)) {
          console.error('Added exception: ' + entry);
          bad++;
        }
      } catch (e) {
        console.error('allowlists: cannot verify baseline', base, e);
        bad++;
      }
    }
  }
  if (bad > 0) {
    console.error(`allowlists: ${bad} schema/integrity error(s)`);
    process.exit(1);
  }
}

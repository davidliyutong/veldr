// Plugin-free scanner input rules shared between backend/scripts/external-sources.ts
// and scripts/test-changed.ts so test selection stays authoritative without pulling
// concrete plugins into the generic changed-test planner.

export const WRANGLER_TEMPLATES = ['cloud/wrangler.toml', 'mobile/wrangler.toml', 'site/wrangler.jsonc'] as const;
export const TOOLCHAIN_ENV_FILES = ['native/scripts/toolchains.env'] as const;
export const SHELL_SCRIPT_ROOTS = ['scripts', 'native', 'plugins'] as const;
export const EXTRA_JS_TS_ROOTS = ['backend/scripts', 'scripts', 'desktop', 'cloud/local', 'renderer/scripts'] as const;
export const SCANNED_JS_ROOTS = [
  ...EXTRA_JS_TS_ROOTS,
  'plugins',
  'packages',
  'renderer/src',
  'backend/kernel',
  'backend/hosts',
  'backend/machine',
  'backend/shared',
  'mobile/src',
  'cloud/src',
  'cloud/web/src',
  'site/src',
] as const;

export const JS_EXT_RE = /\.(?:[cm]?js|jsx)$/;
export const WORKFLOW_FILE_RE = /^\.github\/workflows\/[^/]+\.ya?ml$/;
export const TOP_LEVEL_SPEC_JSON_RE = /^spec\/[^/]+\.json$/;
export const SHELL_SCRIPT_RE = /^(?:scripts|native|plugins\/[a-z][a-z0-9]*\/scripts)\/.+\.sh$/;
export const ENDPOINT_SKIP_FILES = new Set(['backend/scripts/notices.ts', 'scripts/notices.sh', 'backend/scripts/external-sources.ts']);

/** Authoritative matcher for non-TS inputs audited by external-sources (shared with scripts/test-changed.ts). */
export function isExternalSourcesNonTsInput(file: string): boolean {
  const rel = file.replaceAll('\\', '/').replace(/^\.\//, '');
  if ((WRANGLER_TEMPLATES as readonly string[]).includes(rel)) return true;
  if ((TOOLCHAIN_ENV_FILES as readonly string[]).includes(rel)) return true;
  if (WORKFLOW_FILE_RE.test(rel)) return true;
  if (TOP_LEVEL_SPEC_JSON_RE.test(rel)) return true;
  if (SHELL_SCRIPT_RE.test(rel)) return true;
  if (JS_EXT_RE.test(rel) && SCANNED_JS_ROOTS.some((r) => rel.startsWith(`${r}/`))) return true;
  return false;
}

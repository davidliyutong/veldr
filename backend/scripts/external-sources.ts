// Audits external data sources, hardcoded external endpoints (TS + non-TS),
// embedded artifact pins/constants, Wrangler deployment templates, and GitHub
// Actions workflow supply-chain invariants.
//
// Usage:
//   bun backend/scripts/external-sources.ts --check
//   bun backend/scripts/external-sources.ts --report
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { inventorySources, inventoryTest } from '../../scripts/dev-sources.ts';
import { readBrandSlug } from '../../scripts/lib/runner-utils.ts';
import { DEFAULT_BASE_URLS } from '../../plugins/providers/shared/contract.ts';
import { DEFAULT_URLS as USAGE_DEFAULT_URLS } from '../../plugins/usage/machine/env.ts';
import { MODEL_CATALOG } from '../shared/artifacts/model-catalog.ts';
import { NPM_REGISTRY } from '../shared/artifacts/pins/claude-sdk.ts';
import {
  ALL_ASSETS as CODE_SERVER_ASSETS,
  DEFAULT_EXTENSIONS as CODE_SERVER_EXTENSIONS,
  DEFAULT_EXTENSION_URL,
  DEFAULT_TARBALL_URL,
  DEFAULT_VERSION as CODE_SERVER_VERSION,
  PINNED as CODE_SERVER_PINNED,
  extensionFile,
  tarballFile,
} from '../shared/artifacts/pins/code-server.ts';
import { JS_RUNTIME, JS_RUNTIME_PLATFORMS, jsRuntimeUrlOf } from '../shared/artifacts/pins/js-runtime.ts';
import { LITELLM_URL, STATUS_URLS, strictUrlRefusal } from '../shared/lib/http.ts';
import { VERSION as HC_VERSION, PLATFORMS as HC_PLATFORMS, forPlatform as hcForPlatform, urlOf as hcUrlOf } from './hcdist.ts';
import {
  ENDPOINT_SKIP_FILES,
  EXTRA_JS_TS_ROOTS,
  JS_EXT_RE,
  SCANNED_JS_ROOTS,
  SHELL_SCRIPT_RE,
  SHELL_SCRIPT_ROOTS,
  TOOLCHAIN_ENV_FILES,
  TOP_LEVEL_SPEC_JSON_RE,
  WORKFLOW_FILE_RE,
  WRANGLER_TEMPLATES,
  isExternalSourcesNonTsInput,
} from './external-sources-inputs.ts';
import { extractImports, parseSource, type SourceNode } from './import-graph.ts';

export { isExternalSourcesNonTsInput };

const DEFAULT_REPO_ROOT = resolve(dirname(import.meta.path), '../..');
const HEX_64 = /^[0-9a-f]{64}$/;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const ZERO_UUID = '00000000-0000-0000-0000-000000000000';
const URL_SCHEME_RE = /\b(https?):\/\//gi;
const AUTHORITY_END_RE = /[/?#\s`<>\\]/;
const PLAIN_URL_END_RE = /[/?#\s"'`<>\)\],;\\}]/;

export type ExternalSourceCategory =
  | 'artifact-pin'
  | 'auth-claim'
  | 'build-download'
  | 'cloud-turn'
  | 'model-pricing'
  | 'installer'
  | 'offline-guard'
  | 'provider-api'
  | 'provider-status'
  | 'reference-lookup'
  | 'toolchain-pin'
  | 'usage-endpoint';

export interface DeclaredExternalSource {
  file: string;
  host: string;
  category: ExternalSourceCategory;
  purpose: string;
}

export interface DiscoveredEndpoint {
  file: string;
  line: number;
  scheme: 'http' | 'https';
  host: string;
  hasUserinfo: boolean;
}

export interface ExternalSourcesReport {
  filesScanned: number;
  endpoints: DiscoveredEndpoint[];
  undeclaredEndpoints: DiscoveredEndpoint[];
  insecureEndpoints: DiscoveredEndpoint[];
  userinfoEndpoints: DiscoveredEndpoint[];
  duplicateDeclarations: string[];
  staleDeclarations: string[];
  pinErrors: string[];
  wranglerErrors: string[];
  workflowErrors: string[];
}

/** Printed with userinfo violations so that whoever reads them need not read this file. */
const USERINFO_HINT =
  'an \'@\' after a URL in the same scanned text (a whole line of a shell script, toolchains.env or a workflow; one string elsewhere) with no space, /, ?, #, `, <, > or \\ before it reads as userinfo, as in "https://a.com","b@c.com": put the values on separate lines, or put a space between them';

export interface ManualReviewBoundary {
  area: string;
  why: string;
}

/** Explicit boundaries that static scanning cannot verify and that still require human review. */
export const MANUAL_REVIEW_BOUNDARIES: readonly ManualReviewBoundary[] = [
  {
    area: 'Runtime-configured URLs and operator overrides',
    why: 'Admin-supplied manifest mirrors, provider baseUrls, npm registry overrides, and Cloud/OIDC URLs are validated at runtime (SSRF/HTTPS guards), not fixed in source.',
  },
  {
    area: 'Dynamically constructed URLs or computed filesystem paths',
    why: 'Hostnames assembled at runtime from variables, environment values, or computed fs path expressions cannot be resolved statically without executing code.',
  },
  {
    area: 'Upstream dataset semantic accuracy and pricing values',
    why: 'Static checks verify schema, digests, and single-owner routing, but cannot verify whether provider pricing rates, context windows, or model capabilities reflect current upstream terms.',
  },
  {
    area: 'Third-party CLI protocols, auth formats, and remote API schemas',
    why: 'External provider endpoints, OAuth flows, and coding-agent CLI flags/versions can change upstream without changing local source structure.',
  },
  {
    area: 'Embedded heuristics, prompt/scoring constants, and UI status links in i18n/docs',
    why: 'Business thresholds, parser heuristics, and human-facing prose links carry domain intent rather than verifiable structural invariants.',
  },
  {
    area: 'Third-party notice generators (backend/scripts/notices.ts, scripts/notices.sh) and scanner self-inventory',
    why: 'Notice scripts emit upstream license attribution prose rather than network requests, and external-sources.ts itself holds only audit declarations.',
  },
  {
    area: 'Translation catalogs (*/i18n/*) and generated source files (*.gen.ts)',
    why: 'Localized help strings contain documentation links rather than runtime fetches; generated sources derive from checked inputs.',
  },
  {
    area: 'Loopback, internal, and RFC 2606 example/invalid dev hosts (localhost, 127.0.0.1, *.localhost, *.internal, *.example, *.invalid)',
    why: 'Local development servers (cloud/local, Vite dev proxies) and synthetic test/placeholder fixtures do not contact external internet hosts.',
  },
  {
    area: 'Unit tests, test fixtures, and end-to-end harnesses (*.test.*, __tests__/, testdata/, e2e/)',
    why: 'Tests construct synthetic URLs and disposable VM payloads; production/build code and committed deployment templates remain covered.',
  },
];

/** Authoritative inventory of every hardcoded external host allowed in production, build, and non-TS repo files. */
export function declaredExternalSources(slug: string): readonly DeclaredExternalSource[] {
  return [
    // Public metadata, model pricing, status feeds, and academic reference lookups
    {
      file: 'backend/shared/lib/http.ts',
      host: 'raw.githubusercontent.com',
      category: 'model-pricing',
      purpose: 'LiteLLM runtime price and context table',
    },
    {
      file: 'backend/shared/lib/http.ts',
      host: 'status.claude.com',
      category: 'provider-status',
      purpose: 'Anthropic public service status feed',
    },
    {
      file: 'backend/shared/lib/http.ts',
      host: 'status.openai.com',
      category: 'provider-status',
      purpose: 'OpenAI public service status feed',
    },
    {
      file: 'backend/shared/lib/http.ts',
      host: 'www.google.com',
      category: 'provider-status',
      purpose: 'Google Apps Status public incidents feed',
    },
    {
      file: 'backend/shared/lib/http.ts',
      host: 'api.crossref.org',
      category: 'reference-lookup',
      purpose: 'Crossref DOI metadata lookup',
    },
    {
      file: 'backend/shared/lib/http.ts',
      host: 'export.arxiv.org',
      category: 'reference-lookup',
      purpose: 'arXiv Atom metadata lookup',
    },
    // Pinned runtime artifacts and local AI models
    {
      file: 'site/src/plugins.ts',
      host: 'github.com',
      category: 'artifact-pin',
      purpose: 'Signed plugin index and release downloads',
    },
    {
      file: 'backend/shared/artifacts/model-catalog.ts',
      host: 'huggingface.co',
      category: 'artifact-pin',
      purpose: 'Pinned local AI model downloads (SHA-256 verified)',
    },
    {
      file: 'backend/shared/artifacts/model-catalog.ts',
      host: 'github.com',
      category: 'artifact-pin',
      purpose: 'Pinned silero_vad.onnx release download (SHA-256 verified)',
    },
    {
      file: 'backend/shared/artifacts/pins/claude-sdk.ts',
      host: 'registry.npmjs.org',
      category: 'artifact-pin',
      purpose: 'Pinned @anthropic-ai/claude-agent-sdk tarball download (SHA-512 SRI verified)',
    },
    {
      file: 'backend/shared/artifacts/pins/code-server.ts',
      host: 'github.com',
      category: 'artifact-pin',
      purpose: 'Pinned code-server release tarballs (SHA-256 verified)',
    },
    {
      file: 'backend/shared/artifacts/pins/code-server.ts',
      host: 'open-vsx.org',
      category: 'artifact-pin',
      purpose: 'Pinned default VS Code extension downloads (SHA-256 verified)',
    },
    {
      file: 'backend/shared/artifacts/pins/js-runtime.ts',
      host: 'github.com',
      category: 'artifact-pin',
      purpose: 'Pinned managed JS runtime archives across all POSIX machine targets (SHA-256 verified)',
    },
    {
      file: 'backend/shared/ai-runtime/manifest.ts',
      host: 'github.com',
      category: 'artifact-pin',
      purpose: 'Pinned AI runtime release archives (SHA-256 verified)',
    },
    // Plugin external endpoints
    {
      file: 'plugins/deps/hub/fetch.ts',
      host: 'releases.*.app',
      category: 'artifact-pin',
      purpose: 'Signed dependency manifest channel URL',
    },
    {
      file: 'plugins/providers/shared/contract.ts',
      host: 'api.openai.com',
      category: 'provider-api',
      purpose: 'Default OpenAI API base URL',
    },
    {
      file: 'plugins/providers/shared/contract.ts',
      host: 'api.anthropic.com',
      category: 'provider-api',
      purpose: 'Default Anthropic API base URL',
    },
    {
      file: 'plugins/providers/shared/contract.ts',
      host: 'generativelanguage.googleapis.com',
      category: 'provider-api',
      purpose: 'Default Gemini API base URL',
    },
    {
      file: 'plugins/usage/hub/usage.ts',
      host: 'status.claude.com',
      category: 'provider-status',
      purpose: 'Anthropic human-facing status page link',
    },
    {
      file: 'plugins/usage/hub/usage.ts',
      host: 'status.openai.com',
      category: 'provider-status',
      purpose: 'OpenAI human-facing status page link',
    },
    {
      file: 'plugins/usage/hub/usage.ts',
      host: 'www.google.com',
      category: 'provider-status',
      purpose: 'Google Apps Status human-facing dashboard link',
    },
    {
      file: 'plugins/usage/hub/usage.ts',
      host: 'status.x.ai',
      category: 'provider-status',
      purpose: 'xAI human-facing status page link',
    },
    {
      file: 'plugins/usage/hub/usage.ts',
      host: 'status.deepseek.com',
      category: 'provider-status',
      purpose: 'DeepSeek human-facing status page link',
    },
    {
      file: 'plugins/usage/machine/env.ts',
      host: 'api.anthropic.com',
      category: 'usage-endpoint',
      purpose: 'Claude OAuth usage and profile queries',
    },
    {
      file: 'plugins/usage/machine/env.ts',
      host: 'chatgpt.com',
      category: 'usage-endpoint',
      purpose: 'Codex usage query endpoint',
    },
    {
      file: 'plugins/usage/machine/env.ts',
      host: 'cli-chat-proxy.grok.com',
      category: 'usage-endpoint',
      purpose: 'Grok CLI billing and settings endpoints',
    },
    {
      file: 'plugins/usage/machine/env.ts',
      host: 'api.kimi.com',
      category: 'usage-endpoint',
      purpose: 'Kimi Code usage query endpoint',
    },
    {
      file: 'plugins/usage/machine/env.ts',
      host: 'api.deepseek.com',
      category: 'usage-endpoint',
      purpose: 'DeepSeek account balance endpoint',
    },
    {
      file: 'plugins/usage/machine/env.ts',
      host: 'auth.kimi.com',
      category: 'usage-endpoint',
      purpose: 'Kimi Code OAuth token refresh endpoint',
    },
    {
      file: 'plugins/usage/machine/limits.ts',
      host: 'api.openai.com',
      category: 'auth-claim',
      purpose: 'JWT claim namespace identifier (not a network fetch)',
    },
    {
      file: 'plugins/usage/machine/grok.ts',
      host: 'auth.x.ai',
      category: 'auth-claim',
      purpose: 'Local credential store namespace prefix (not a network fetch)',
    },
    {
      file: 'renderer/src/lib/vendor/excalidraw/excalidrawPatch.ts',
      host: 'esm.sh',
      category: 'offline-guard',
      purpose: 'Build-time patch target stripping Excalidraw remote CDN font URLs for offline execution',
    },
    // Cloud Worker external APIs
    {
      file: 'cloud/src/core/signaling.ts',
      host: 'rtc.live.cloudflare.com',
      category: 'cloud-turn',
      purpose: 'Cloudflare Realtime managed TURN credential generation API',
    },
    // Build-time download scripts
    {
      file: 'backend/scripts/deps.ts',
      host: 'github.com',
      category: 'build-download',
      purpose: 'Pinned native submodule release downloads (SHA-256 verified)',
    },
    {
      file: 'backend/scripts/hcdist.ts',
      host: 'releases.herdr.dev',
      category: 'build-download',
      purpose: 'Pinned legacy herdr-core release downloads (SHA-256 verified)',
    },
    {
      file: 'backend/scripts/download.ts',
      host: 'release-assets.githubusercontent.com',
      category: 'build-download',
      purpose: 'Allowed GitHub release asset redirect host',
    },
    {
      file: 'backend/scripts/download.ts',
      host: 'objects.githubusercontent.com',
      category: 'build-download',
      purpose: 'Allowed GitHub release asset redirect host',
    },
    {
      file: 'backend/scripts/download.ts',
      host: 'raw.githubusercontent.com',
      category: 'build-download',
      purpose: 'Pinned Codex app-server schema download',
    },
    {
      file: 'desktop/electron-builder.cjs',
      host: 'github.com',
      category: 'build-download',
      purpose: 'Default GitHub server URL for Linux desktop package homepage metadata',
    },
    // Non-TS toolchain pins, packaging, and installer scripts
    {
      file: 'native/scripts/vt.sh',
      host: 'codeload.github.com',
      category: 'build-download',
      purpose: 'Pinned Ghostty source for native and WebAssembly terminal snapshots',
    },
    {
      file: 'native/scripts/sqlite.sh',
      host: 'www.sqlite.org',
      category: 'build-download',
      purpose: 'Pinned official SQLite amalgamation source for standalone termcore (SHA-256 verified)',
    },
    {
      file: 'native/scripts/toolchains.env',
      host: 'ziglang.org',
      category: 'toolchain-pin',
      purpose: 'Pinned official Zig compiler archives (SHA-256 verified)',
    },
    {
      file: 'native/scripts/toolchains.env',
      host: 'static.rust-lang.org',
      category: 'toolchain-pin',
      purpose: 'Pinned official Rust compiler, Cargo, clippy, rustfmt, and rust-std archives (SHA-256 verified)',
    },
    {
      file: 'scripts/install.sh',
      host: 'github.com',
      category: 'installer',
      purpose: 'Default CLI release download host',
    },
    {
      file: 'scripts/install.sh',
      host: `${slug}.app`,
      category: 'installer',
      purpose: 'Product installer download guidance URL',
    },
    {
      file: 'scripts/package.sh',
      host: 'github.com',
      category: 'reference-lookup',
      purpose: 'Upstream herdr-core repository URL in packaged release README',
    },
    {
      file: 'scripts/ci-local.sh',
      host: 'nektosact.com',
      category: 'reference-lookup',
      purpose: 'Human-facing nektos/act installation URL printed when act is missing',
    },
  ];
}

const IGNORED_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '0.0.0.0',
  '::1',
  '[::1]',
  'example.com',
  'example.org',
  'example.net',
  'example.invalid',
  'www.w3.org',
]);

function normalizeHost(rawHost: string): string | undefined {
  const clean = rawHost.replace(/:+$/, '').replace(/:\d+$/, '').replace(/\.+$/, '').toLowerCase();
  if (!clean) return undefined;
  if (clean.includes('{') || clean.includes('}') || clean.startsWith('[') || clean.startsWith('$') || clean === '*') return undefined;
  if (clean.includes('..') || clean === '...') return undefined;
  if (IGNORED_HOSTS.has(clean)) return undefined;
  if (
    clean.endsWith('.localhost') ||
    clean.endsWith('.internal') ||
    clean.endsWith('.example') ||
    clean.endsWith('.example.com') ||
    clean.endsWith('.invalid')
  ) {
    return undefined;
  }
  // Ignore wildcard-only or non-hostname fragments (must contain a dot and only DNS/wildcard chars).
  if (!clean.includes('.') || !/^[a-z0-9*.-]+$/.test(clean)) return undefined;
  // Require at least one concrete label alongside any wildcard.
  if (clean.split('.').every((seg) => seg === '*' || seg === '')) return undefined;
  return clean;
}

// Userinfo can contain quotes and sub-delimiters, so authority ends only at
// /?#, whitespace, backtick, <>, or \; authorities without @ still truncate at
// quotes and punctuation via PLAIN_URL_END_RE.
//
// Deliberate trade-off: an '@' after the URL in the same scanned text, with
// none of those characters before it, makes everything up to it userinfo. In
// `"https://a.com","b@c.com"` the check reports a userinfo violation naming
// c.com and misses a.com: it fails rather than passing the text. The scanned
// text is a whole line in shell scripts, native/scripts/toolchains.env and
// workflows, and one string elsewhere (a TS/JS literal, a Wrangler or spec
// JSON value), so only a single string can join two values there. Put the
// values on separate lines, or put a space between them (USERINFO_HINT says
// so to the reader). Only shell scripts and TS/JS files can be skipped
// instead, in ENDPOINT_SKIP_FILES with a MANUAL_REVIEW_BOUNDARIES entry
// saying why; the other inputs are always scanned.
export function extractUrlsFromText(text: string, file: string, line: number): DiscoveredEndpoint[] {
  const out: DiscoveredEndpoint[] = [];
  URL_SCHEME_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = URL_SCHEME_RE.exec(text)) !== null) {
    const scheme = m[1]!.toLowerCase() as 'http' | 'https';
    const start = m.index + m[0].length;
    const tail = text.slice(start);
    const endRel = tail.search(AUTHORITY_END_RE);
    const authority = endRel === -1 ? tail : tail.slice(0, endRel);
    if (!authority) continue;
    const atIdx = authority.lastIndexOf('@');
    if (atIdx !== -1) {
      const afterAt = authority.slice(atIdx + 1);
      const plainEnd = afterAt.search(PLAIN_URL_END_RE);
      const rawHostSlice = plainEnd === -1 ? afterAt : afterAt.slice(0, plainEnd);
      const rawHost = rawHostSlice.replace(/[),;\]}.]+$/, '');
      const host = normalizeHost(rawHost);
      out.push({ file, line, scheme, host: host ?? '', hasUserinfo: true });
      URL_SCHEME_RE.lastIndex = start + atIdx + 1 + rawHostSlice.length;
      continue;
    }
    const plainEnd = authority.search(PLAIN_URL_END_RE);
    const rawHost = plainEnd === -1 ? authority : authority.slice(0, plainEnd);
    URL_SCHEME_RE.lastIndex = start + rawHost.length;
    const host = normalizeHost(rawHost);
    if (!host) continue;
    out.push({ file, line, scheme, host, hasUserinfo: false });
  }
  return out;
}

function scanTsFileForEndpoints(file: string, src: string): DiscoveredEndpoint[] {
  const out: DiscoveredEndpoint[] = [];
  const parsed = parseSource(src, file);
  extractImports(parsed, (node: SourceNode) => {
    if (node.type === 'StringLiteral') {
      if (node.value.includes('://')) {
        out.push(...extractUrlsFromText(node.value, file, node.loc?.start.line ?? 1));
      }
    } else if (node.type === 'TemplateLiteral') {
      const joined = node.quasis.map((q) => q.value.cooked ?? q.value.raw).join('*');
      if (joined.includes('://')) {
        out.push(...extractUrlsFromText(joined, file, node.loc?.start.line ?? 1));
      }
    }
  });
  return out;
}

function collectJsonStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    if (value.includes('://')) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectJsonStrings(item, out);
    return;
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) collectJsonStrings(v, out);
  }
}

function walkMatchingFiles(root: string, base: string, match: (rel: string, name: string) => boolean): string[] {
  const absBase = join(root, base);
  if (!existsSync(absBase)) return [];
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === '.git' || e.name === 'dist' || e.name === '.toolchains') continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        walk(full);
      } else {
        const rel = relative(root, full).replaceAll('\\', '/');
        if (match(rel, e.name)) out.push(rel);
      }
    }
  };
  walk(absBase);
  return out.sort();
}

/** Scans non-TS configuration, toolchain, shell, spec JSON, and workflow files for external URLs. */
function scanNonTsEndpoints(root: string): { files: number; endpoints: DiscoveredEndpoint[] } {
  const endpoints: DiscoveredEndpoint[] = [];
  let files = 0;

  // 1. Key-value, shell, and workflow line-oriented files (skip comment lines).
  const lineFiles = new Set<string>();
  for (const rel of TOOLCHAIN_ENV_FILES) {
    if (existsSync(join(root, rel))) lineFiles.add(rel);
  }
  for (const base of SHELL_SCRIPT_ROOTS) {
    for (const rel of walkMatchingFiles(root, base, (p) => SHELL_SCRIPT_RE.test(p) && !ENDPOINT_SKIP_FILES.has(p))) {
      lineFiles.add(rel);
    }
  }
  const wfDir = join(root, '.github', 'workflows');
  if (existsSync(wfDir)) {
    for (const entry of readdirSync(wfDir).sort()) {
      const rel = `.github/workflows/${entry}`;
      if (WORKFLOW_FILE_RE.test(rel)) lineFiles.add(rel);
    }
  }
  for (const rel of [...lineFiles].sort()) {
    files++;
    const lines = readFileSync(join(root, rel), 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      endpoints.push(...extractUrlsFromText(trimmed, rel, i + 1));
    }
  }

  // 2. Structured TOML/JSONC Wrangler templates (comments stripped by parser).
  for (const rel of WRANGLER_TEMPLATES) {
    const abs = join(root, rel);
    if (!existsSync(abs)) continue;
    files++;
    try {
      const raw = readFileSync(abs, 'utf8');
      const parsed = rel.endsWith('.toml') ? Bun.TOML.parse(raw) : Bun.JSONC.parse(raw);
      const strings: string[] = [];
      collectJsonStrings(parsed, strings);
      for (const s of strings) endpoints.push(...extractUrlsFromText(s, rel, 1));
    } catch {
      // Parse errors are reported by checkWranglerTemplates().
    }
  }

  // 3. Top-level spec/*.json files (excludes vectors/, generated/, hub-api/, codex-app-server/).
  const specDir = join(root, 'spec');
  if (existsSync(specDir)) {
    for (const entry of readdirSync(specDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = `spec/${entry.name}`;
      if (!entry.isFile() || !TOP_LEVEL_SPEC_JSON_RE.test(rel)) continue;
      files++;
      try {
        const parsed = JSON.parse(readFileSync(join(root, rel), 'utf8')) as unknown;
        const strings: string[] = [];
        collectJsonStrings(parsed, strings);
        for (const s of strings) endpoints.push(...extractUrlsFromText(s, rel, 1));
      } catch {
        // Malformed spec JSON is caught by its own schema test.
      }
    }
  }

  return { files, endpoints };
}

/** Validates committed Wrangler deployment templates remain free of personal IDs, live routes, and secrets. */
export function checkWranglerTemplates(root: string): string[] {
  const templates = WRANGLER_TEMPLATES;
  const forbiddenVars = new Set([
    'APP_SECRET',
    'BOOTSTRAP_SECRET',
    'CF_TURN_API_TOKEN',
    'TURN_SHARED_SECRET',
    'VAPID_PRIVATE_KEY_JWK',
    'PUBLIC_URL',
    'COOKIE_DOMAIN',
    'CORS_ALLOWED_ORIGINS',
  ]);
  const errors: string[] = [];

  function formatPath(segs: readonly string[]): string {
    return segs.reduce((acc, seg) => (seg.startsWith('[') ? `${acc}${seg}` : acc ? `${acc}.${seg}` : seg), '');
  }

  function inspect(file: string, value: unknown, segs: readonly string[]): void {
    if (Array.isArray(value)) {
      value.forEach((item, i) => inspect(file, item, [...segs, `[${i}]`]));
      return;
    }
    if (!value || typeof value !== 'object') return;
    const isVars = (segs.length === 1 && segs[0] === 'vars') || (segs.length === 3 && segs[0] === 'env' && segs[2] === 'vars');
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const next = [...segs, k];
      const loc = formatPath(next);
      if (k === 'account_id') {
        errors.push(`${file}: forbidden non-commented ${loc} (move personal account IDs to git-ignored wrangler.local.*)`);
      } else if (k === 'database_id' || k === 'preview_database_id') {
        if (v !== ZERO_UUID) {
          errors.push(`${file}: forbidden non-placeholder ${loc}=${JSON.stringify(v)} (template must use ${ZERO_UUID})`);
        }
      } else if (k === 'routes' || k === 'route' || k === 'custom_domain') {
        errors.push(`${file}: forbidden non-commented ${loc} (move live custom-domain routes to git-ignored wrangler.local.*)`);
      } else if (isVars && forbiddenVars.has(k)) {
        errors.push(`${file}: forbidden deployment-specific or secret var ${loc} (configure in wrangler.local.* or wrangler secret)`);
      }
      inspect(file, v, next);
    }
  }

  for (const file of templates) {
    const abs = join(root, file);
    if (!existsSync(abs)) {
      errors.push(`${file}: missing Wrangler template`);
      continue;
    }
    let raw: string;
    try {
      raw = readFileSync(abs, 'utf8');
    } catch (err) {
      errors.push(`${file}: failed to read template (${(err as Error).message})`);
      continue;
    }
    let parsed: unknown;
    try {
      parsed = file.endsWith('.toml') ? Bun.TOML.parse(raw) : Bun.JSONC.parse(raw);
    } catch (err) {
      errors.push(`${file}: failed to parse template (${(err as Error).message})`);
      continue;
    }
    inspect(file, parsed, []);
  }

  return errors;
}

/** Validates GitHub Actions workflows: every external `uses:` action is SHA-pinned and local script paths in `run:` exist. */
export function checkWorkflows(root: string): string[] {
  const wfDir = join(root, '.github', 'workflows');
  if (!existsSync(wfDir)) return [];
  const errors: string[] = [];
  const pinnedUses = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)@([0-9a-f]{40})$/;
  const scriptRefRe =
    /(?<![A-Za-z0-9_./-])((?:backend\/scripts|native\/scripts|plugins\/[a-z][a-z0-9]*\/scripts|scripts)\/[A-Za-z0-9_.-]+\.(?:ts|mts|mjs|cjs|js|sh))\b/g;

  const checkUses = (rel: string, loc: string, value: unknown) => {
    if (typeof value !== 'string') return;
    const ref = value.trim();
    if (!ref) return;
    if (!ref.startsWith('./') && !ref.startsWith('docker://') && !pinnedUses.test(ref)) {
      errors.push(`${rel}: ${loc}: GitHub Action '${ref}' must be pinned to a 40-char commit SHA`);
    }
  };

  for (const entry of readdirSync(wfDir).sort()) {
    if (!/\.ya?ml$/.test(entry)) continue;
    const rel = `.github/workflows/${entry}`;
    let parsed: unknown;
    try {
      parsed = Bun.YAML.parse(readFileSync(join(wfDir, entry), 'utf8'));
    } catch (err) {
      errors.push(`${rel}: failed to parse workflow YAML (${(err as Error).message})`);
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const jobs = (parsed as Record<string, unknown>).jobs;
    if (!jobs || typeof jobs !== 'object' || Array.isArray(jobs)) continue;

    for (const [jobName, job] of Object.entries(jobs as Record<string, unknown>)) {
      if (!job || typeof job !== 'object' || Array.isArray(job)) continue;
      const jobObj = job as Record<string, unknown>;
      checkUses(rel, `jobs.${jobName}.uses`, jobObj.uses);
      const steps = jobObj.steps;
      if (!Array.isArray(steps)) continue;
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        if (!step || typeof step !== 'object' || Array.isArray(step)) continue;
        const stepObj = step as Record<string, unknown>;
        checkUses(rel, `jobs.${jobName}.steps[${i}].uses`, stepObj.uses);
        if (typeof stepObj.run === 'string') {
          for (const rawLine of stepObj.run.split(/\r?\n/)) {
            const trimmed = rawLine.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;
            scriptRefRe.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = scriptRefRe.exec(rawLine)) !== null) {
              const scriptPath = m[1]!;
              if (!existsSync(join(root, scriptPath))) {
                errors.push(`${rel}: jobs.${jobName}.steps[${i}].run: referenced script '${scriptPath}' does not exist`);
              }
            }
          }
        }
      }
    }
  }

  return errors;
}

/** Validates embedded artifact pins and static external endpoint constant tables not covered by fetch-deps/native. */
export function checkEmbeddedPins(): string[] {
  const errors: string[] = [];

  // 1. The npm registry. The Agent SDK's pin is read from the lockfile (pins/claude-sdk-tested.ts).
  const npmWhy = strictUrlRefusal(NPM_REGISTRY, { label: 'NPM_REGISTRY' });
  if (npmWhy) errors.push(`claude-sdk.ts: ${npmWhy}`);

  // 2. code-server + default extension pins.
  if (!SEMVER.test(CODE_SERVER_VERSION)) {
    errors.push(`code-server.ts: DEFAULT_VERSION "${CODE_SERVER_VERSION}" is not valid semver`);
  }
  const sampleTarballUrl = DEFAULT_TARBALL_URL.replaceAll('{version}', CODE_SERVER_VERSION)
    .replaceAll('{asset}', 'linux-amd64')
    .replaceAll('{file}', tarballFile(CODE_SERVER_VERSION, 'linux-amd64'));
  const tarballWhy = strictUrlRefusal(sampleTarballUrl, { label: 'DEFAULT_TARBALL_URL' });
  if (tarballWhy) errors.push(`code-server.ts: ${tarballWhy}`);
  const sampleExtUrl = DEFAULT_EXTENSION_URL.replaceAll('{publisher}', 'pub')
    .replaceAll('{name}', 'ext')
    .replaceAll('{version}', '1.0.0')
    .replaceAll('{file}', 'pub.ext-1.0.0.vsix');
  const extWhy = strictUrlRefusal(sampleExtUrl, { label: 'DEFAULT_EXTENSION_URL' });
  if (extWhy) errors.push(`code-server.ts: ${extWhy}`);

  const expectedCodeServerFiles = new Set<string>([
    ...CODE_SERVER_ASSETS.map((asset) => tarballFile(CODE_SERVER_VERSION, asset)),
    ...CODE_SERVER_EXTENSIONS.map(extensionFile),
  ]);
  for (const file of expectedCodeServerFiles) {
    const digest = CODE_SERVER_PINNED[file];
    if (!digest) errors.push(`code-server.ts: PINNED is missing digest for ${file}`);
    else if (!HEX_64.test(digest)) errors.push(`code-server.ts: PINNED[${file}] is not a 64-hex SHA-256`);
  }
  for (const file of Object.keys(CODE_SERVER_PINNED)) {
    if (!expectedCodeServerFiles.has(file)) {
      errors.push(`code-server.ts: PINNED has stale/unreferenced entry "${file}"`);
    }
  }

  // 2b. Managed JS runtime pins (all 6 POSIX machine targets).
  if (!SEMVER.test(JS_RUNTIME.version)) {
    errors.push(`js-runtime.ts: JS_RUNTIME.version "${JS_RUNTIME.version}" is not valid semver`);
  }
  const expectedJsPlatforms = new Set<string>(JS_RUNTIME_PLATFORMS);
  for (const plat of JS_RUNTIME_PLATFORMS) {
    const art = JS_RUNTIME.artifacts[plat];
    if (!art) {
      errors.push(`js-runtime.ts: JS_RUNTIME.artifacts is missing platform "${plat}"`);
      continue;
    }
    if (!HEX_64.test(art.sha256)) {
      errors.push(`js-runtime.ts: ${plat} has invalid sha256 "${art.sha256}"`);
    }
    if (art.sizeBytes !== undefined && (!Number.isInteger(art.sizeBytes) || art.sizeBytes <= 0)) {
      errors.push(`js-runtime.ts: ${plat} has invalid sizeBytes ${art.sizeBytes}`);
    }
    const urlWhy = strictUrlRefusal(jsRuntimeUrlOf(art, JS_RUNTIME), { label: `js-runtime ${plat}` });
    if (urlWhy) errors.push(`js-runtime.ts: ${urlWhy}`);
  }
  for (const plat of Object.keys(JS_RUNTIME.artifacts)) {
    if (!expectedJsPlatforms.has(plat)) {
      errors.push(`js-runtime.ts: JS_RUNTIME.artifacts has unreferenced platform "${plat}"`);
    }
  }

  // 3. Local AI model catalog embedded pins.
  const modelIds = new Set<string>();
  for (const model of MODEL_CATALOG) {
    if (modelIds.has(model.id)) errors.push(`model-catalog.ts: duplicate model id "${model.id}"`);
    modelIds.add(model.id);
    if (!Number.isInteger(model.sizeBytes) || model.sizeBytes <= 0) {
      errors.push(`model-catalog.ts: ${model.id} has invalid sizeBytes ${model.sizeBytes}`);
    }
    const filenames = new Set<string>();
    let sumBytes = 0;
    for (const f of model.files) {
      if (filenames.has(f.filename)) errors.push(`model-catalog.ts: ${model.id} has duplicate filename "${f.filename}"`);
      filenames.add(f.filename);
      if (!Number.isInteger(f.sizeBytes) || f.sizeBytes <= 0) {
        errors.push(`model-catalog.ts: ${model.id}/${f.filename} has invalid sizeBytes ${f.sizeBytes}`);
      }
      sumBytes += f.sizeBytes;
      if (!HEX_64.test(f.sha256)) {
        errors.push(`model-catalog.ts: ${model.id}/${f.filename} has invalid sha256 "${f.sha256}"`);
      }
      const urlWhy = strictUrlRefusal(f.url, { label: `${model.id}/${f.filename}` });
      if (urlWhy) errors.push(`model-catalog.ts: ${urlWhy}`);
    }
    if (sumBytes !== model.sizeBytes) {
      errors.push(`model-catalog.ts: ${model.id} sizeBytes (${model.sizeBytes}) != sum of files (${sumBytes})`);
    }
  }
  for (const model of MODEL_CATALOG) {
    for (const req of model.requires ?? []) {
      if (!modelIds.has(req)) errors.push(`model-catalog.ts: ${model.id} requires unknown model "${req}"`);
    }
  }

  // 4. Legacy herdr-core pins.
  if (!SEMVER.test(HC_VERSION)) errors.push(`hcdist.ts: VERSION "${HC_VERSION}" is not valid semver`);
  for (const plat of HC_PLATFORMS) {
    const a = hcForPlatform(plat);
    if (!HEX_64.test(a.sha256)) errors.push(`hcdist.ts: ${plat} has invalid sha256 "${a.sha256}"`);
    const urlWhy = strictUrlRefusal(hcUrlOf(a), { label: `hcdist ${plat}` });
    if (urlWhy) errors.push(`hcdist.ts: ${urlWhy}`);
  }

  // 5. Embedded external URL constant tables.
  const priceWhy = strictUrlRefusal(LITELLM_URL, { label: 'LITELLM_URL' });
  if (priceWhy) errors.push(`http.ts: ${priceWhy}`);
  for (const [k, url] of Object.entries(STATUS_URLS)) {
    const why = strictUrlRefusal(url, { label: `STATUS_URLS.${k}` });
    if (why) errors.push(`http.ts: ${why}`);
  }
  for (const [k, url] of Object.entries(DEFAULT_BASE_URLS)) {
    const why = strictUrlRefusal(url, { label: `DEFAULT_BASE_URLS.${k}` });
    if (why) errors.push(`providers/shared/contract.ts: ${why}`);
  }
  for (const [k, url] of Object.entries(USAGE_DEFAULT_URLS)) {
    // grokBilling intentionally carries ?format=credits; validate origin strictly and forbid credentials/fragments.
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      errors.push(`usage/machine/env.ts: DEFAULT_URLS.${k} is not a valid URL`);
      continue;
    }
    if (parsed.username || parsed.password || parsed.hash) {
      errors.push(`usage/machine/env.ts: DEFAULT_URLS.${k} must not carry credentials or fragments`);
    }
    const originWhy = strictUrlRefusal(parsed.origin, { label: `DEFAULT_URLS.${k}` });
    if (originWhy) errors.push(`usage/machine/env.ts: ${originWhy}`);
  }

  return errors;
}

export function collectAstFiles(root: string): string[] {
  const files = new Set<string>(inventorySources(root, EXTRA_JS_TS_ROOTS));
  for (const base of SCANNED_JS_ROOTS) {
    for (const rel of walkMatchingFiles(root, base, (_rel, name) => JS_EXT_RE.test(name))) {
      files.add(rel);
    }
  }
  return [...files].sort();
}

export function checkExternalSources(
  root = DEFAULT_REPO_ROOT,
  opts: {
    declared?: readonly DeclaredExternalSource[];
    includePins?: boolean;
    includeWrangler?: boolean;
    includeWorkflows?: boolean;
  } = {},
): ExternalSourcesReport {
  const slug = readBrandSlug(root);
  const declared = opts.declared ?? declaredExternalSources(slug);
  const declaredKeys = new Set<string>();
  const duplicateDeclarations: string[] = [];
  for (const d of declared) {
    const key = `${d.file} -> ${d.host}`;
    if (declaredKeys.has(key)) duplicateDeclarations.push(key);
    declaredKeys.add(key);
  }

  const endpoints: DiscoveredEndpoint[] = [];
  let filesScanned = 0;

  // Scan production TS/TSX/JS/MJS/CJS sources and repo build/tooling scripts.
  for (const file of collectAstFiles(root)) {
    if (inventoryTest(file) || file.includes('/i18n/') || file.endsWith('.gen.ts') || ENDPOINT_SKIP_FILES.has(file)) continue;
    const abs = join(root, file);
    if (!lstatSync(abs, { throwIfNoEntry: false })?.isFile()) continue;
    filesScanned++;
    endpoints.push(...scanTsFileForEndpoints(file, readFileSync(abs, 'utf8')));
  }

  // Scan non-TS files.
  const nonTs = scanNonTsEndpoints(root);
  filesScanned += nonTs.files;
  endpoints.push(...nonTs.endpoints);

  const foundKeys = new Set<string>();
  const undeclaredEndpoints: DiscoveredEndpoint[] = [];
  const insecureEndpoints: DiscoveredEndpoint[] = [];
  const userinfoEndpoints: DiscoveredEndpoint[] = [];
  for (const ep of endpoints) {
    if (ep.hasUserinfo) userinfoEndpoints.push(ep);
    if (!ep.host) continue;
    const key = `${ep.file} -> ${ep.host}`;
    foundKeys.add(key);
    if (ep.scheme !== 'https') insecureEndpoints.push(ep);
    if (!declaredKeys.has(key)) undeclaredEndpoints.push(ep);
  }
  const staleDeclarations = [...declaredKeys].filter((k) => !foundKeys.has(k)).sort();

  const pinErrors = opts.includePins === false ? [] : checkEmbeddedPins();
  const wranglerErrors = opts.includeWrangler === false ? [] : checkWranglerTemplates(root);
  const workflowErrors = opts.includeWorkflows === false ? [] : checkWorkflows(root);

  return {
    filesScanned,
    endpoints,
    undeclaredEndpoints,
    insecureEndpoints,
    userinfoEndpoints,
    duplicateDeclarations: duplicateDeclarations.sort(),
    staleDeclarations,
    pinErrors,
    wranglerErrors,
    workflowErrors,
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      check: { type: 'boolean', default: false },
      report: { type: 'boolean', default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  const res = checkExternalSources(DEFAULT_REPO_ROOT);

  if (values.report) {
    const uniquePairs = [...new Set(res.endpoints.filter((e) => e.host).map((e) => `${e.file} -> ${e.host}`))].sort();
    console.log(
      JSON.stringify(
        {
          filesScanned: res.filesScanned,
          externalEndpoints: uniquePairs,
          manualReviewBoundaries: MANUAL_REVIEW_BOUNDARIES,
        },
        null,
        2,
      ),
    );
    process.exit(0);
  }

  for (const ep of res.undeclaredEndpoints) {
    console.error(`${ep.file}:${ep.line}: undeclared external endpoint host '${ep.host}' (${ep.scheme}://${ep.host})`);
  }
  for (const ep of res.insecureEndpoints) {
    console.error(`${ep.file}:${ep.line}: external endpoint must use https:// (${ep.scheme}://${ep.host})`);
  }
  for (const ep of res.userinfoEndpoints) {
    const target = ep.host ? ` (${ep.scheme}://${ep.host})` : '';
    console.error(`${ep.file}:${ep.line}: external endpoint must not include userinfo${target}`);
  }
  if (res.userinfoEndpoints.length) console.error(`external-sources: ${USERINFO_HINT}`);
  for (const dup of res.duplicateDeclarations) {
    console.error(`backend/scripts/external-sources.ts: duplicate declaration '${dup}'`);
  }
  for (const stale of res.staleDeclarations) {
    console.error(`backend/scripts/external-sources.ts: stale declaration '${stale}' no longer occurs — remove it`);
  }
  for (const err of res.pinErrors) console.error(`pin: ${err}`);
  for (const err of res.wranglerErrors) console.error(err);
  for (const err of res.workflowErrors) console.error(`workflow: ${err}`);

  const totalErrors =
    res.undeclaredEndpoints.length +
    res.insecureEndpoints.length +
    res.userinfoEndpoints.length +
    res.duplicateDeclarations.length +
    res.staleDeclarations.length +
    res.pinErrors.length +
    res.wranglerErrors.length +
    res.workflowErrors.length;
  if (totalErrors > 0) {
    console.error(`external-sources: ${totalErrors} violation(s) across ${res.filesScanned} file(s)`);
    process.exit(1);
  }
  const uniquePairs = new Set(res.endpoints.map((e) => `${e.file} -> ${e.host}`)).size;
  console.log(`external-sources: checked ${res.filesScanned} files (${uniquePairs} declared external endpoints, 0 violations)`);
}

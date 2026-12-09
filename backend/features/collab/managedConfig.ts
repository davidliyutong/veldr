// Git-backed Managed Config repository on the Hub (PLAN.md §9.4):
//   - Manages versioned `skills/`, `agents/`, `rules/`, and `mcp/` configs in a
//     private Git repository (fixed git argv, core.hooksPath=/dev/null, no shell).
//   - Rejects and scrubs credentials/secrets before commit and before export.
//   - Requires explicit publisher confirmation bound to the bundle digest
//     whenever adding or changing an executable MCP server configuration.
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { basename, dirname, join, posix } from 'node:path';
import { promisify } from 'node:util';
import { Fail } from '#kernel/fail.ts';
import type { ExecutableMcpEntry, ManagedConfigFile, ManagedConfigRelease } from './types.ts';

const execFileAsync = promisify(execFile);

export const ALLOWED_CONFIG_CATEGORIES = ['skills', 'agents', 'rules', 'mcp'] as const;
const ALLOWED_ROOTS: ReadonlySet<string> = new Set(ALLOWED_CONFIG_CATEGORIES);
export const MAX_CONFIG_FILES = 256;
export const MAX_CONFIG_FILE_BYTES = 256 * 1024;
export const MAX_CONFIG_BUNDLE_BYTES = 4 * 1024 * 1024;
/** The commit message of a version published without a summary; the
 * release itself keeps none (ManagedConfigRelease.summary ''). */
const COMMIT_MESSAGE = 'Update managed config';
/** The most of git's output a failure carries. */
const MAX_GIT_DETAIL = 2000;

/** A git command of the repository that failed (500 git_failed): what git
 * printed is the answer's `detail` too, external text the UI shows as it is
 * after the code's text. */
export class GitFail extends Fail {
  constructor(command: string, detail: string) {
    super('git_failed', 500, `git ${command}: ${detail}`, { detail });
  }
}

/** A credential found in a file: what kind (a code: credential_field and
 * credential_assignment with the key that holds a value, else the name of
 * the value's pattern, private_key_pem…), and the same in words for the
 * logs. Never the value. */
export interface CredentialFinding {
  path: string;
  kind: string;
  /** The field or variable that holds a value (from the user's own file). */
  key?: string;
  reason: string;
}

const SENSITIVE_KEY_RE =
  /(?:^|_|-)(?:api[-_]?key|secret|token|password|passwd|private[-_]?key|access[-_]?key|auth[-_]?token|bearer|credential|cookie|client[-_]?secret|webhook[-_]?secret)$/i;

const SECRET_VALUE_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
  { name: 'private_key_pem', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { name: 'openai_or_anthropic_key', re: /\bsk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{20,}\b/ },
  { name: 'github_token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { name: 'aws_access_key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'slack_token', re: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/ },
  { name: 'bearer_token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/i },
  { name: 'url_basic_auth', re: /\bhttps?:\/\/[^/\s:@]+:[^/\s@]+@[^\s/]+/i },
];

const KEY_VALUE_ASSIGN_RE = /\b([A-Z][A-Z0-9_]{2,63})\s*[:=]\s*["']?([^\s"'`,;}{]+)["']?/g;

function isPlaceholder(val: string): boolean {
  const v = val.trim();
  if (!v) return true;
  if (/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(v)) return true;
  if (/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(v)) return true;
  if (/^<[^>]{1,64}>$/.test(v)) return true;
  if (/^(?:changeme|placeholder|example|redacted|none|null|true|false)$/i.test(v)) return true;
  return false;
}

/** Validates and normalizes a relative POSIX config path under skills/, agents/, rules/, or mcp/. */
export function validateConfigPath(raw: string): string {
  if (!raw || raw.includes('\0') || /[\x00-\x1f\x7f]/.test(raw) || raw.includes('\\')) {
    throw new Fail('invalid_config_path', 400, `invalid config path: ${raw}`);
  }
  if (raw.startsWith('/')) {
    throw new Fail('invalid_config_path', 400, 'config paths must be relative');
  }
  const segs = raw.split('/');
  if (segs.length < 2 || segs.some((s) => s === '' || s === '.' || s === '..' || s === '.git')) {
    throw new Fail('invalid_config_path', 400, `invalid config path segment: ${raw}`);
  }
  const normalized = posix.normalize(raw);
  const root = normalized.split('/')[0] ?? '';
  if (!ALLOWED_ROOTS.has(root)) {
    throw new Fail('invalid_config_path', 400, `config path must start with skills/, agents/, rules/, or mcp/: ${raw}`);
  }
  if (root === 'mcp' && !normalized.endsWith('.json')) {
    throw new Fail('invalid_config_path', 400, `MCP config files must be .json: ${raw}`);
  }
  return normalized;
}

function scanJsonObject(path: string, obj: unknown, findings: CredentialFinding[]): void {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    for (const item of obj) scanJsonObject(path, item, findings);
    return;
  }
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (typeof v === 'string') {
      if (SENSITIVE_KEY_RE.test(k) && !isPlaceholder(v)) {
        findings.push({ path, kind: 'credential_field', key: k, reason: `credential field '${k}'` });
      }
      for (const p of SECRET_VALUE_PATTERNS) {
        if (p.re.test(v)) findings.push({ path, kind: p.name, reason: p.name });
      }
    } else if (v && typeof v === 'object') {
      scanJsonObject(path, v, findings);
    }
  }
}

/** Scans managed config files for embedded credentials/secrets. Never includes
 * raw secret values in findings. */
export function scanCredentials(files: readonly ManagedConfigFile[]): CredentialFinding[] {
  const findings: CredentialFinding[] = [];
  for (const f of files) {
    for (const p of SECRET_VALUE_PATTERNS) {
      if (p.re.test(f.content)) findings.push({ path: f.path, kind: p.name, reason: p.name });
    }
    for (const m of f.content.matchAll(KEY_VALUE_ASSIGN_RE)) {
      const key = m[1]!;
      const val = m[2]!;
      if (SENSITIVE_KEY_RE.test(key) && !isPlaceholder(val)) {
        findings.push({ path: f.path, kind: 'credential_assignment', key, reason: `credential assignment '${key}'` });
      }
    }
    if (f.path.endsWith('.json')) {
      try {
        scanJsonObject(f.path, JSON.parse(f.content), findings);
      } catch {
        // Malformed JSON handled by caller validation.
      }
    }
  }
  return findings;
}

/** Defensively strips credential fields/values from a JSON object (used when
 * exporting bundles as a second layer of defense). */
function scrubJson(obj: unknown): unknown {
  if (typeof obj === 'string') {
    let out = obj;
    for (const p of SECRET_VALUE_PATTERNS) out = out.replace(new RegExp(p.re.source, 'gi'), '[REDACTED]');
    return out;
  }
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(scrubJson);
  const res: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (typeof v === 'string' && SENSITIVE_KEY_RE.test(k) && !isPlaceholder(v)) continue;
    res[k] = scrubJson(v);
  }
  return res;
}

/** Defensively scrubs any secret patterns from files before distribution.
 * Preserves byte-for-byte content (and therefore SHA-256 digests) when clean. */
export function scrubCredentials(files: readonly ManagedConfigFile[]): ManagedConfigFile[] {
  return files.map((f) => {
    if (scanCredentials([f]).length === 0) return { path: f.path, content: f.content };
    if (f.path.endsWith('.json')) {
      try {
        return { path: f.path, content: JSON.stringify(scrubJson(JSON.parse(f.content)), null, 2) + '\n' };
      } catch {
        // Fall through to text scrub
      }
    }
    let content = f.content;
    for (const p of SECRET_VALUE_PATTERNS) {
      content = content.replace(new RegExp(p.re.source, 'gi'), '[REDACTED]');
    }
    return { path: f.path, content };
  });
}

/** What is wrong with an MCP configuration's JSON, by a code
 * (ConfigProblem.reason): not JSON, or no JSON object; undefined for an
 * object. */
function mcpJsonProblem(content: string): 'invalid_json' | 'not_object' | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return 'invalid_json';
  }
  return !parsed || typeof parsed !== 'object' || Array.isArray(parsed) ? 'not_object' : undefined;
}

/** Extracts executable MCP server definitions (stdio commands) from `mcp/*.json`. */
export function detectExecutableMcp(files: readonly ManagedConfigFile[]): ExecutableMcpEntry[] {
  const found: ExecutableMcpEntry[] = [];
  for (const f of files) {
    if (!f.path.startsWith('mcp/') || !f.path.endsWith('.json')) continue;
    const wrong = mcpJsonProblem(f.content);
    if (wrong)
      throw new Fail('invalid_mcp_json', 400, wrong === 'invalid_json' ? `invalid JSON in ${f.path}` : `${f.path} must be a JSON object`);
    const parsed: unknown = JSON.parse(f.content);
    const obj = parsed as Record<string, unknown>;
    const serversMap =
      (obj.mcpServers && typeof obj.mcpServers === 'object' && !Array.isArray(obj.mcpServers)
        ? (obj.mcpServers as Record<string, unknown>)
        : undefined) ??
      (obj.servers && typeof obj.servers === 'object' && !Array.isArray(obj.servers)
        ? (obj.servers as Record<string, unknown>)
        : undefined);

    const inspectServer = (name: string, def: unknown) => {
      if (!def || typeof def !== 'object' || Array.isArray(def)) return;
      const d = def as Record<string, unknown>;
      const cmd = typeof d.command === 'string' ? d.command.trim() : '';
      const args = Array.isArray(d.args) ? d.args.map((a) => String(a)) : [];
      const transport =
        typeof d.type === 'string' ? d.type.toLowerCase() : typeof d.transport === 'string' ? d.transport.toLowerCase() : '';
      if (cmd !== '' || transport === 'stdio') {
        found.push({ path: f.path, serverName: name, command: cmd, args });
      }
    };

    if (serversMap) {
      for (const [name, def] of Object.entries(serversMap)) inspectServer(name, def);
    } else if (typeof obj.command === 'string' || obj.type === 'stdio') {
      inspectServer(posix.basename(f.path, '.json'), obj);
    }
  }
  return found.sort((a, b) => a.path.localeCompare(b.path) || a.serverName.localeCompare(b.serverName));
}

function executableSignature(e: ExecutableMcpEntry): string {
  return JSON.stringify([e.path, e.serverName, e.command, e.args]);
}

/** Returns executable MCP entries that are newly added or changed compared to previous. */
export function addedOrChangedExecutableMcp(
  previous: readonly ExecutableMcpEntry[],
  next: readonly ExecutableMcpEntry[],
): ExecutableMcpEntry[] {
  const prevSet = new Set(previous.map(executableSignature));
  return next.filter((e) => !prevSet.has(executableSignature(e)));
}

export interface StampedConfigFile extends ManagedConfigFile {
  sha256: string;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Deterministic SHA-256 over the sorted (path, file-sha256) manifest. */
export function computeBundleDigest(files: readonly StampedConfigFile[]): string {
  const h = createHash('sha256');
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  for (const f of sorted) {
    h.update(f.path, 'utf8');
    h.update('\0');
    h.update(f.sha256, 'utf8');
    h.update('\n');
  }
  return h.digest('hex');
}

/** Deterministic publisher confirmation token bound to bundleDigest and executable MCP entries. */
export function confirmationTokenFor(bundleDigest: string, executableMcp: readonly ExecutableMcpEntry[]): string {
  const h = createHash('sha256');
  h.update('collab-exec-mcp-confirm-v1\n');
  h.update(bundleDigest);
  h.update('\n');
  for (const e of executableMcp) {
    h.update(executableSignature(e));
    h.update('\n');
  }
  return `cfm_${h.digest('hex').slice(0, 32)}`;
}

export interface PublishInput {
  files: ManagedConfigFile[];
  summary?: string;
  publisher?: string;
  confirmExecutableMcp?: boolean;
  confirmationToken?: string;
}

export type PublishResult =
  | {
      status: 'confirmation_required';
      confirmationToken: string;
      bundleDigest: string;
      executableMcp: ExecutableMcpEntry[];
    }
  | {
      status: 'published';
      release: ManagedConfigRelease;
      files: StampedConfigFile[];
    };

/** What is wrong with a file of the repository's folders as they are on
 * disk, by codes the UI says in words: what is wrong (code, the failure's
 * code a publication of the file would get) and, where there is more to
 * say, why (reason: not_regular_file, mcp_not_json, bad_name, invalid_json,
 * not_object, credential_field, credential_assignment, or the name of a
 * secret's pattern such as private_key_pem); key is the field or variable
 * of the user's own file that holds a credential. Never a secret's value,
 * never prose. */
export interface ConfigProblem {
  path: string;
  code: string;
  reason?: string;
  key?: string;
}

/** A file of the repository's folders on disk, against the latest version:
 * the same, changed, or new. */
export interface WorkingFile {
  path: string;
  state: 'same' | 'modified' | 'added';
}

/** The repository's folders as they are on disk (what the user edits),
 * against the latest version. */
export interface WorkingTree {
  files: WorkingFile[];
  /** Files of the latest version that are no more. */
  removed: string[];
  problems: ConfigProblem[];
  /** Whether saving would make a version: something changed, and nothing
   * is wrong. */
  dirty: boolean;
}

export type SaveResult =
  | { status: 'unchanged'; working: WorkingTree }
  | { status: 'invalid'; working: WorkingTree }
  | Extract<PublishResult, { status: 'confirmation_required' }>
  | (Extract<PublishResult, { status: 'published' }> & { working: WorkingTree });

/** What a new file of each folder starts with: the least that is valid. */
const NEW_FILE_TEXT: Readonly<Record<string, string>> = { mcp: '{\n  "mcpServers": {}\n}\n' };

export interface BundleSnapshot {
  version: string;
  commitSha: string;
  bundleDigest: string;
  files: StampedConfigFile[];
}

export class ManagedConfigRepo {
  private readonly repoDir: string;
  private readonly now: () => number;
  private initialized = false;
  private versionSeq = 0;

  constructor(repoDir: string, now: () => number = Date.now) {
    this.repoDir = repoDir;
    this.now = now;
  }

  get dir(): string {
    return this.repoDir;
  }

  /** git's stdout; a failure is git_missing without git, else a GitFail
   * with what git printed. */
  private async git(args: string[]): Promise<string> {
    try {
      const { stdout } = await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
        cwd: this.repoDir,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'collab-config',
          GIT_AUTHOR_EMAIL: 'collab-config@local',
          GIT_COMMITTER_NAME: 'collab-config',
          GIT_COMMITTER_EMAIL: 'collab-config@local',
          GIT_TERMINAL_PROMPT: '0',
        },
        timeout: 15_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      return stdout;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new Fail('git_missing', 503, 'git is not installed on the hub');
      const stderr = (e as { stderr?: unknown }).stderr;
      const said = typeof stderr === 'string' && stderr.trim() ? stderr : e instanceof Error ? e.message : String(e);
      // The repository's place is its administrators' (GET /config tells it
      // to them alone): git's words name it by its folder's name.
      throw new GitFail(args[0] ?? '', said.replaceAll(this.repoDir, basename(this.repoDir)).trim().slice(0, MAX_GIT_DETAIL));
    }
  }

  private async ensureInit(): Promise<void> {
    if (this.initialized) return;
    fs.mkdirSync(this.repoDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(this.repoDir, 0o700);
      } catch {
        // ignore
      }
    }
    if (!fs.existsSync(join(this.repoDir, '.git'))) {
      await this.git(['init', '-b', 'main']);
    }
    try {
      const count = (await this.git(['rev-list', '--count', 'HEAD'])).trim();
      this.versionSeq = Number(count) || 0;
    } catch {
      this.versionSeq = 0;
    }
    this.initialized = true;
  }

  /** Reads the currently committed managed config files from HEAD (or empty if no commit yet). */
  async readFiles(ref = 'HEAD'): Promise<StampedConfigFile[]> {
    await this.ensureInit();
    let listOut: string;
    try {
      listOut = await this.git(['ls-tree', '-r', '--name-only', ref]);
    } catch {
      return [];
    }
    const paths = listOut
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s !== '' && ALLOWED_ROOTS.has(s.split('/')[0] ?? ''));
    const files: StampedConfigFile[] = [];
    for (const p of paths) {
      const safe = validateConfigPath(p);
      const content = await this.git(['show', `${ref}:${safe}`]);
      files.push({ path: safe, content, sha256: sha256Hex(content) });
    }
    return files.sort((a, b) => a.path.localeCompare(b.path));
  }

  async getBundle(ref = 'HEAD'): Promise<BundleSnapshot | null> {
    await this.ensureInit();
    let commitSha: string;
    try {
      commitSha = (await this.git(['rev-parse', ref])).trim();
    } catch {
      return null;
    }
    let version = `v${this.versionSeq}-${commitSha.slice(0, 8)}`;
    try {
      const tags = (await this.git(['tag', '--points-at', commitSha]))
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      if (tags.length > 0) version = tags[tags.length - 1]!;
    } catch {
      // keep fallback
    }
    const rawFiles = await this.readFiles(commitSha);
    // Defensive second-layer credential scrub before any distribution.
    const scrubbed = scrubCredentials(rawFiles).map((f) => ({ ...f, sha256: sha256Hex(f.content) }));
    return {
      version,
      commitSha,
      bundleDigest: computeBundleDigest(scrubbed),
      files: scrubbed,
    };
  }

  /** Validates, checks credentials and executable MCP confirmation, and commits a
   * new versioned release in Git. */
  async publish(input: PublishInput): Promise<PublishResult> {
    return this.commit(input, true);
  }

  /** The files of the four folders as they are on disk, each with what is
   * wrong with it: a file that is no text (invalid_config_encoding), a
   * link or anything that is no file (invalid_config_path), too many files
   * or bytes. */
  private readDisk(): { files: ManagedConfigFile[]; problems: ConfigProblem[] } {
    const files: ManagedConfigFile[] = [];
    const problems: ConfigProblem[] = [];
    let total = 0;
    const walk = (rel: string) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(join(this.repoDir, ...rel.split('/')), { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        const path = `${rel}/${e.name}`;
        if (e.isDirectory()) {
          if (e.name !== '.git') walk(path);
          continue;
        }
        // What editors and file managers leave beside the files.
        if (e.name === '.DS_Store' || e.name.endsWith('~') || e.name.endsWith('.swp')) continue;
        if (!e.isFile()) {
          problems.push({ path, code: 'invalid_config_path', reason: 'not_regular_file' });
          continue;
        }
        if (files.length >= MAX_CONFIG_FILES) {
          if (!problems.some((x) => x.code === 'config_too_many_files')) problems.push({ path, code: 'config_too_many_files' });
          continue;
        }
        const abs = join(this.repoDir, ...path.split('/'));
        const size = fs.statSync(abs).size;
        if (size > MAX_CONFIG_FILE_BYTES) {
          problems.push({ path, code: 'config_file_too_large' });
          continue;
        }
        total += size;
        if (total > MAX_CONFIG_BUNDLE_BYTES) {
          if (!problems.some((x) => x.code === 'config_bundle_too_large')) problems.push({ path, code: 'config_bundle_too_large' });
          continue;
        }
        const bytes = fs.readFileSync(abs);
        const content = bytes.toString('utf8');
        if (bytes.includes(0) || !Buffer.from(content, 'utf8').equals(bytes)) {
          problems.push({ path, code: 'invalid_config_encoding' });
          continue;
        }
        files.push({ path, content });
      }
    };
    for (const root of ALLOWED_CONFIG_CATEGORIES) walk(root);
    return { files, problems };
  }

  /** What is wrong with files, one by one: the checks of publish, which
   * refuses the whole at the first. */
  private problemsOf(files: readonly ManagedConfigFile[]): ConfigProblem[] {
    const problems: ConfigProblem[] = [];
    for (const f of files) {
      try {
        validateConfigPath(f.path);
      } catch {
        // Its folders are the four: under mcp/ a file that is no JSON, else
        // a name no path of the configuration has.
        const reason = f.path.startsWith('mcp/') && !f.path.endsWith('.json') ? 'mcp_not_json' : 'bad_name';
        problems.push({ path: f.path, code: 'invalid_config_path', reason });
        continue;
      }
      for (const c of scanCredentials([f])) {
        problems.push({ path: f.path, code: 'credentials_forbidden', reason: c.kind, ...(c.key ? { key: c.key } : {}) });
      }
      const wrong = f.path.startsWith('mcp/') ? mcpJsonProblem(f.content) : undefined;
      if (wrong) problems.push({ path: f.path, code: 'invalid_mcp_json', reason: wrong });
    }
    return problems;
  }

  /** The repository's folders as they are on disk against the latest
   * version. */
  async working(): Promise<WorkingTree> {
    await this.ensureInit();
    return (await this.diskState()).working;
  }

  private async diskState(): Promise<{ files: ManagedConfigFile[]; working: WorkingTree }> {
    const disk = this.readDisk();
    const head = new Map((await this.readFiles('HEAD')).map((f) => [f.path, f.sha256]));
    const files: WorkingFile[] = disk.files.map((f) => {
      const was = head.get(f.path);
      return { path: f.path, state: was === undefined ? 'added' : was === sha256Hex(f.content) ? 'same' : 'modified' };
    });
    const there = new Set(disk.files.map((f) => f.path));
    // A file with a problem that keeps it out (too large, no text) is not
    // removed: it is there.
    for (const p of disk.problems) there.add(p.path);
    const removed = [...head.keys()].filter((p) => !there.has(p));
    const problems = [...disk.problems, ...this.problemsOf(disk.files)];
    const changed = removed.length > 0 || files.some((f) => f.state !== 'same');
    return { files: disk.files, working: { files, removed, problems, dirty: changed && problems.length === 0 } };
  }

  /** Makes a version of the repository's folders as they are on disk (the
   * user edited them): nothing when nothing changed, and none while a file
   * has a problem, which the answer tells file by file. The files stay as
   * they are, so an editor that shows one sees no change of it. */
  async save(input: Omit<PublishInput, 'files'>): Promise<SaveResult> {
    await this.ensureInit();
    const { files, working } = await this.diskState();
    if (working.problems.length > 0) return { status: 'invalid', working };
    if (!working.dirty) return { status: 'unchanged', working };
    const changed = [...working.files.filter((f) => f.state !== 'same').map((f) => f.path), ...working.removed];
    const res = await this.commit({ ...input, files, summary: input.summary?.trim() || changed.slice(0, 3).join(', ') }, false);
    if (res.status !== 'published') return res;
    return { ...res, working: (await this.diskState()).working };
  }

  /** Makes an empty file of the repository's folders for the user to
   * edit (a new one only: 409 config_file_exists); its absolute path. */
  async createFile(rawPath: string): Promise<{ path: string; file: string }> {
    await this.ensureInit();
    const path = validateConfigPath(rawPath);
    const abs = join(this.repoDir, ...path.split('/'));
    fs.mkdirSync(dirname(abs), { recursive: true, mode: 0o700 });
    try {
      fs.writeFileSync(abs, NEW_FILE_TEXT[path.split('/')[0]!] ?? '', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Fail('config_file_exists', 409, `${path} exists`);
      throw e;
    }
    return { path, file: abs };
  }

  /** The folders a version is made of, on disk, made when absent: where
   * the user edits. */
  async ensureFolders(): Promise<void> {
    await this.ensureInit();
    for (const root of ALLOWED_CONFIG_CATEGORIES) fs.mkdirSync(join(this.repoDir, root), { recursive: true, mode: 0o700 });
  }

  /** publish; write false leaves the folders on disk as they are (they are
   * what is committed: save). */
  private async commit(input: PublishInput, write: boolean): Promise<PublishResult> {
    await this.ensureInit();
    if (input.files.length > MAX_CONFIG_FILES) {
      throw new Fail('config_too_many_files', 400, `at most ${MAX_CONFIG_FILES} files allowed`);
    }

    // Validate paths, sizes, and deduplicate.
    const seen = new Set<string>();
    let totalBytes = 0;
    const normalized: StampedConfigFile[] = [];
    for (const raw of input.files) {
      const safePath = validateConfigPath(raw.path);
      if (seen.has(safePath)) throw new Fail('duplicate_config_path', 400, `duplicate path: ${safePath}`);
      seen.add(safePath);
      const bytes = Buffer.byteLength(raw.content, 'utf8');
      if (bytes > MAX_CONFIG_FILE_BYTES) {
        throw new Fail('config_file_too_large', 413, `${safePath} exceeds ${MAX_CONFIG_FILE_BYTES} bytes`);
      }
      totalBytes += bytes;
      if (totalBytes > MAX_CONFIG_BUNDLE_BYTES) {
        throw new Fail('config_bundle_too_large', 413, `bundle exceeds ${MAX_CONFIG_BUNDLE_BYTES} bytes`);
      }
      normalized.push({ path: safePath, content: raw.content, sha256: sha256Hex(raw.content) });
    }
    normalized.sort((a, b) => a.path.localeCompare(b.path));

    // 1. Reject credentials/secrets unconditionally.
    const credFindings = scanCredentials(normalized);
    if (credFindings.length > 0) {
      const summary = credFindings.map((f) => `${f.path} (${f.reason})`).join(', ');
      throw new Fail('credentials_forbidden', 400, `managed config must not contain credentials: ${summary}`);
    }

    // 2. Detect newly added or modified executable MCP configs and require publisher confirmation.
    const prevFiles = await this.readFiles('HEAD');
    const prevExec = detectExecutableMcp(prevFiles);
    const nextExec = detectExecutableMcp(normalized);
    const changedExec = addedOrChangedExecutableMcp(prevExec, nextExec);
    const bundleDigest = computeBundleDigest(normalized);

    if (changedExec.length > 0) {
      const expectedToken = confirmationTokenFor(bundleDigest, changedExec);
      if (!input.confirmExecutableMcp || input.confirmationToken !== expectedToken) {
        return {
          status: 'confirmation_required',
          confirmationToken: expectedToken,
          bundleDigest,
          executableMcp: changedExec,
        };
      }
    }

    // 3. Write clean working tree across the 4 managed category directories.
    if (write) {
      for (const root of ALLOWED_CONFIG_CATEGORIES) {
        fs.rmSync(join(this.repoDir, root), { recursive: true, force: true });
      }
      for (const f of normalized) {
        const abs = join(this.repoDir, ...f.path.split('/'));
        fs.mkdirSync(dirname(abs), { recursive: true, mode: 0o700 });
        fs.writeFileSync(abs, f.content, { encoding: 'utf8', mode: 0o600 });
      }
    }

    // The publisher's summary, or none: the UI says a release without one
    // in its own words. The commit needs a message, which is the
    // repository's only.
    const summary = (input.summary?.trim() ?? '').slice(0, 200);
    if (write) await this.git(['add', '-A']);
    else {
      // The files of the version and those it removes, nothing else of the
      // folders on disk (what an editor leaves beside them).
      const paths = new Set([...normalized.map((f) => f.path), ...prevFiles.map((f) => f.path)]);
      if (paths.size > 0) await this.git(['add', '-A', '--', ...paths]);
    }
    await this.git(['commit', '--allow-empty', '-m', summary || COMMIT_MESSAGE]);
    const commitSha = (await this.git(['rev-parse', 'HEAD'])).trim();
    this.versionSeq++;
    const version = `v${this.versionSeq}-${commitSha.slice(0, 8)}`;
    await this.git(['tag', version, commitSha]);

    const release: ManagedConfigRelease = {
      version,
      commitSha,
      bundleDigest,
      summary,
      hasExecutableMcp: nextExec.length > 0,
      executableMcp: nextExec,
      publisher: (input.publisher ?? '').slice(0, 128),
      confirmed: changedExec.length > 0 ? Boolean(input.confirmExecutableMcp) : true,
      fileCount: normalized.length,
      createdAt: this.now(),
    };
    return { status: 'published', release, files: normalized };
  }
}

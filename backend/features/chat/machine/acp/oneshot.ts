// One-shot isolated ACP runner for Hub AI Assistant subscriptions (Kimi Code,
// Grok, Antigravity). Bypasses Chat sessions, chat.db journal, project env, and
// Vault injection; runs file-credential CLIs inside a verified Ephemeral-Home
// Credential Sandbox (0700 temp home, lstat + O_NOFOLLOW 0600 credential copy,
// explicit empty MCP/hooks configs), reuses an initialized ACP process across
// consecutive calls via a bounded per-kind 60s warm pool, and denies every
// agent permission and unknown RPC request.
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Logger } from '#shared/lib/log.ts';
import type { ChatSpec } from '#shared/agents/kinds.ts';
import { Fail } from '#kernel/fail.ts';
import { AgentProcesses, type AgentProcess, type StopTiming } from '../agentproc.ts';
import { agentEnv, type Env } from '../host/env.ts';
import { OneshotCode, oneshotFail, stderrSaid } from '../oneshotfail.ts';
import { ClosedError, Conn, PROTOCOL_VERSION, RequestError, RpcCode, TimeoutError } from './rpc.ts';
import { configOptions, isObj, modelOptions, optionOf, str, turnMeta, type Obj } from './state.ts';

const ACP_ONESHOT_TIMING: StopTiming = { grace: 2000, term: 3000, drain: 1500 };
const MODELS_TIMEOUT_MS = 30_000;
const DEFAULT_WARM_IDLE_MS = 60_000;
const MAX_CREDENTIAL_BYTES = 1 << 20; // 1 MiB
const MAX_CREDENTIAL_FILES = 16;

export type AcpIsolationMode = 'ephemeral_home' | 'opt_in';

export interface AcpOneshotRequest {
  kind: string;
  argv: readonly string[];
  spec: ChatSpec;
  userEnv: Env;
  procs: AgentProcesses;
  client: { name: string; version: string };
  system: string;
  user: string;
  model?: string;
  /** Optional output length guidance passed in prompt instructions. */
  maxOutputTokens?: number;
  /** Optional JSON Schema for structured JSON output (e.g. ai.review). */
  jsonSchema?: Record<string, unknown>;
  /** Parent directory for ephemeral 0700 scratch cwds & ephemeral homes (defaults to OS tmpdir). */
  scratchRoot?: string;
  /** Optional bounded per-kind warm process pool to amortize ACP startup across consecutive calls. */
  pool?: AcpWarmPool;
  logger: Logger;
  signal: AbortSignal;
}

export interface AcpOneshotResult {
  text: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
}

export type AcpModelsRequest = Pick<
  AcpOneshotRequest,
  'kind' | 'argv' | 'spec' | 'userEnv' | 'procs' | 'client' | 'scratchRoot' | 'pool' | 'logger' | 'signal'
>;

export interface AcpModelInfo {
  id: string;
  name?: string;
  description?: string;
}

// ---- Ephemeral-Home Credential Sandbox -------------------------------------

interface VerifiedFile {
  relDsts: readonly string[];
  bytes: Buffer;
}

interface VerifiedCredentials {
  mode: AcpIsolationMode;
  files: readonly VerifiedFile[];
  fingerprint: string;
}

interface AcpSandboxProfile {
  mode: AcpIsolationMode;
  homeEnvVar?: string;
  defaultHomeRel?: string;
  fallbackHomeRels?: readonly string[];
  emptyDirs?: readonly string[];
  emptyConfigs?: readonly { relPath: string; content: string }[];
  collectCredentials?: (userEnv: Env, realHome: string) => VerifiedFile[];
}

const EMPTY_MCP_JSON = '{"mcpServers":{}}\n';
const EMPTY_HOOKS_JSON = '{"hooks":{}}\n';
const EMPTY_GROK_SETTINGS_JSON = '{"mcpServers":{},"hooks":{},"plugins":[]}\n';

const STRIP_SANDBOX_ENV_VARS = ['MCP_CONFIG', 'KIMI_MCP_CONFIG', 'GROK_MCP_CONFIG', 'KIMI_CODE_HOME', 'GROK_HOME'] as const;

function ensureDir0700(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
}

function writeFile0600(filePath: string, data: string | Buffer): void {
  ensureDir0700(dirname(filePath));
  writeFileSync(filePath, data, { mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(filePath, 0o600);
}

function makeScratchDir(prefix: string, root?: string): string {
  const parent = root || tmpdir();
  if (root) ensureDir0700(parent);
  const dir = mkdtempSync(join(parent, prefix));
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
  return dir;
}

/** Verifies src via lstat (rejecting symlinks and non-regular files) and reads
 * it with O_NOFOLLOW + fstat size bounds. Throws 503 auth_required when missing
 * or 503 isolation_failed on symlinks, directories, empty/oversized, or read errors. */
export function readVerifiedCredentialFile(src: string, label: string): Buffer {
  let st;
  try {
    st = lstatSync(src);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new Fail('auth_required', 503, `${label} is missing; file-backed login is required`);
    }
    throw new Fail('isolation_failed', 503, `failed to inspect ${label} for isolated run`);
  }
  if (st.isSymbolicLink()) {
    throw new Fail('isolation_failed', 503, `${label} must be a regular file, not a symlink`);
  }
  if (!st.isFile()) {
    throw new Fail('isolation_failed', 503, `${label} must be a regular file`);
  }
  if (st.size === 0 || st.size > MAX_CREDENTIAL_BYTES) {
    throw new Fail('isolation_failed', 503, `${label} is empty or exceeds size limit`);
  }

  let fd: number | undefined;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
    fd = openSync(src, flags);
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.size === 0 || fst.size > MAX_CREDENTIAL_BYTES) {
      throw new Fail('isolation_failed', 503, `${label} must be a non-empty regular file`);
    }
    return readFileSync(fd);
  } catch (e) {
    if (e instanceof Fail) throw e;
    throw new Fail('isolation_failed', 503, `failed to read ${label} for isolated run`);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function collectKimiCredentials(userEnv: Env, realHome: string): VerifiedFile[] {
  const candidates = userEnv.KIMI_CODE_HOME ? [userEnv.KIMI_CODE_HOME] : [join(realHome, '.kimi-code'), join(realHome, '.kimi')];

  for (const homeDir of candidates) {
    const credDir = join(homeDir, 'credentials');
    let dirStat;
    try {
      dirStat = lstatSync(credDir);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      throw new Fail('isolation_failed', 503, 'kimi failed to inspect credentials directory for isolated run');
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Fail('isolation_failed', 503, 'kimi credentials path must be a real directory, not a symlink');
    }
    let names: string[];
    try {
      names = readdirSync(credDir)
        .filter((n) => n.startsWith('kimi-code') && n.endsWith('.json'))
        .sort((a, b) =>
          (a === 'kimi-code.json') !== (b === 'kimi-code.json') ? (a === 'kimi-code.json' ? -1 : 1) : a < b ? -1 : a > b ? 1 : 0,
        )
        .slice(0, MAX_CREDENTIAL_FILES);
    } catch {
      throw new Fail('isolation_failed', 503, 'kimi failed to list credentials directory for isolated run');
    }
    if (names.length === 0) continue;

    return names.map((name) => {
      const bytes = readVerifiedCredentialFile(join(credDir, name), `kimi credentials/${name}`);
      return {
        relDsts: [join('.kimi-code', 'credentials', name), join('.kimi', 'credentials', name)],
        bytes,
      };
    });
  }

  throw new Fail('auth_required', 503, 'kimi isolated credentials are missing; file-backed login is required');
}

function collectGrokCredentials(userEnv: Env, realHome: string): VerifiedFile[] {
  const realGrokHome = userEnv.GROK_HOME || join(realHome, '.grok');
  const bytes = readVerifiedCredentialFile(join(realGrokHome, 'auth.json'), 'grok auth.json');
  return [{ relDsts: [join('.grok', 'auth.json')], bytes }];
}

const ACP_SANDBOX_PROFILES: Readonly<Record<string, AcpSandboxProfile>> = {
  kimi: {
    mode: 'ephemeral_home',
    homeEnvVar: 'KIMI_CODE_HOME',
    defaultHomeRel: '.kimi-code',
    fallbackHomeRels: ['.kimi'],
    emptyDirs: ['.config', '.local/share', '.cache', '.local/state', '.kimi-code/hooks', '.kimi-code/skills', '.kimi-code/plugins'],
    emptyConfigs: [
      { relPath: '.kimi-code/mcp.json', content: EMPTY_MCP_JSON },
      { relPath: '.kimi/mcp.json', content: EMPTY_MCP_JSON },
      { relPath: '.config/kimi/mcp.json', content: EMPTY_MCP_JSON },
      { relPath: '.mcp.json', content: EMPTY_MCP_JSON },
      { relPath: '.kimi-code/hooks.json', content: EMPTY_HOOKS_JSON },
    ],
    collectCredentials: collectKimiCredentials,
  },
  grok: {
    mode: 'ephemeral_home',
    homeEnvVar: 'GROK_HOME',
    defaultHomeRel: '.grok',
    emptyDirs: ['.config', '.local/share', '.cache', '.local/state', '.grok/hooks', '.grok/plugins'],
    emptyConfigs: [
      { relPath: '.grok/mcp.json', content: EMPTY_MCP_JSON },
      { relPath: '.grok/hooks.json', content: EMPTY_HOOKS_JSON },
      { relPath: '.grok/settings.json', content: EMPTY_GROK_SETTINGS_JSON },
      { relPath: '.config/grok/mcp.json', content: EMPTY_MCP_JSON },
      { relPath: '.mcp.json', content: EMPTY_MCP_JSON },
    ],
    collectCredentials: collectGrokCredentials,
  },
  agy: {
    mode: 'opt_in',
  },
};

export function acpIsolationMode(kind: string): AcpIsolationMode | undefined {
  return ACP_SANDBOX_PROFILES[kind]?.mode;
}

/** Validates credentials for kind without spawning any process or creating a
 * temp directory yet; returns a deterministic fingerprint so warm workers can
 * detect credential changes or revocation before reuse. */
function inspectAcpCredentials(kind: string, userEnv: Env): VerifiedCredentials {
  const profile = ACP_SANDBOX_PROFILES[kind];
  if (!profile) {
    throw new Fail('isolation_failed', 503, `unsupported ACP isolation profile for ${kind}`);
  }
  if (profile.mode === 'opt_in') {
    const realHome = userEnv.HOME || homedir();
    const fingerprint = createHash('sha256').update(`opt_in\0${kind}\0${realHome}`).digest('hex');
    return { mode: 'opt_in', files: [], fingerprint };
  }
  const realHome = userEnv.HOME || homedir();
  const files = profile.collectCredentials ? profile.collectCredentials(userEnv, realHome) : [];
  const h = createHash('sha256');
  h.update(`ephemeral_home\0${kind}\0`);
  for (const f of files) {
    h.update(f.relDsts.join(','));
    h.update('\0');
    h.update(f.bytes);
    h.update('\0');
  }
  return { mode: 'ephemeral_home', files, fingerprint: h.digest('hex') };
}

export interface AcpSandbox {
  readonly mode: AcpIsolationMode;
  readonly root: string;
  readonly procCwd: string;
  readonly ephemeralHome?: string;
  readonly env: Env;
  readonly fingerprint: string;
  cleanup(): void;
}

/** Builds an isolated 0700 sandbox for an ACP process.
 *  - For `ephemeral_home` CLIs (`kimi`, `grok`), stages a 0700 ephemeral HOME
 *    containing ONLY verified regular-file 0600 copies of the CLI's auth
 *    credentials plus explicit empty MCP/hooks configs, and overrides HOME,
 *    <CLI>_HOME, XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_CACHE_HOME, XDG_STATE_HOME.
 *  - For `opt_in` CLIs (`agy`), keeps user HOME for Keychain/shared auth while
 *    still using an empty 0700 scratch cwd and stripping Vault/project env. */
export function prepareAcpSandbox(o: {
  kind: string;
  spec: ChatSpec;
  userEnv: Env;
  scratchRoot?: string;
  verified?: VerifiedCredentials;
}): AcpSandbox {
  const profile = ACP_SANDBOX_PROFILES[o.kind];
  if (!profile) {
    throw new Fail('isolation_failed', 503, `unsupported ACP isolation profile for ${o.kind}`);
  }
  const verified = o.verified ?? inspectAcpCredentials(o.kind, o.userEnv);
  const root = makeScratchDir(`ai-acp-${o.kind}-`, o.scratchRoot);
  try {
    const procCwd = join(root, 'cwd');
    ensureDir0700(procCwd);
    const env = agentEnv(o.userEnv, o.spec.env, procCwd);
    env.DISABLE_AUTOUPDATER = '1';
    env.DISABLE_TELEMETRY = '1';

    let ephemeralHome: string | undefined;
    if (profile.mode === 'ephemeral_home') {
      ephemeralHome = join(root, 'home');
      ensureDir0700(ephemeralHome);
      for (const rel of profile.emptyDirs ?? []) {
        ensureDir0700(join(ephemeralHome, rel));
      }
      for (const cfg of profile.emptyConfigs ?? []) {
        writeFile0600(join(ephemeralHome, cfg.relPath), cfg.content);
      }
      for (const cred of verified.files) {
        for (const relDst of cred.relDsts) {
          writeFile0600(join(ephemeralHome, relDst), cred.bytes);
        }
      }
      for (const k of STRIP_SANDBOX_ENV_VARS) delete env[k];
      env.HOME = ephemeralHome;
      env.XDG_CONFIG_HOME = join(ephemeralHome, '.config');
      env.XDG_DATA_HOME = join(ephemeralHome, '.local', 'share');
      env.XDG_CACHE_HOME = join(ephemeralHome, '.cache');
      env.XDG_STATE_HOME = join(ephemeralHome, '.local', 'state');
      if (profile.homeEnvVar && profile.defaultHomeRel) {
        env[profile.homeEnvVar] = join(ephemeralHome, profile.defaultHomeRel);
      }
    }

    let cleaned = false;
    return {
      mode: profile.mode,
      root,
      procCwd,
      ephemeralHome,
      env,
      fingerprint: verified.fingerprint,
      cleanup() {
        if (cleaned) return;
        cleaned = true;
        rmSync(root, { recursive: true, force: true });
      },
    };
  } catch (e) {
    rmSync(root, { recursive: true, force: true });
    if (e instanceof Fail) throw e;
    throw new Fail('isolation_failed', 503, `${o.kind} failed to stage isolated ephemeral home`);
  }
}

// ---- Structured JSON Extraction & Schema Validation ------------------------

function stripReasoning(raw: string): string {
  const noBom = raw.replace(/^\uFEFF/, '');
  const stripped = noBom.replace(/<\s*think(?:ing)?\b[^>]*>[\s\S]*?<\s*\/\s*think(?:ing)?\s*>/gi, '').trim();
  return stripped || noBom.trim();
}

/** Finds balanced top-level JSON object/array slices while respecting JSON string literals. */
function balancedJsonSlices(text: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== '{' && ch !== '[') continue;
    const stack: string[] = [ch === '{' ? '}' : ']'];
    let inString = false;
    let escaped = false;
    for (let j = i + 1; j < text.length; j++) {
      const c = text[j]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') {
        inString = true;
      } else if (c === '{') {
        stack.push('}');
      } else if (c === '[') {
        stack.push(']');
      } else if (c === '}' || c === ']') {
        if (stack.at(-1) !== c) break;
        stack.pop();
        if (stack.length === 0) {
          out.push(text.slice(i, j + 1));
          i = j;
          break;
        }
      }
    }
  }
  return out;
}

/** Validates a parsed JSON value against the subset of JSON Schema used by Hub AI tasks. */
export function matchesJsonSchema(value: unknown, schema: Record<string, unknown>): boolean {
  if (Array.isArray(schema.anyOf)) {
    if (!schema.anyOf.some((sub) => isObj(sub) && matchesJsonSchema(value, sub))) return false;
  }
  if (Array.isArray(schema.oneOf)) {
    if (!schema.oneOf.some((sub) => isObj(sub) && matchesJsonSchema(value, sub))) return false;
  }
  if (Array.isArray(schema.enum)) {
    if (!schema.enum.some((e) => Object.is(e, value))) return false;
  }
  const type = schema.type;
  if (type !== undefined) {
    const types = Array.isArray(type) ? type : [type];
    const ok = types.some((t) => {
      switch (t) {
        case 'object':
          return isObj(value);
        case 'array':
          return Array.isArray(value);
        case 'string':
          return typeof value === 'string';
        case 'number':
          return typeof value === 'number' && Number.isFinite(value);
        case 'integer':
          return typeof value === 'number' && Number.isInteger(value);
        case 'boolean':
          return typeof value === 'boolean';
        case 'null':
          return value === null;
        default:
          return true;
      }
    });
    if (!ok) return false;
  }
  if (isObj(value)) {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === 'string' && !Object.hasOwn(value, reqKey)) return false;
      }
    }
    const props = isObj(schema.properties) ? schema.properties : undefined;
    if (props) {
      for (const [k, propSchema] of Object.entries(props)) {
        if (Object.hasOwn(value, k) && isObj(propSchema)) {
          if (!matchesJsonSchema(value[k], propSchema)) return false;
        }
      }
      if (schema.additionalProperties === false) {
        for (const k of Object.keys(value)) {
          if (!Object.hasOwn(props, k)) return false;
        }
      }
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) return false;
    if (isObj(schema.items)) {
      for (const el of value) {
        if (!matchesJsonSchema(el, schema.items)) return false;
      }
    }
  }
  return true;
}

/** Extracts and validates structured JSON from an ACP agent's text response,
 * tolerating reasoning blocks, markdown code fences (even when JSON strings
 * themselves contain triple backticks), and brief surrounding prose. */
export function extractAndValidateJson(raw: string, schema: Record<string, unknown>): string | undefined {
  const cleaned = stripReasoning(raw);
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (s: string) => {
    const trimmed = s.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      candidates.push(trimmed);
    }
  };

  add(cleaned);
  // Single outer fence unwrap (preserves inner backticks inside JSON string values).
  const outerFence = /^\s*(```|~~~)(?:[A-Za-z0-9_-]+)?[ \t]*\r?\n([\s\S]*?)\r?\n\1\s*$/.exec(cleaned);
  if (outerFence?.[2]) add(outerFence[2]);
  for (const m of cleaned.matchAll(/(```|~~~)(?:[A-Za-z0-9_-]+)?[ \t]*\r?\n?([\s\S]*?)\1/g)) {
    if (m[2]) add(m[2]);
  }
  for (const slice of balancedJsonSlices(cleaned)) {
    add(slice);
  }
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) add(cleaned.slice(firstBrace, lastBrace + 1));
  const firstBracket = cleaned.indexOf('[');
  const lastBracket = cleaned.lastIndexOf(']');
  if (firstBracket >= 0 && lastBracket > firstBracket) add(cleaned.slice(firstBracket, lastBracket + 1));

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (matchesJsonSchema(parsed, schema)) {
        return JSON.stringify(parsed);
      }
    } catch {
      // try next candidate
    }
  }
  return undefined;
}

// ---- ACP Response / Metadata Helpers ---------------------------------------

function extractUpdateText(params: unknown, expectedSessionId?: string): string {
  if (!isObj(params)) return '';
  if (expectedSessionId && typeof params.sessionId === 'string' && params.sessionId !== expectedSessionId) return '';
  const update = isObj(params.update) ? params.update : params;
  const kind = str(update.sessionUpdate) || str(update.type);
  if (kind !== 'agent_message_chunk' && kind !== 'agent_message') return '';
  const content = update.content;
  if (isObj(content) && content.type === 'text' && typeof content.text === 'string') return content.text;
  if (typeof update.text === 'string') return update.text;
  return '';
}

function currentModelOf(created: Obj): { modelId: string; configId: string } {
  const cfg = configOptions(created.configOptions);
  const modelOpt = cfg ? optionOf(cfg, 'model') : undefined;
  const configId = modelOpt?.id || 'model';
  if (modelOpt?.currentValue) return { modelId: modelOpt.currentValue, configId };
  if (isObj(created.models) && typeof created.models.currentModelId === 'string' && created.models.currentModelId) {
    return { modelId: created.models.currentModelId, configId };
  }
  return { modelId: '', configId };
}

function extractModelsFromMetadata(created: Obj, init: Obj): AcpModelInfo[] {
  const fromSession = modelOptions(created.configOptions, created.models, false);
  const fromInit =
    fromSession.length > 0
      ? fromSession
      : modelOptions(init.configOptions, init.models ?? (isObj(init._meta) ? init._meta.models : undefined), false);
  if (fromInit.length > 0) {
    return fromInit.map((m) => ({
      id: m.value,
      ...(m.name && m.name !== m.value ? { name: m.name } : {}),
      ...(m.description ? { description: m.description } : {}),
    }));
  }
  const fallback =
    currentModelOf(created).modelId ||
    (isObj(init.models) && typeof init.models.currentModelId === 'string' ? init.models.currentModelId : '') ||
    (isObj(init.agentInfo) && typeof init.agentInfo.model === 'string' ? init.agentInfo.model : '');
  return fallback ? [{ id: fallback }] : [];
}

function extractPromptUsage(promptRes: unknown): { modelId?: string; inputTokens?: number; outputTokens?: number } {
  if (!isObj(promptRes)) return {};
  const meta = isObj(promptRes._meta) ? promptRes._meta : undefined;
  const tm = meta ? turnMeta(meta) : null;
  const modelId = tm?.modelId || (meta && typeof meta.model === 'string' ? meta.model : undefined);
  const usageObj = (meta && isObj(meta.usage) ? meta.usage : undefined) ?? (isObj(promptRes.usage) ? promptRes.usage : undefined);
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  if (usageObj) {
    const inp = usageObj.inputTokens ?? usageObj.input_tokens ?? usageObj.promptTokens ?? usageObj.prompt_tokens;
    const out = usageObj.outputTokens ?? usageObj.output_tokens ?? usageObj.completionTokens ?? usageObj.completion_tokens;
    if (typeof inp === 'number' && Number.isFinite(inp) && inp >= 0) inputTokens = Math.trunc(inp);
    if (typeof out === 'number' && Number.isFinite(out) && out >= 0) outputTokens = Math.trunc(out);
  }
  return {
    ...(modelId ? { modelId } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
  };
}

function buildOneshotPrompt(req: Pick<AcpOneshotRequest, 'system' | 'user' | 'maxOutputTokens' | 'jsonSchema'>): string {
  const sysParts = [req.system];
  if (req.maxOutputTokens && req.maxOutputTokens > 0) {
    sysParts.push(`Keep your response concise and within approximately ${req.maxOutputTokens} output tokens.`);
  }
  if (req.jsonSchema) {
    sysParts.push(
      'You MUST respond with ONLY a single valid JSON value conforming strictly to the following JSON Schema. Do not wrap the JSON in markdown code fences or add any commentary before or after it.',
      `JSON Schema:\n${JSON.stringify(req.jsonSchema)}`,
    );
  }
  return `${sysParts.join('\n\n')}\n\n${req.user}`;
}

/** What an agent said in its error answer: the message, and the data's
 * details when it gives them as text. */
export function acpSaid(e: RequestError): string {
  const d = e.data;
  const details = typeof d === 'string' ? d : isObj(d) && typeof d.details === 'string' ? d.details : '';
  const msg = e.message.trim();
  return details.trim() && details.trim() !== msg ? `${msg} (${details.trim()})` : msg;
}

// ---- Bounded Per-Kind Warm ACP Pool ----------------------------------------

interface WarmAcpWorker {
  readonly kind: string;
  readonly poolKey: string;
  readonly proc: AgentProcess;
  readonly conn: Conn;
  readonly sandbox: AcpSandbox;
  readonly init: Obj;
  readonly supportsClose: boolean;
  onNotification?: (method: string, params: unknown) => void;
  idleTimer?: ReturnType<typeof setTimeout>;
  watchingExit?: boolean;
  broken: boolean;
  teardown?: Promise<void>;
}

function workerPoolKey(argv: readonly string[], fingerprint: string): string {
  return `${JSON.stringify(argv)}\0${fingerprint}`;
}

async function destroyWorker(w: WarmAcpWorker): Promise<void> {
  if (w.teardown) return w.teardown;
  w.broken = true;
  w.onNotification = undefined;
  if (w.idleTimer) {
    clearTimeout(w.idleTimer);
    w.idleTimer = undefined;
  }
  w.teardown = (async () => {
    try {
      w.conn.close();
      await w.proc.stop(ACP_ONESHOT_TIMING).catch(() => {});
    } finally {
      w.sandbox.cleanup();
    }
  })();
  return w.teardown;
}

async function spawnInitializedWorker(o: {
  kind: string;
  argv: readonly string[];
  spec: ChatSpec;
  userEnv: Env;
  procs: AgentProcesses;
  client: { name: string; version: string };
  scratchRoot?: string;
  verified: VerifiedCredentials;
  logger: Logger;
  signal: AbortSignal;
}): Promise<WarmAcpWorker> {
  const sandbox = prepareAcpSandbox({
    kind: o.kind,
    spec: o.spec,
    userEnv: o.userEnv,
    scratchRoot: o.scratchRoot,
    verified: o.verified,
  });

  let proc: AgentProcess | undefined;
  let conn: Conn | undefined;
  let holder: WarmAcpWorker | undefined;

  try {
    proc = await o.procs.spawn([...o.argv], { cwd: sandbox.procCwd, env: sandbox.env });
    conn = new Conn(
      proc,
      {
        notification(method, params) {
          holder?.onNotification?.(method, params);
        },
        async request(method) {
          if (method === 'session/request_permission') {
            return { outcome: { outcome: 'cancelled' } };
          }
          throw RequestError.methodNotFound(method);
        },
      },
      { name: o.kind, logger: o.logger },
    );

    const init = (await conn.call(
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: o.client.name, version: o.client.version },
      },
      { signal: o.signal },
    )) as Obj;

    const caps = isObj(init.agentCapabilities) ? init.agentCapabilities : undefined;
    const sessCaps = caps && isObj(caps.sessionCapabilities) ? caps.sessionCapabilities : undefined;
    const supportsClose = Boolean(sessCaps?.close);

    holder = {
      kind: o.kind,
      poolKey: workerPoolKey(o.argv, sandbox.fingerprint),
      proc,
      conn,
      sandbox,
      init: isObj(init) ? init : {},
      supportsClose,
      broken: false,
    };
    return holder;
  } catch (e) {
    conn?.close();
    if (proc) await proc.stop(ACP_ONESHOT_TIMING).catch(() => {});
    sandbox.cleanup();
    if (o.signal.aborted) throw e;
    if (e instanceof Fail) throw e;
    const agent = `acp(${o.kind})`;
    if (e instanceof RequestError) {
      throw oneshotFail(e.code === RpcCode.AuthRequired ? OneshotCode.AuthRequired : OneshotCode.ProviderError, agent, acpSaid(e));
    }
    if (e instanceof ClosedError && proc) throw oneshotFail(OneshotCode.ProviderError, agent, stderrSaid(proc.stderr()), e.message);
    throw oneshotFail(OneshotCode.ProviderError, agent, (e as Error).message);
  }
}

export interface AcpWarmPoolOptions {
  /** How long an idle ACP process stays warm before automatic teardown (default 60_000 ms; <=0 disables pooling). */
  idleTimeoutMs?: number;
}

/** Strictly bounded warm pool for one-shot ACP processes:
 *  - At most 1 warm idle process per ACP kind.
 *  - Auto-exits after `idleTimeoutMs` (default 60s) via an unref'd timer.
 *  - Automatically drops & kills errored, timed-out, aborted, or exited processes.
 *  - Tears down every pooled process and cleans up every 0700 ephemeral home on `close()`. */
export class AcpWarmPool {
  readonly idleTimeoutMs: number;
  private readonly idle = new Map<string, WarmAcpWorker>();
  private readonly active = new Set<WarmAcpWorker>();
  private readonly pendingTeardowns = new Set<Promise<void>>();
  private closed = false;

  constructor(o: AcpWarmPoolOptions = {}) {
    this.idleTimeoutMs = o.idleTimeoutMs ?? DEFAULT_WARM_IDLE_MS;
  }

  /** Number of currently parked idle warm processes (at most 1 per kind). */
  get idleCount(): number {
    return this.idle.size;
  }

  /** Whether a warm idle process is currently parked for `kind`. */
  hasIdle(kind: string): boolean {
    return this.idle.has(kind);
  }

  private trackTeardown(w: WarmAcpWorker): Promise<void> {
    const p = destroyWorker(w).finally(() => {
      this.pendingTeardowns.delete(p);
    });
    this.pendingTeardowns.add(p);
    return p;
  }

  /** Acquires an initialized worker for `kind` (reusing the parked warm worker if
   * alive and its argv + credential fingerprint still match; otherwise spawns fresh). */
  async acquire(o: {
    kind: string;
    argv: readonly string[];
    spec: ChatSpec;
    userEnv: Env;
    procs: AgentProcesses;
    client: { name: string; version: string };
    scratchRoot?: string;
    logger: Logger;
    signal: AbortSignal;
  }): Promise<WarmAcpWorker> {
    o.signal.throwIfAborted();
    // Always re-verify credentials first so logout / symlink tampering / token refresh
    // immediately invalidates any parked worker without reusing stale auth.
    let verified: VerifiedCredentials;
    try {
      verified = inspectAcpCredentials(o.kind, o.userEnv);
    } catch (e) {
      await this.evict(o.kind);
      throw e;
    }

    const wantKey = workerPoolKey(o.argv, verified.fingerprint);
    const parked = this.idle.get(o.kind);
    if (parked) {
      this.idle.delete(o.kind);
      if (parked.idleTimer) {
        clearTimeout(parked.idleTimer);
        parked.idleTimer = undefined;
      }
      if (!this.closed && !parked.broken && !parked.conn.ended && !parked.proc.gone && parked.poolKey === wantKey) {
        this.active.add(parked);
        return parked;
      }
      await this.trackTeardown(parked);
    }

    const fresh = await spawnInitializedWorker({ ...o, verified });
    if (this.closed) {
      await this.trackTeardown(fresh);
      throw new Fail('cancelled', 499, 'ACP warm pool is closed');
    }
    this.active.add(fresh);
    return fresh;
  }

  /** Releases a checked-out worker: parks it (at most 1 idle per kind) if healthy
   * and pooling is active; otherwise tears it down immediately. */
  async release(w: WarmAcpWorker, healthy: boolean): Promise<void> {
    this.active.delete(w);
    w.onNotification = undefined;
    const canPark =
      healthy && !this.closed && this.idleTimeoutMs > 0 && !w.broken && !w.conn.ended && !w.proc.gone && !this.idle.has(w.kind);

    if (!canPark) {
      await this.trackTeardown(w);
      return;
    }

    this.idle.set(w.kind, w);
    const evictIfSame = () => {
      if (this.idle.get(w.kind) !== w) return;
      this.idle.delete(w.kind);
      void this.trackTeardown(w);
    };

    const timer = setTimeout(evictIfSame, this.idleTimeoutMs);
    timer.unref?.();
    w.idleTimer = timer;

    // Immediately drop & clean up if the parked process dies on its own (attached once per worker).
    if (!w.watchingExit) {
      w.watchingExit = true;
      void w.conn.closed.then(evictIfSame, evictIfSame);
      void w.proc.exited.then(evictIfSame, evictIfSame);
    }
  }

  /** Evicts and tears down the parked idle worker for `kind` (or all kinds if omitted). */
  async evict(kind?: string): Promise<void> {
    const victims: WarmAcpWorker[] = [];
    if (kind !== undefined) {
      const w = this.idle.get(kind);
      if (w) {
        this.idle.delete(kind);
        victims.push(w);
      }
    } else {
      for (const w of this.idle.values()) victims.push(w);
      this.idle.clear();
    }
    await Promise.allSettled(victims.map((w) => this.trackTeardown(w)));
  }

  /** Tears down all idle and active pooled processes and removes all ephemeral homes. */
  async close(): Promise<void> {
    this.closed = true;
    const victims: WarmAcpWorker[] = [...this.idle.values(), ...this.active.values()];
    this.idle.clear();
    this.active.clear();
    await Promise.allSettled([...victims.map((w) => this.trackTeardown(w)), ...this.pendingTeardowns]);
  }
}

// ---- Shared Execution & Public Entrypoints ---------------------------------

async function acquireWorker(
  req: Pick<AcpOneshotRequest, 'kind' | 'argv' | 'spec' | 'userEnv' | 'procs' | 'client' | 'scratchRoot' | 'pool' | 'logger'>,
  signal: AbortSignal,
): Promise<{ worker: WarmAcpWorker; pooled: boolean }> {
  if (req.pool) {
    const worker = await req.pool.acquire({ ...req, signal });
    return { worker, pooled: true };
  }
  const verified = inspectAcpCredentials(req.kind, req.userEnv);
  const worker = await spawnInitializedWorker({ ...req, verified, signal });
  return { worker, pooled: false };
}

async function releaseWorker(pool: AcpWarmPool | undefined, worker: WarmAcpWorker, pooled: boolean, healthy: boolean): Promise<void> {
  if (pooled && pool) {
    await pool.release(worker, healthy);
  } else {
    await destroyWorker(worker);
  }
}

async function selectPlanMode(conn: Conn, sessionId: string, created: Obj, signal: AbortSignal): Promise<void> {
  const cfg = configOptions(created.configOptions);
  const modeOpt = cfg ? optionOf(cfg, 'mode') : undefined;
  if (modeOpt && modeOpt.options.some((o) => o.value === 'plan')) {
    if (modeOpt.currentValue !== 'plan') {
      await conn.call('session/set_config_option', { sessionId, configId: modeOpt.id, value: 'plan' }, { signal }).catch(() => {});
    }
    return;
  }
  const modes = isObj(created.modes) && Array.isArray(created.modes.availableModes) ? created.modes.availableModes : [];
  const planMode = modes.find((m) => isObj(m) && str(m.id) === 'plan');
  if (planMode && str(created.modes && isObj(created.modes) ? created.modes.currentModeId : undefined) !== 'plan') {
    await conn.call('session/set_mode', { sessionId, modeId: 'plan' }, { signal }).catch(() => {});
  }
}

export async function runAcpOneshot(req: AcpOneshotRequest): Promise<AcpOneshotResult> {
  req.signal.throwIfAborted();
  const agent = `acp(${req.kind})`;
  let worker: WarmAcpWorker | undefined;
  let pooled = false;
  let sessionCwd: string | undefined;
  const chunks: string[] = [];
  let sessionId = '';
  let healthy = false;

  try {
    const acquired = await acquireWorker(req, req.signal);
    worker = acquired.worker;
    pooled = acquired.pooled;
    sessionCwd = makeScratchDir('ai-acp-sess-', req.scratchRoot);

    let activeModel = '';
    worker.onNotification = (method, params) => {
      if (method !== 'session/update') return;
      const piece = extractUpdateText(params, sessionId || undefined);
      if (piece) chunks.push(piece);
      if (isObj(params) && (!sessionId || params.sessionId === sessionId) && isObj(params.update)) {
        if (params.update.sessionUpdate === 'config_option_update') {
          const cfg = configOptions(params.update.configOptions);
          const m = cfg ? optionOf(cfg, 'model') : undefined;
          if (m?.currentValue) activeModel = m.currentValue;
        }
      }
    };

    const created = (await worker.conn.call(
      'session/new',
      {
        cwd: sessionCwd,
        mcpServers: [],
        ...(req.spec.newSessionMeta ? { _meta: req.spec.newSessionMeta } : {}),
      },
      { signal: req.signal },
    )) as Obj;

    sessionId = str(created.sessionId) ?? '';
    if (!sessionId) throw oneshotFail(OneshotCode.ProviderError, agent, '', 'empty sessionId');

    const { modelId: defaultModel, configId: modelConfigId } = currentModelOf(created);
    if (defaultModel && !activeModel) activeModel = defaultModel;

    await selectPlanMode(worker.conn, sessionId, created, req.signal);

    if (req.model && req.model !== activeModel) {
      const setRes = await worker.conn
        .call('session/set_config_option', { sessionId, configId: modelConfigId, value: req.model }, { signal: req.signal })
        .catch(() => undefined);
      if (setRes !== undefined) {
        const updated = isObj(setRes) ? configOptions(setRes.configOptions) : null;
        const updatedModel = updated ? optionOf(updated, 'model')?.currentValue : undefined;
        activeModel = updatedModel || req.model;
      }
    }

    const promptRes = await worker.conn.call(
      'session/prompt',
      {
        sessionId,
        prompt: [{ type: 'text', text: buildOneshotPrompt(req) }],
      },
      { signal: req.signal },
    );

    const rawText = chunks.join('').trim();
    if (!rawText) throw oneshotFail(OneshotCode.ProviderError, agent, '', 'empty response');

    let text = rawText;
    if (req.jsonSchema) {
      const extracted = extractAndValidateJson(rawText, req.jsonSchema);
      if (!extracted) {
        throw oneshotFail(OneshotCode.ProviderError, agent, '', 'response did not match required JSON schema');
      }
      text = extracted;
    }

    const usage = extractPromptUsage(promptRes);
    const reportedModel = usage.modelId || activeModel || req.model || req.kind;
    healthy = true;
    return {
      text,
      model: reportedModel,
      ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
      ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
    };
  } catch (e) {
    healthy = false;
    if (req.signal.aborted) throw e;
    if (e instanceof Fail) throw e;
    // The agent's error answer: the protocol's code says a sign-in is
    // needed (as the chat adapter reads it: acp/session.ts callError);
    // ACP has none for a usage limit, whose text the agent's message is.
    if (e instanceof RequestError) {
      throw oneshotFail(e.code === RpcCode.AuthRequired ? OneshotCode.AuthRequired : OneshotCode.ProviderError, agent, acpSaid(e));
    }
    // The agent ended: its last words on its standard error.
    if (e instanceof ClosedError && worker) {
      throw oneshotFail(OneshotCode.ProviderError, agent, stderrSaid(worker.proc.stderr()), e.message);
    }
    throw oneshotFail(OneshotCode.ProviderError, agent, (e as Error).message);
  } finally {
    if (worker) {
      worker.onNotification = undefined;
      if (sessionId && worker.supportsClose && !worker.conn.ended && !req.signal.aborted) {
        try {
          await worker.conn.call('session/close', { sessionId }, { ms: 2_000 });
        } catch {
          healthy = false;
        }
      }
      await releaseWorker(req.pool, worker, pooled, healthy && !req.signal.aborted);
    }
    if (sessionCwd) rmSync(sessionCwd, { recursive: true, force: true });
  }
}

/** Queries available models from an ACP agent's `session/new` / `initialize`
 * metadata under the exact same isolation sandbox, without sending any prompt. */
export async function listAcpModels(req: AcpModelsRequest): Promise<AcpModelInfo[]> {
  req.signal.throwIfAborted();
  const agent = `acp(${req.kind}): models`;
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(MODELS_TIMEOUT_MS)]);
  let worker: WarmAcpWorker | undefined;
  let pooled = false;
  let sessionCwd: string | undefined;
  let sessionId = '';
  let healthy = false;

  try {
    const acquired = await acquireWorker(req, signal);
    worker = acquired.worker;
    pooled = acquired.pooled;
    sessionCwd = makeScratchDir('ai-acp-models-', req.scratchRoot);

    const created = (await worker.conn.call(
      'session/new',
      {
        cwd: sessionCwd,
        mcpServers: [],
        ...(req.spec.newSessionMeta ? { _meta: req.spec.newSessionMeta } : {}),
      },
      { signal },
    )) as Obj;

    sessionId = str(created.sessionId) ?? '';
    const models = extractModelsFromMetadata(isObj(created) ? created : {}, worker.init);
    healthy = true;
    return models;
  } catch (e) {
    healthy = false;
    if (req.signal.aborted) throw e;
    if (signal.aborted || e instanceof TimeoutError) throw new Fail('timeout', 504, `${req.kind}: no model list in time`);
    if (e instanceof Fail) throw e;
    if (e instanceof RequestError) {
      throw oneshotFail(e.code === RpcCode.AuthRequired ? OneshotCode.AuthRequired : OneshotCode.ProviderError, agent, acpSaid(e));
    }
    if (e instanceof ClosedError && worker) {
      throw oneshotFail(OneshotCode.ProviderError, agent, stderrSaid(worker.proc.stderr()), e.message);
    }
    throw oneshotFail(OneshotCode.ProviderError, agent, (e as Error).message);
  } finally {
    if (worker) {
      worker.onNotification = undefined;
      if (sessionId && worker.supportsClose && !worker.conn.ended && !signal.aborted) {
        try {
          await worker.conn.call('session/close', { sessionId }, { ms: 2_000 });
        } catch {
          healthy = false;
        }
      }
      await releaseWorker(req.pool, worker, pooled, healthy && !signal.aborted);
    }
    if (sessionCwd) rmSync(sessionCwd, { recursive: true, force: true });
  }
}

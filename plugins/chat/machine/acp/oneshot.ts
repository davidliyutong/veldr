// One-shot isolated ACP runner for Hub AI Assistant subscriptions (Kimi Code,
// Grok, Antigravity). Bypasses Chat sessions, chat.db journal, project env, and
// Vault injection; runs file-credential CLIs inside a verified Ephemeral-Home
// Credential Sandbox (0700 temp home, lstat + O_NOFOLLOW 0600 credential copy,
// explicit empty MCP/hooks configs), reuses an initialized ACP process across
// consecutive calls via a bounded per-kind 60s warm pool, and denies every
// agent permission and unknown RPC request.
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { FileTooLarge, NotRegular, readRegularSync } from '../../../../backend/shared/host/regular.ts';
import type { Logger } from '../../../../backend/shared/lib/log.ts';
import { ExitController, type ExitReason } from '../../../../backend/shared/lib/process-lifecycle.ts';
import { agyUsageModel } from '../../../../backend/machine/agents/agyUsage.ts';
import type { ChatSpec } from '../../../../backend/shared/agents/kinds.ts';
import { Fail } from '../../../../backend/shared/lib/fail.ts';
import { AgentProcesses, type AgentProcess, type StopTiming } from '../agentproc.ts';
import { compileHarnessPlan } from '../../shared/harness/index.ts';
import { agentEnv, type Env } from '../host/env.ts';
import { buildOneshotPrompt, extractAndValidateJson } from '../oneshot-text.ts';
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

/** Opens src non-blocking with O_NOFOLLOW + fstat + bounded read (no symlinks,
 * FIFOs, directories, or unbounded reads). Throws 503 auth_required when missing
 * or 503 isolation_failed on symlinks, directories, empty/oversized, or read errors. */
export function readVerifiedCredentialFile(src: string, label: string): Buffer {
  let bytes: Buffer | null;
  try {
    bytes = readRegularSync(src, MAX_CREDENTIAL_BYTES, { noFollow: true });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOTDIR') {
      throw new Fail('auth_required', 503, `${label} is missing; file-backed login is required`);
    }
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw new Fail('isolation_failed', 503, `${label} must be a regular file, not a symlink`);
    }
    if (e instanceof NotRegular) {
      throw new Fail('isolation_failed', 503, `${label} must be a regular file`);
    }
    if (e instanceof FileTooLarge) {
      throw new Fail('isolation_failed', 503, `${label} is empty or exceeds size limit`);
    }
    throw new Fail('isolation_failed', 503, `failed to read ${label} for isolated run`);
  }
  if (bytes === null) {
    throw new Fail('auth_required', 503, `${label} is missing; file-backed login is required`);
  }
  if (bytes.length === 0) {
    throw new Fail('isolation_failed', 503, `${label} is empty or exceeds size limit`);
  }
  return bytes;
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
    const harness = compileHarnessPlan({
      kind: o.kind,
      surface: 'oneshot',
      cwd: procCwd,
      coreConfig: {},
      managed: null,
    });
    if (harness.acp?.env) Object.assign(env, harness.acp.env);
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

    const cleanupLifecycle = new ExitController();
    return {
      mode: profile.mode,
      root,
      procCwd,
      ephemeralHome,
      env,
      fingerprint: verified.fingerprint,
      cleanup() {
        cleanupLifecycle.stopSync('stopped', () => {
          rmSync(root, { recursive: true, force: true });
        });
      },
    };
  } catch (e) {
    rmSync(root, { recursive: true, force: true });
    if (e instanceof Fail) throw e;
    throw new Fail('isolation_failed', 503, `${o.kind} failed to stage isolated ephemeral home`);
  }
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
  readonly lifecycle: ExitController;
  onNotification?: (method: string, params: unknown) => void;
}

interface IdleAcpEntry {
  readonly worker: WarmAcpWorker;
  readonly cancelIdle: () => void;
}

function workerPoolKey(argv: readonly string[], fingerprint: string): string {
  return `${JSON.stringify(argv)}\0${fingerprint}`;
}

function destroyWorker(w: WarmAcpWorker, reason: ExitReason = 'stopped'): Promise<void> {
  w.onNotification = undefined;
  return w.lifecycle.stop(reason, async () => {
    try {
      w.conn.close();
      await w.proc.stop(ACP_ONESHOT_TIMING).catch(() => {});
    } finally {
      w.sandbox.cleanup();
    }
  });
}

function classifyAcpError(
  e: unknown,
  opts: {
    agent: string;
    proc?: AgentProcess;
    callerSignal: AbortSignal;
    signal?: AbortSignal;
    timeoutMessage?: string;
  },
): unknown {
  if (opts.callerSignal.aborted) return e;
  if (opts.timeoutMessage && ((opts.signal && opts.signal.aborted) || e instanceof TimeoutError)) {
    return new Fail('timeout', 504, opts.timeoutMessage);
  }
  if (e instanceof Fail) return e;
  // The agent's error answer: the protocol's code says a sign-in is
  // needed (as the chat adapter reads it: acp/session.ts callError);
  // ACP has none for a usage limit, whose text the agent's message is.
  if (e instanceof RequestError) {
    return oneshotFail(e.code === RpcCode.AuthRequired ? OneshotCode.AuthRequired : OneshotCode.ProviderError, opts.agent, acpSaid(e));
  }
  // The agent ended: its last words on its standard error.
  if (e instanceof ClosedError && opts.proc) {
    return oneshotFail(OneshotCode.ProviderError, opts.agent, stderrSaid(opts.proc.stderr()), e.message);
  }
  return oneshotFail(OneshotCode.ProviderError, opts.agent, (e as Error).message);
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
    proc = await o.procs.spawn([...o.argv], { cwd: sandbox.procCwd, env: sandbox.env, signal: o.signal, drain: ACP_ONESHOT_TIMING.drain });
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
      lifecycle: new ExitController(),
    };
    return holder;
  } catch (e) {
    conn?.close();
    if (proc) await proc.stop(ACP_ONESHOT_TIMING).catch(() => {});
    sandbox.cleanup();
    throw classifyAcpError(e, { agent: `acp(${o.kind})`, proc, callerSignal: o.signal });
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
  private readonly idle = new Map<string, IdleAcpEntry>();
  private readonly active = new Set<WarmAcpWorker>();
  private readonly starting = new Set<Promise<unknown>>();
  private readonly pendingTeardowns = new Set<Promise<void>>();
  private readonly lifecycle = new ExitController();

  constructor(o: AcpWarmPoolOptions = {}) {
    this.idleTimeoutMs = o.idleTimeoutMs ?? DEFAULT_WARM_IDLE_MS;
  }

  private closedError(): Fail {
    return new Fail('cancelled', 499, 'ACP warm pool is closed');
  }

  /** Number of currently parked idle warm processes (at most 1 per kind). */
  get idleCount(): number {
    return this.idle.size;
  }

  /** Whether a warm idle process is currently parked for `kind`. */
  hasIdle(kind: string): boolean {
    return this.idle.has(kind);
  }

  private trackTeardown(w: WarmAcpWorker, reason: ExitReason): Promise<void> {
    const p = destroyWorker(w, reason).finally(() => {
      this.pendingTeardowns.delete(p);
    });
    this.pendingTeardowns.add(p);
    return p;
  }

  private evictIdleWorker(w: WarmAcpWorker, reason: ExitReason): void {
    const entry = this.idle.get(w.kind);
    if (!entry || entry.worker !== w) return;
    this.idle.delete(w.kind);
    entry.cancelIdle();
    void this.trackTeardown(w, reason);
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
    if (!this.lifecycle.running) throw this.closedError();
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
      parked.cancelIdle();
      const { worker } = parked;
      if (this.lifecycle.running && worker.lifecycle.running && !worker.conn.ended && !worker.proc.gone && worker.poolKey === wantKey) {
        this.active.add(worker);
        return worker;
      }
      await this.trackTeardown(worker, 'stopped');
      if (!this.lifecycle.running) throw this.closedError();
    }

    const ac = new AbortController();
    const cancelOnClose = this.lifecycle.addDisposer(() => ac.abort());
    const spawn = spawnInitializedWorker({ ...o, verified, signal: AbortSignal.any([o.signal, ac.signal]) });
    this.starting.add(spawn);
    let fresh: WarmAcpWorker;
    try {
      fresh = await spawn;
    } catch (e) {
      if (ac.signal.aborted && !o.signal.aborted) {
        throw this.closedError();
      }
      throw e;
    } finally {
      this.starting.delete(spawn);
      cancelOnClose();
    }
    if (!this.lifecycle.running) {
      await this.trackTeardown(fresh, 'stopped');
      throw this.closedError();
    }
    // Watch unexpected exit once per pooled worker so a parked process that dies
    // on its own is evicted and its sandbox cleaned up immediately.
    const onUnexpectedExit = () => this.evictIdleWorker(fresh, 'exited');
    void fresh.conn.closed.then(onUnexpectedExit, onUnexpectedExit);
    void fresh.proc.exited.then(onUnexpectedExit, onUnexpectedExit);
    this.active.add(fresh);
    return fresh;
  }

  /** Releases a checked-out worker: parks it (at most 1 idle per kind) if healthy
   * and pooling is active; otherwise tears it down immediately. */
  async release(w: WarmAcpWorker, healthy: boolean, reason: ExitReason = 'stopped'): Promise<void> {
    this.active.delete(w);
    w.onNotification = undefined;
    const canPark =
      healthy &&
      this.lifecycle.running &&
      this.idleTimeoutMs > 0 &&
      w.lifecycle.running &&
      !w.conn.ended &&
      !w.proc.gone &&
      !this.idle.has(w.kind);

    if (!canPark) {
      await this.trackTeardown(w, reason);
      return;
    }

    const cancelIdle = w.lifecycle.setTimeout(() => this.evictIdleWorker(w, 'timeout'), this.idleTimeoutMs, { unref: true });
    this.idle.set(w.kind, { worker: w, cancelIdle });
  }

  /** Evicts and tears down the parked idle worker for `kind` (or all kinds if omitted). */
  async evict(kind?: string): Promise<void> {
    const victims: WarmAcpWorker[] = [];
    if (kind !== undefined) {
      const entry = this.idle.get(kind);
      if (entry) {
        this.idle.delete(kind);
        entry.cancelIdle();
        victims.push(entry.worker);
      }
    } else {
      for (const entry of this.idle.values()) {
        entry.cancelIdle();
        victims.push(entry.worker);
      }
      this.idle.clear();
    }
    await Promise.allSettled(victims.map((w) => this.trackTeardown(w, 'stopped')));
  }

  /** Tears down all idle, active, and starting pooled processes and removes all ephemeral homes. */
  async close(): Promise<void> {
    await this.lifecycle.stop('stopped', async () => {
      const victims: WarmAcpWorker[] = [];
      for (const entry of this.idle.values()) {
        entry.cancelIdle();
        victims.push(entry.worker);
      }
      this.idle.clear();
      for (const w of this.active) victims.push(w);
      this.active.clear();
      await Promise.allSettled([...victims.map((w) => this.trackTeardown(w, 'stopped')), ...this.starting, ...this.pendingTeardowns]);
    });
    if (this.pendingTeardowns.size > 0) {
      await Promise.allSettled([...this.pendingTeardowns]);
    }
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

async function releaseWorker(
  pool: AcpWarmPool | undefined,
  worker: WarmAcpWorker,
  pooled: boolean,
  healthy: boolean,
  reason: ExitReason,
): Promise<void> {
  if (pooled && pool) {
    await pool.release(worker, healthy, reason);
  } else {
    await destroyWorker(worker, reason);
  }
}

async function withAcpSession<T>(
  req: Pick<AcpOneshotRequest, 'kind' | 'argv' | 'spec' | 'userEnv' | 'procs' | 'client' | 'scratchRoot' | 'pool' | 'logger'>,
  opts: {
    agent: string;
    cwdPrefix: string;
    callerSignal: AbortSignal;
    signal: AbortSignal;
    timeoutMessage?: string;
  },
  run: (ctx: { worker: WarmAcpWorker; sessionCwd: string; setSessionId: (id: string) => void }) => Promise<T>,
): Promise<T> {
  opts.callerSignal.throwIfAborted();
  let worker: WarmAcpWorker | undefined;
  let pooled = false;
  let sessionCwd: string | undefined;
  let sessionId = '';
  let healthy = false;

  try {
    const acquired = await acquireWorker(req, opts.signal);
    worker = acquired.worker;
    pooled = acquired.pooled;
    sessionCwd = makeScratchDir(opts.cwdPrefix, req.scratchRoot);
    const result = await run({
      worker,
      sessionCwd,
      setSessionId(id: string) {
        sessionId = id;
      },
    });
    healthy = true;
    return result;
  } catch (e) {
    healthy = false;
    throw classifyAcpError(e, {
      agent: opts.agent,
      proc: worker?.proc,
      callerSignal: opts.callerSignal,
      signal: opts.signal,
      timeoutMessage: opts.timeoutMessage,
    });
  } finally {
    if (worker) {
      worker.onNotification = undefined;
      if (sessionId && worker.supportsClose && !worker.conn.ended && !opts.signal.aborted) {
        try {
          await worker.conn.call('session/close', { sessionId }, { ms: 2_000 });
        } catch {
          healthy = false;
        }
      }
      const exitReason: ExitReason = opts.callerSignal.aborted ? 'aborted' : opts.signal.aborted ? 'timeout' : 'stopped';
      await releaseWorker(req.pool, worker, pooled, healthy && !opts.signal.aborted, exitReason);
    }
    if (sessionCwd) rmSync(sessionCwd, { recursive: true, force: true });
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
  const agent = `acp(${req.kind})`;
  return withAcpSession(
    req,
    { agent, cwdPrefix: 'ai-acp-sess-', callerSignal: req.signal, signal: req.signal },
    async ({ worker, sessionCwd, setSessionId }) => {
      const chunks: string[] = [];
      let sessionId = '';
      let activeModel = '';
      let currentOptions: ReturnType<typeof configOptions> = null;
      worker.onNotification = (method, params) => {
        if (method !== 'session/update') return;
        const piece = extractUpdateText(params, sessionId || undefined);
        if (piece) chunks.push(piece);
        if (isObj(params) && (!sessionId || params.sessionId === sessionId) && isObj(params.update)) {
          if (params.update.sessionUpdate === 'config_option_update') {
            const cfg = configOptions(params.update.configOptions);
            if (cfg) currentOptions = cfg;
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
      setSessionId(sessionId);
      if (!sessionId) throw oneshotFail(OneshotCode.ProviderError, agent, '', 'empty sessionId');

      const { modelId: defaultModel, configId: modelConfigId } = currentModelOf(created);
      currentOptions ??= configOptions(created.configOptions);
      if (defaultModel && !activeModel) activeModel = defaultModel;

      await selectPlanMode(worker.conn, sessionId, created, req.signal);

      if (req.model && req.model !== activeModel) {
        const setRes = await worker.conn
          .call('session/set_config_option', { sessionId, configId: modelConfigId, value: req.model }, { signal: req.signal })
          .catch(() => undefined);
        if (setRes !== undefined) {
          const updated = isObj(setRes) ? configOptions(setRes.configOptions) : null;
          if (updated) currentOptions = updated;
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
      let reportedModel = usage.modelId || activeModel || req.model || req.kind;
      if (req.kind === 'agy') {
        const level = currentOptions?.find((o) => o.id === 'thought_level' || o.category === 'thought_level');
        const models = modelOptions(undefined, created.models ?? worker.init.models, false);
        // A level from the legacy capture can locate a model but cannot
        // override the efforts declared for it by this agent.
        const candidate = agyUsageModel(
          reportedModel,
          level?.options.map((o) => o.value),
        );
        const declared =
          models.find((m) => m.value === reportedModel)?.efforts ??
          models.find((m) => m.value === candidate)?.efforts ??
          models.find((m) => m.efforts && agyUsageModel(reportedModel, m.efforts) === m.value)?.efforts;
        reportedModel = declared ? agyUsageModel(reportedModel, declared) : candidate;
      }
      return {
        text,
        model: reportedModel,
        ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
        ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
      };
    },
  );
}

/** Queries available models from an ACP agent's `session/new` / `initialize`
 * metadata under the exact same isolation sandbox, without sending any prompt. */
export async function listAcpModels(req: AcpModelsRequest): Promise<AcpModelInfo[]> {
  req.signal.throwIfAborted();
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(MODELS_TIMEOUT_MS)]);
  return withAcpSession(
    req,
    {
      agent: `acp(${req.kind}): models`,
      cwdPrefix: 'ai-acp-models-',
      callerSignal: req.signal,
      signal,
      timeoutMessage: `${req.kind}: no model list in time`,
    },
    async ({ worker, sessionCwd, setSessionId }) => {
      const created = (await worker.conn.call(
        'session/new',
        {
          cwd: sessionCwd,
          mcpServers: [],
          ...(req.spec.newSessionMeta ? { _meta: req.spec.newSessionMeta } : {}),
        },
        { signal },
      )) as Obj;

      setSessionId(str(created.sessionId) ?? '');
      return extractModelsFromMetadata(isObj(created) ? created : {}, worker.init);
    },
  );
}

// One-shot isolated Codex app-server runner for Hub AI Assistant subscriptions.
// Strictly requires an isolated ephemeral 0700 CODEX_HOME carrying a verified
// regular-file 0600 copy of auth.json (refusing to spawn if auth.json is
// missing, a symlink, or unreadable — never falling back to the user's real
// CODEX_HOME or ~/.codex), CLI -c feature/MCP/hook/tool lockdown flags, an
// ephemeral thread (ephemeral: true), read-only sandbox with no network or
// environment access, untrusted approval policy refusing every tool or MCP
// request, empty 0700 scratch directory, and graceful shutdown so no rollouts,
// config.toml mutations, or shell snapshots remain on disk. The models Codex
// offers are read the same way (listCodexModels: model/list, no thread started).
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileTooLarge, NotRegular, readRegularSync } from '../../../../backend/shared/host/regular.ts';
import type { Logger } from '../../../../backend/shared/lib/log.ts';
import type { ChatSpec } from '../../../../backend/shared/agents/kinds.ts';
import { Fail } from '../../../../backend/shared/lib/fail.ts';
import { AgentProcesses, type AgentProcess, type StopTiming } from '../agentproc.ts';
import { compileCodexCliFlags, compileHarnessPlan } from '../../shared/harness/index.ts';
import { agentEnv, type Env } from '../host/env.ts';
import { httpStatusCode, OneshotCode, oneshotFail, stderrSaid } from '../oneshotfail.ts';
import type { CodexErrorInfo, RateLimitReachedType, ThreadStartParams, TurnError, TurnStartParams } from './appserver.gen.ts';
import { httpStatusOf, unauthorized } from './mapping.ts';
import { Conn } from './rpc.ts';
import { initialize, listModels, refuse } from './session.ts';

const CODEX_ONESHOT_TIMING: StopTiming = { grace: 2000, term: 5000, drain: 1000 };
/** The agent's name in the failures' messages. */
const AGENT = 'codex';

/** The codexErrorInfo kinds a failure's code is read from. */
const CodexError = {
  UsageLimitExceeded: 'usageLimitExceeded',
  RateLimitExceeded: 'rateLimitExceeded',
} as const satisfies Record<string, CodexErrorInfo>;

/** The limits a rate limit snapshot says were reached that are the
 * account's credit, not a window that comes back. */
const CREDITS_DEPLETED: readonly RateLimitReachedType[] = ['workspace_owner_credits_depleted', 'workspace_member_credits_depleted'];

/** The code of a failed turn, from what Codex states: its error's
 * codexErrorInfo (a refused sign-in as the chat adapter reads it:
 * mapping.ts unauthorized; a usage or rate limit; the endpoint's HTTP
 * status) and the limit its rate limit snapshot says was reached (credits
 * depleted is the quota); anything else is provider_error. */
export function codexFailureCode(e: TurnError | null | undefined, reached?: RateLimitReachedType | null): OneshotCode {
  const info = e?.codexErrorInfo;
  if (unauthorized(info)) return OneshotCode.AuthRequired;
  if (info === CodexError.UsageLimitExceeded || info === CodexError.RateLimitExceeded) {
    return reached && CREDITS_DEPLETED.includes(reached) ? OneshotCode.QuotaExceeded : OneshotCode.RateLimited;
  }
  return httpStatusCode(httpStatusOf(info)) ?? OneshotCode.ProviderError;
}

/** What Codex said of a failed turn: its message, and its additional
 * details when it has them. */
export function codexSaid(e: TurnError | null | undefined): string {
  if (!e) return '';
  const more = typeof e.additionalDetails === 'string' ? e.additionalDetails.trim() : '';
  const msg = typeof e.message === 'string' ? e.message.trim() : '';
  return more && more !== msg ? `${msg} (${more})` : msg;
}

/** CLI -c overrides passed to `codex app-server` so user MCP servers, apps,
 * plugins, hooks, shell/browser/computer-use tools, and shell snapshots are
 * disabled at process startup. Compiled via AgentHarnessCompiler's TOML flag
 * encoder. */
const CODEX_ISOLATION_FLAGS: readonly string[] = compileCodexCliFlags({
  mcp_servers: {},
  notify: [],
  'features.apps': false,
  'features.plugins': false,
  'features.remote_plugin': false,
  'features.hooks': false,
  'features.shell_snapshot': false,
  'features.shell_tool': false,
  'features.unified_exec': false,
  'features.computer_use': false,
  'features.browser_use': false,
  'features.in_app_browser': false,
  'features.skill_search': false,
  'features.goals': false,
});

export interface CodexOneshotRequest {
  argv: readonly string[];
  spec: ChatSpec;
  userEnv: Env;
  procs: AgentProcesses;
  client: { name: string; version: string };
  system: string;
  user: string;
  model?: string;
  /** Optional caller budget policy. Refuse a substituted model before sending any input. */
  exactLowEffort?: boolean;
  jsonSchema?: Record<string, unknown>;
  /** Parent directory for ephemeral 0700 scratch cwds (defaults to OS tmpdir). */
  scratchRoot?: string;
  logger: Logger;
  signal: AbortSignal;
}

export interface CodexOneshotResult {
  text: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Whether v is a TurnError (it has its message). */
function isTurnError(v: unknown): v is TurnError {
  return isObj(v) && typeof v.message === 'string';
}

function makeScratchDir(root?: string): string {
  const parent = root || tmpdir();
  if (root) {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') chmodSync(parent, 0o700);
  }
  const dir = mkdtempSync(join(parent, 'ai-codex-'));
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
  return dir;
}

const MAX_CODEX_AUTH_BYTES = 1 << 20;

/** Builds an isolated ephemeral 0700 CODEX_HOME containing only a verified
 * regular-file 0600 copy of the user's auth.json. Refuses to start (never
 * falls back to the user's real CODEX_HOME or ~/.codex) if auth.json is
 * missing, is a symlink, is not a regular file, exceeds MAX_CODEX_AUTH_BYTES,
 * or fails to copy. */
function prepareIsolatedCodexHome(userEnv: Env, scratchDir: string): string {
  const userHome = userEnv.HOME || homedir();
  const realCodexHome = userEnv.CODEX_HOME || join(userHome, '.codex');
  const realAuth = join(realCodexHome, 'auth.json');

  let authBytes: Buffer | null;
  try {
    authBytes = readRegularSync(realAuth, MAX_CODEX_AUTH_BYTES, { noFollow: true });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOTDIR') {
      throw new Fail('auth_required', 503, 'codex isolated auth.json is missing; file-backed login is required');
    }
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw new Fail('isolation_failed', 503, 'codex auth.json must be a regular file, not a symlink');
    }
    if (e instanceof NotRegular) {
      throw new Fail('isolation_failed', 503, 'codex auth.json must be a regular file');
    }
    if (e instanceof FileTooLarge) {
      throw new Fail('isolation_failed', 503, 'codex auth.json is empty or exceeds size limit');
    }
    throw new Fail('isolation_failed', 503, 'codex failed to read auth.json for isolated run');
  }
  if (authBytes === null) {
    throw new Fail('auth_required', 503, 'codex isolated auth.json is missing; file-backed login is required');
  }
  if (authBytes.length === 0) {
    throw new Fail('isolation_failed', 503, 'codex auth.json is empty or exceeds size limit');
  }

  const codexHome = join(scratchDir, '.codex-home');
  try {
    mkdirSync(codexHome, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') chmodSync(codexHome, 0o700);
    const dstAuth = join(codexHome, 'auth.json');
    writeFileSync(dstAuth, authBytes, { mode: 0o600 });
    if (process.platform !== 'win32') chmodSync(dstAuth, 0o600);
  } catch {
    throw new Fail('isolation_failed', 503, 'codex failed to stage isolated CODEX_HOME');
  }
  return codexHome;
}

/** Makes the scratch root and its empty working directory. */
function makeScratch(root?: string): { scratchRoot: string; workCwd: string } {
  const scratchRoot = makeScratchDir(root);
  const workCwd = join(scratchRoot, 'cwd');
  mkdirSync(workCwd, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(workCwd, 0o700);
  return { scratchRoot, workCwd };
}

/** Starts the app-server in workCwd with a mandatory isolated CODEX_HOME and
 * lockdown flags. Always refuses to spawn if isolated CODEX_HOME cannot be
 * staged from a verified regular-file auth.json. */
function spawnIsolated(
  req: Pick<CodexOneshotRequest, 'argv' | 'spec' | 'userEnv' | 'procs' | 'signal'>,
  scratchRoot: string,
  workCwd: string,
): Promise<AgentProcess> {
  const codexHome = prepareIsolatedCodexHome(req.userEnv, scratchRoot);
  const env = agentEnv(req.userEnv, req.spec.env, workCwd);
  env.CODEX_HOME = codexHome;
  const argv = [...req.argv];
  if (argv.includes('app-server')) {
    argv.push(...CODEX_ISOLATION_FLAGS);
  }
  return req.procs.spawn(argv, { cwd: workCwd, env, signal: req.signal, drain: CODEX_ONESHOT_TIMING.drain });
}

export async function runCodexOneshot(req: CodexOneshotRequest): Promise<CodexOneshotResult> {
  req.signal.throwIfAborted();
  const { scratchRoot, workCwd } = makeScratch(req.scratchRoot);

  let proc: AgentProcess | undefined;
  let conn: Conn | undefined;

  const deltas: string[] = [];
  let finalText = '';
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  // A failed turn: its error (or the last error Codex gave up on), and the
  // limit the rate limit snapshot says was reached.
  let turnFailed = false;
  let turnError: TurnError | undefined;
  let reached: RateLimitReachedType | null | undefined;
  let activeTurnId = '';
  let turnFinished = false;
  const { promise: turnDone, resolve: resolveTurn, reject: rejectTurn } = Promise.withResolvers<void>();
  // Prevent unhandled rejection if req.signal aborts before Promise.race awaits turnDone.
  turnDone.catch(() => {});

  const onAbort = () => rejectTurn(new Error('aborted'));
  req.signal.addEventListener('abort', onAbort, { once: true });

  try {
    proc = await spawnIsolated(req, scratchRoot, workCwd);

    conn = new Conn(
      proc,
      {
        notification(method, params) {
          if (!isObj(params)) return;
          if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
            deltas.push(params.delta);
          } else if (method === 'item/completed' && isObj(params.item)) {
            const item = params.item;
            if (item.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim()) {
              finalText = item.text;
            }
          } else if (method === 'thread/tokenUsage/updated' && isObj(params.tokenUsage)) {
            const last = isObj(params.tokenUsage.last)
              ? params.tokenUsage.last
              : isObj(params.tokenUsage.total)
                ? params.tokenUsage.total
                : null;
            if (last) {
              if (typeof last.inputTokens === 'number') inputTokens = last.inputTokens;
              if (typeof last.outputTokens === 'number') outputTokens = last.outputTokens;
            }
          } else if (method === 'turn/completed') {
            const turn = isObj(params.turn) ? params.turn : null;
            const id = typeof turn?.id === 'string' ? turn.id : '';
            if (activeTurnId && id && id !== activeTurnId) return;
            const status = typeof turn?.status === 'string' ? turn.status : 'completed';
            if (status === 'failed') {
              turnFailed = true;
              if (isTurnError(turn?.error)) turnError = turn.error;
            }
            turnFinished = true;
            resolveTurn();
          } else if (method === 'error' && isTurnError(params.error) && !params.willRetry) {
            // ErrorNotification: an error Codex does not retry, which fails the turn.
            turnFailed = true;
            turnError = params.error;
          } else if (method === 'account/rateLimits/updated' && isObj(params.rateLimits)) {
            const r = params.rateLimits.rateLimitReachedType;
            if (typeof r === 'string') reached = r as RateLimitReachedType;
          }
        },
        request(r) {
          // Strictly refuse all command/file/MCP/tool/permission server requests.
          refuse(r);
        },
      },
      req.logger,
    );

    await initialize(conn, req.client, req.signal);

    // Verify existing login without triggering interactive auth.
    try {
      const acct = await conn.call('account/read', { refreshToken: false }, req.signal);
      if (isObj(acct) && acct.requiresOpenaiAuth && (acct.account === undefined || acct.account === null)) {
        throw new Fail('auth_required', 503, 'Codex subscription is not signed in');
      }
    } catch (e) {
      if (req.signal.aborted) throw e;
      if (e instanceof Fail) throw e;
    }

    const harness = compileHarnessPlan({
      kind: 'codex',
      surface: 'oneshot',
      cwd: workCwd,
      model: req.model,
      coreConfig: {},
      managed: null,
    });
    const threadParams: ThreadStartParams = {
      cwd: workCwd,
      ephemeral: true,
      sandbox: 'read-only',
      approvalPolicy: 'untrusted',
      approvalsReviewer: 'user',
      environments: [],
      dynamicTools: [],
      baseInstructions: req.system,
      config: {
        ...(harness.codex?.threadConfig ?? {}),
        mcp_servers: {},
        notify: [],
        hooks: {},
        features: { shell_snapshot: false, hooks: false, apps: false, plugins: false, web_search: false },
      },
      ...(req.model ? { model: req.model } : {}),
    };
    const started = await conn.call('thread/start', threadParams, req.signal);
    const threadId = started.thread?.id;
    if (!threadId) throw oneshotFail(OneshotCode.ProviderError, AGENT, '', 'empty thread id');

    if (req.exactLowEffort && (!req.model || started.model !== req.model))
      throw oneshotFail(OneshotCode.ProviderError, AGENT, '', 'requested model unavailable');
    const turnParams: TurnStartParams = {
      ...(req.exactLowEffort ? { effort: 'low' as const } : {}),
      threadId,
      input: [{ type: 'text', text: req.user, text_elements: [] }],
      approvalPolicy: 'untrusted',
      approvalsReviewer: 'user',
      environments: [],
      disabledPluginIds: [],
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
      ...(req.model ? { model: req.model } : {}),
      ...(req.jsonSchema ? { outputSchema: req.jsonSchema } : {}),
    };
    const turnStart = await conn.call('turn/start', turnParams, req.signal);
    activeTurnId = turnStart.turn?.id ?? '';

    const p = proc;
    await Promise.race([
      turnDone,
      conn.closed.then(() => {
        if (!turnFinished)
          throw oneshotFail(OneshotCode.ProviderError, AGENT, stderrSaid(p.stderr()), 'app-server exited before the turn completed');
      }),
    ]);

    if (turnFailed) throw oneshotFail(codexFailureCode(turnError, reached), AGENT, codexSaid(turnError), 'the turn failed');
    const text = (finalText || deltas.join('')).trim();
    if (!text) throw oneshotFail(OneshotCode.ProviderError, AGENT, '', 'empty output');
    return {
      text,
      model: started.model || req.model || 'codex',
      inputTokens,
      outputTokens,
    };
  } catch (e) {
    if (req.signal.aborted) throw e;
    if (e instanceof Fail) throw e;
    // A call Codex refused (RpcError: its own message), or one that broke.
    throw oneshotFail(OneshotCode.ProviderError, AGENT, (e as Error).message);
  } finally {
    req.signal.removeEventListener('abort', onAbort);
    conn?.close();
    // Always stop gracefully (stdin EOF -> grace -> SIGTERM -> SIGKILL) so
    // Codex cleans up any internal temp state cleanly.
    if (proc) await proc.stop(CODEX_ONESHOT_TIMING).catch(() => {});
    rmSync(scratchRoot, { recursive: true, force: true });
  }
}

export type CodexModelsRequest = Pick<
  CodexOneshotRequest,
  'argv' | 'spec' | 'userEnv' | 'procs' | 'client' | 'scratchRoot' | 'logger' | 'signal'
>;

/** How long the app-server may take to start and list its models. */
const MODELS_TIMEOUT_MS = 30_000;

/** The models Codex offers (model/list, the hidden ones left out), from an
 * app-server started with the one-shot's isolation; no thread is started. */
export async function listCodexModels(req: CodexModelsRequest): Promise<{ id: string; name?: string; description?: string }[]> {
  req.signal.throwIfAborted();
  const { scratchRoot, workCwd } = makeScratch(req.scratchRoot);
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(MODELS_TIMEOUT_MS)]);
  let proc: AgentProcess | undefined;
  let conn: Conn | undefined;
  try {
    proc = await spawnIsolated(req, scratchRoot, workCwd);
    conn = new Conn(proc, { notification() {}, request: refuse }, req.logger);
    const c = conn;
    const ask = (async () => {
      await initialize(c, req.client, signal);
      return listModels(c, signal, (l) => req.logger(`codex: ${l}`), true);
    })();
    const models = await Promise.race([
      ask,
      conn.closed.then(() => {
        throw oneshotFail(OneshotCode.ProviderError, AGENT, '', 'app-server exited before listing its models');
      }),
    ]);
    return models.toModelOptions().map((m) => ({
      id: m.value,
      ...(m.name && m.name !== m.value ? { name: m.name } : {}),
      ...(m.description ? { description: m.description } : {}),
    }));
  } catch (e) {
    if (req.signal.aborted) throw e;
    if (signal.aborted) throw new Fail('timeout', 504, 'codex: no model list in time');
    if (e instanceof Fail) throw e;
    throw oneshotFail(OneshotCode.ProviderError, `${AGENT}: models`, (e as Error).message);
  } finally {
    conn?.close();
    if (proc) await proc.stop(CODEX_ONESHOT_TIMING).catch(() => {});
    rmSync(scratchRoot, { recursive: true, force: true });
  }
}

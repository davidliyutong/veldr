// One-shot isolated Claude Code runner via the dynamically loaded pinned
// @anthropic-ai/claude-agent-sdk (import type only — never bundled into any
// executable). Uses persistSession: false, tools: [], settingSources: [],
// strictMcpConfig: true, mcpServers: {}, disableAllHooks: true, plugins: [],
// skills: [], permissionMode: 'dontAsk', canUseTool deny, empty 0700 scratch
// cwd, and graceful process-group teardown. The models Claude Code offers
// are read the same way (listClaudeModels), without sending a prompt.
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Options, Query, SDKAssistantMessageError, SDKRateLimitInfo } from '../../../../backend/machine/claudeTypes.ts';
import type { ChatSpec } from '../../../../backend/shared/agents/kinds.ts';
import { Fail } from '../../../../backend/shared/lib/fail.ts';
import { AgentProcesses, type StopTiming } from '../agentproc.ts';
import { compileHarnessPlan } from '../../shared/harness/index.ts';
import { agentEnv, type Env } from '../host/env.ts';
import { httpStatusCode, OneshotCode, oneshotFail } from '../oneshotfail.ts';
import { modelOptionsOf } from './config.ts';
import type { SdkModule, SdkSource } from './load.ts';
import { AgentSpawn, Prompts, spawner } from './sdk.ts';
import { claudeEnv } from './run.ts';

const CLAUDE_ONESHOT_TIMING: StopTiming = { grace: 2000, term: 3000, drain: 1000 };
const SDK_VARIABLE = 'CLAUDE_AGENT_SDK_VERSION';
/** How long Claude Code may take to start and list its models. */
const MODELS_TIMEOUT_MS = 30_000;
/** The agent's name in the failures' messages. */
const AGENT = 'claude';

/** The kinds of an assistant message's error (the SDK's
 * SDKAssistantMessageError) a failure's code is read from. */
const ClaudeError = {
  AuthenticationFailed: 'authentication_failed',
  CloudCredentialError: 'cloud_credential_error',
  BillingError: 'billing_error',
  RateLimit: 'rate_limit',
  /** The answer was cut at the output limit: an answer, not a failure. */
  MaxOutputTokens: 'max_output_tokens',
} as const satisfies Record<string, SDKAssistantMessageError>;

/** A rate limit event's status when the request was refused. */
const RATE_LIMIT_REJECTED: SDKRateLimitInfo['status'] = 'rejected';

/** What a failed run states about why: its assistant message's error kind,
 * the endpoint's HTTP status of its result (api_error_status), and whether
 * a rate limit event said the subscription refused the request. */
export interface ClaudeFailure {
  error?: string;
  apiStatus?: number;
  limitRejected?: boolean;
}

/** The code of a failed run, from what it states (the chat adapter reads
 * a refused sign-in the same way: claude/session.ts); anything else is
 * provider_error. */
export function claudeFailureCode(f: ClaudeFailure): OneshotCode {
  switch (f.error) {
    case ClaudeError.AuthenticationFailed:
    case ClaudeError.CloudCredentialError:
      return OneshotCode.AuthRequired;
    case ClaudeError.BillingError:
      return OneshotCode.QuotaExceeded;
    case ClaudeError.RateLimit:
      return OneshotCode.RateLimited;
  }
  return httpStatusCode(f.apiStatus) ?? (f.limitRejected ? OneshotCode.RateLimited : OneshotCode.ProviderError);
}

export interface ClaudeOneshotRequest {
  argv: readonly string[];
  spec: ChatSpec;
  userEnv: Env;
  procs: AgentProcesses;
  sdk: SdkSource;
  system: string;
  user: string;
  model?: string;
  jsonSchema?: Record<string, unknown>;
  /** Parent directory for ephemeral 0700 scratch cwds (defaults to OS tmpdir). */
  scratchRoot?: string;
  signal: AbortSignal;
}

export interface ClaudeOneshotResult {
  text: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
}

function makeScratchDir(root?: string): string {
  const parent = root || tmpdir();
  if (root) {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') chmodSync(parent, 0o700);
  }
  const dir = mkdtempSync(join(parent, 'ai-claude-'));
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
  return dir;
}

/** The program's environment: the user's, without the hub's and the
 * project's variables, and with Claude Code's background traffic off. */
function oneshotEnv(userEnv: Env, spec: ChatSpec, scratchDir: string): Env {
  return {
    ...claudeEnv(agentEnv(userEnv, spec.env, scratchDir)),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
  };
}

/** What keeps a run apart from the user's configuration: no tools,
 * settings, MCP servers, hooks, plugins or skills, nothing kept. */
function isolation(): Partial<Options> {
  return {
    persistSession: false,
    tools: [],
    settingSources: [],
    strictMcpConfig: true,
    mcpServers: {},
    settings: { disableAllHooks: true },
    plugins: [],
    skills: [],
    permissionMode: 'dontAsk',
    canUseTool: async () => ({ behavior: 'deny', message: 'tools are disabled for one-shot assistant' }),
    enableFileCheckpointing: false,
  };
}

/** Starts a query with the SDK's version variable left as it was. */
function startQuery(sdk: SdkModule, args: Parameters<SdkModule['query']>[0]): Query {
  const saved = process.env[SDK_VARIABLE];
  try {
    return sdk.query(args);
  } finally {
    if (saved === undefined) delete process.env[SDK_VARIABLE];
    else process.env[SDK_VARIABLE] = saved;
  }
}

async function loadSdk(src: SdkSource): Promise<SdkModule> {
  try {
    return await src.load();
  } catch (e) {
    throw new Fail('sdk_missing', 503, `claude: ${(e as Error).message}`);
  }
}

function textOfMessage(msg: unknown): string {
  if (!msg || typeof msg !== 'object') return '';
  const m = msg as Record<string, unknown>;
  if (m.type === 'result') {
    if (m.structured_output !== undefined && m.structured_output !== null) {
      return typeof m.structured_output === 'string' ? m.structured_output : JSON.stringify(m.structured_output);
    }
    if (typeof m.result === 'string' && m.result.trim()) return m.result;
    return '';
  }
  if (m.type === 'assistant' && m.message && typeof m.message === 'object') {
    const content = (m.message as { content?: unknown }).content;
    if (Array.isArray(content)) {
      return content
        .filter(
          (b): b is { type: string; text: string } =>
            typeof b === 'object' &&
            b !== null &&
            (b as { type?: unknown }).type === 'text' &&
            typeof (b as { text?: unknown }).text === 'string',
        )
        .map((b) => b.text)
        .join('');
    }
  }
  return '';
}

export async function runClaudeOneshot(req: ClaudeOneshotRequest): Promise<ClaudeOneshotResult> {
  req.signal.throwIfAborted();
  const sdkMod = await loadSdk(req.sdk);

  const scratchDir = makeScratchDir(req.scratchRoot);
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  req.signal.addEventListener('abort', onAbort, { once: true });

  const harness = compileHarnessPlan({
    kind: 'claude',
    surface: 'oneshot',
    cwd: scratchDir,
    model: req.model,
    coreConfig: {},
    managed: null,
  });
  let spawn: AgentSpawn | null = null;
  let q: Query | undefined;
  try {
    const effectiveModel = harness.claude?.effectiveModel || req.model;
    q = startQuery(sdkMod, {
      prompt: req.user,
      options: {
        ...isolation(),
        pathToClaudeCodeExecutable: req.argv[0],
        spawnClaudeCodeProcess: spawner(
          {
            procs: req.procs,
            argv: [...req.argv],
            timing: CLAUDE_ONESHOT_TIMING,
            signal: AbortSignal.any([req.signal, ac.signal]),
            skipped: () => {},
          },
          (s) => {
            spawn = s;
          },
        ),
        cwd: scratchDir,
        env: { ...oneshotEnv(req.userEnv, req.spec, scratchDir), ...(harness.claude?.env ?? {}) },
        ...(effectiveModel ? { model: effectiveModel } : {}),
        systemPrompt: req.system,
        // Structured JSON output uses an internal end-turn output step; allow 2 turns while all real tools remain denied.
        maxTurns: req.jsonSchema ? 2 : 1,
        verbatimPrompts: true,
        ...(req.jsonSchema ? { outputFormat: { type: 'json_schema', schema: req.jsonSchema } } : {}),
        abortController: ac,
      },
    });

    let assistantText = '';
    let resultText = '';
    let model = req.model || 'claude';
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    // A failed run: what it states about why, and what Claude Code said.
    let failed = false;
    const failure: ClaudeFailure = {};
    let said = '';
    let why = '';

    for await (const frame of q) {
      if (req.signal.aborted) break;
      const f = frame as Record<string, unknown>;
      if (f.type === 'assistant') {
        const msg = f.message as { model?: unknown; usage?: { input_tokens?: unknown; output_tokens?: unknown } } | undefined;
        if (typeof msg?.model === 'string' && msg.model) model = msg.model;
        if (typeof msg?.usage?.input_tokens === 'number') inputTokens = msg.usage.input_tokens;
        if (typeof msg?.usage?.output_tokens === 'number') outputTokens = msg.usage.output_tokens;
        const t = textOfMessage(f);
        if (typeof f.error === 'string' && f.error !== ClaudeError.MaxOutputTokens) {
          // The message is the API error's text (a usage limit with its
          // reset time, a refused sign-in), not an answer.
          failed = true;
          failure.error = f.error;
          if (t.trim()) said = t.trim();
        } else if (t) assistantText += t;
      } else if (f.type === 'rate_limit_event') {
        const info = f.rate_limit_info as { status?: unknown } | undefined;
        if (info?.status === RATE_LIMIT_REJECTED) failure.limitRejected = true;
      } else if (f.type === 'result') {
        const usage = f.usage as { input_tokens?: unknown; output_tokens?: unknown } | undefined;
        if (typeof usage?.input_tokens === 'number') inputTokens = usage.input_tokens;
        if (typeof usage?.output_tokens === 'number') outputTokens = usage.output_tokens;
        if (f.is_error === true) {
          failed = true;
          why = typeof f.subtype === 'string' ? f.subtype : '';
          if (typeof f.api_error_status === 'number') failure.apiStatus = f.api_error_status;
          // A turn that ended on an API error has its text as the result;
          // the other error subtypes have theirs in errors.
          const errs = Array.isArray(f.errors) ? f.errors.filter((x): x is string => typeof x === 'string').join('; ') : '';
          const text = (typeof f.result === 'string' ? f.result : '').trim() || errs.trim();
          if (text) said = text;
        } else {
          const t = textOfMessage(f);
          if (t) resultText = t;
        }
      }
    }

    if (req.signal.aborted) throw req.signal.reason;
    if (failed) throw oneshotFail(claudeFailureCode(failure), AGENT, said, why || failure.error);
    const text = (resultText || assistantText).trim();
    if (!text) throw oneshotFail(OneshotCode.ProviderError, AGENT, '', 'empty output');
    return { text, model, inputTokens, outputTokens };
  } catch (e) {
    if (req.signal.aborted) throw e;
    if (e instanceof Fail) throw e;
    // What the SDK or Claude Code failed with (it did not start, it ended).
    throw oneshotFail(OneshotCode.ProviderError, AGENT, (e as Error).message);
  } finally {
    req.signal.removeEventListener('abort', onAbort);
    // Stop gracefully (stdin EOF -> grace -> SIGTERM -pgid -> SIGKILL -pgid)
    // before aborting/closing the SDK controller.
    const s = spawn as AgentSpawn | null;
    if (s) await s.stop().catch(() => {});
    ac.abort();
    try {
      (q as { close?: () => void } | undefined)?.close?.();
    } catch {
      // ignore
    }
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

export interface ClaudeModelsRequest {
  argv: readonly string[];
  spec: ChatSpec;
  userEnv: Env;
  procs: AgentProcesses;
  sdk: SdkSource;
  /** Parent directory for ephemeral 0700 scratch cwds (defaults to OS tmpdir). */
  scratchRoot?: string;
  signal: AbortSignal;
}

/** The models Claude Code offers, read from a query started with the
 * one-shot's isolation and ended before any prompt is sent. */
export async function listClaudeModels(req: ClaudeModelsRequest): Promise<{ id: string; name?: string; description?: string }[]> {
  req.signal.throwIfAborted();
  const sdkMod = await loadSdk(req.sdk);
  const scratchDir = makeScratchDir(req.scratchRoot);
  const ac = new AbortController();
  const prompts = new Prompts();
  let spawn: AgentSpawn | null = null;
  let q: Query | undefined;
  let drain: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    q = startQuery(sdkMod, {
      prompt: prompts,
      options: {
        ...isolation(),
        pathToClaudeCodeExecutable: req.argv[0],
        spawnClaudeCodeProcess: spawner(
          {
            procs: req.procs,
            argv: [...req.argv],
            timing: CLAUDE_ONESHOT_TIMING,
            signal: AbortSignal.any([req.signal, ac.signal]),
            skipped: () => {},
          },
          (s) => {
            spawn = s;
          },
        ),
        cwd: scratchDir,
        env: oneshotEnv(req.userEnv, req.spec, scratchDir),
        abortController: ac,
      },
    });
    const query = q;
    drain = (async () => {
      try {
        for await (const _ of query) {
          // No prompt is sent: nothing but the start comes.
        }
      } catch {
        // Told by supportedModels or its timeout.
      }
    })();
    const raw = await new Promise<unknown>((resolve, reject) => {
      timer = setTimeout(() => reject(new Fail('timeout', 504, 'claude: no model list in time')), MODELS_TIMEOUT_MS);
      onAbort = () => reject(req.signal.reason as Error);
      req.signal.addEventListener('abort', onAbort, { once: true });
      query.supportedModels().then(resolve, reject);
    });
    return modelOptionsOf(raw).map((m) => ({
      id: m.value,
      ...(m.name && m.name !== m.value ? { name: m.name } : {}),
      ...(m.description ? { description: m.description } : {}),
    }));
  } catch (e) {
    if (req.signal.aborted) throw e;
    if (e instanceof Fail) throw e;
    throw oneshotFail(OneshotCode.ProviderError, `${AGENT}: models`, (e as Error).message);
  } finally {
    clearTimeout(timer);
    if (onAbort) req.signal.removeEventListener('abort', onAbort);
    prompts.end(new Fail('cancelled', 499, 'claude: model list read'));
    const s = spawn as AgentSpawn | null;
    if (s) await s.stop().catch(() => {});
    ac.abort();
    try {
      (q as { close?: () => void } | undefined)?.close?.();
    } catch {
      // ignore
    }
    await drain;
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

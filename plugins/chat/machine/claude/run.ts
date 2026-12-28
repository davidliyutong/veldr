// One Claude Code process run (Run), its timing constants, environment
// sanitation, error translation, async timeout/abort helpers, and short-lived
// model probing (probeModels).
import type { Options, PermissionResult, Query } from '../../../../backend/machine/claudeTypes.ts';
import { SLUG } from '../../../../backend/shared/lib/brand.ts';
import * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import { ChatProtoError, Code, type ChatError } from '../../../../backend/shared/proto/chatproto/index.ts';
import type { ModelsParams, StartParams } from '../adapter.ts';
import type { StopTiming } from '../agentproc.ts';
import { claudeMode, modelOptionsOf } from './config.ts';
import type { Obj } from './items.ts';
import type { SdkModule } from './load.ts';
import { AgentSpawn, Prompts, spawner } from './sdk.ts';

/** A session's times, in milliseconds; shorter in tests. */
export interface ClaudeTiming extends StopTiming {
  /** The answer to initialize. */
  initialize: number;
  /** The answer to every other control request. */
  request: number;
  /** When after a turn's end the session's title is read from its
   * transcript: Claude Code writes the title it makes (ai-title) there, not
   * on its output, and may write it after the turn. */
  titles: number[];
}

export const CLAUDE_TIMING: ClaudeTiming = {
  initialize: 60_000,
  request: 30_000,
  grace: 2000,
  term: 5000,
  drain: 1000,
  titles: [0, 5000],
};

/** Bounds the maps of tool calls, tasks and messages a session keeps for
 * its subagents' events: beyond it they start over (an event of an older
 * subagent then has no parent). */
export const MAX_TRACKED = 4096;
export const MAX_PENDING_PROMPTS = 16;
/** The most kinds of what is passed over a session logs (once each). */
export const MAX_UNKNOWN = 64;

/** The SDK's version, which query() tells the program in its environment. */
export const SDK_VARIABLE = 'CLAUDE_AGENT_SDK_VERSION';

/** What Claude Code writes to its standard error when it is to resume a
 * session it does not have. */
export const NO_SESSION = 'No conversation found with session ID';

/** What initialize answers, as the SDK hands it on. */
export type Init = Obj;

export const perr = (code: string, message: string): ChatProtoError => new ChatProtoError({ code, message });
export const gone = (): ChatProtoError => perr(Code.Ended, 'claude: the agent ended');
export const busy = (): ChatProtoError => perr(Code.Busy, 'claude: a turn runs');
export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** err as a ChatError, of code when it is none. */
export function asError(err: unknown, code: string): ChatError {
  if (err instanceof ChatProtoError) return { ...err.error };
  return { code, message: messageOf(err) };
}

/** Settles as p, or rejects with timeout() after ms or with signal's
 * reason. */
export function within<T>(p: Promise<T>, ms: number, signal: AbortSignal | undefined, timeout: () => Error): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => done(() => reject(timeout())), ms);
    const abort = () => done(() => reject(signal!.reason as Error));
    const done = (f: () => void) => {
      clearTimeout(t);
      signal?.removeEventListener('abort', abort);
      f();
    };
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    p.then(
      (v) => done(() => resolve(v)),
      (e: unknown) => done(() => reject(e as Error)),
    );
  });
}

/** Settles as p, or rejects with signal's reason once it ends. */
export function orAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason as Error);
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason as Error);
    signal.addEventListener('abort', abort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', abort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(e as Error);
      },
    );
  });
}

/** Waits for the next turn of the event loop: what the SDK took before is
 * handed on by then. */
export const nextTurn = (): Promise<void> => new Promise((r) => setImmediate(r));

/** The program's environment: the host's, with the SDK's variables (which
 * the SDK sets, NODE_OPTIONS dropped) and the entry point the product's
 * name: Claude Code hides the SDK's own entry points' sessions from the
 * terminal's /resume, and a chat may go on in a terminal. DEBUG and
 * DEBUG_CLAUDE_AGENT_SDK go too: the SDK drops DEBUG only when the other
 * is not set, and sets DEBUG=1 for the program when it is, which would
 * have the program write its debug log of the chat. */
export function claudeEnv(base: Record<string, string>): Record<string, string> {
  const env = { ...base };
  delete env.CLAUDE_AGENT_SDK_VERSION;
  delete env.CLAUDE_CODE_SDK_READS_SESSION_STATE;
  delete env.NODE_OPTIONS;
  delete env.DEBUG;
  delete env.DEBUG_CLAUDE_AGENT_SDK;
  env.CLAUDE_CODE_ENTRYPOINT = SLUG;
  return env;
}

/** Inputs needed to build SDK query() options for a session Run. */
export interface RunOptionsParams {
  p: StartParams;
  t: ClaudeTiming;
  own: Set<number>;
  run: Run;
  sessionId: string;
  trusted: boolean;
  resume: boolean;
  /** Whether to pass --allow-dangerously-skip-permissions so the process may
   * switch into bypassPermissions without restarting. */
  allowBypass: boolean;
  /** Initial permission mode for --permission-mode. */
  mode: string;
  launchModel: string;
  resumeSessionAt?: string;
  onSkippedLine: () => void;
  canUseTool: (
    run: Run,
    r: { tool: string; input: unknown; toolUseId: string; suggestions: unknown; agentId: string },
    signal: AbortSignal,
  ) => Promise<PermissionResult>;
}

/** Builds SDK query() options for a Claude session Run. */
export function buildRunOptions(args: RunOptionsParams): Options {
  const { p, t, own, run, sessionId, trusted, resume, allowBypass, launchModel, resumeSessionAt } = args;
  let mode = args.mode || p.options.mode || chat.Mode.Default;
  if (mode === chat.Mode.Full && !allowBypass) mode = chat.Mode.Default;
  const harness = p.claudeHarness;
  const effectiveModel = launchModel || harness?.effectiveModel || '';
  const mcpEntries: Array<[string, NonNullable<Options['mcpServers']>[string]]> = [];
  for (const m of p.mcpServers ?? []) {
    mcpEntries.push([m.name, { type: 'stdio' as const, command: m.command, args: [...m.args], env: { ...m.env } }]);
  }
  for (const h of p.httpMcpServers ?? []) {
    mcpEntries.push([
      h.name,
      h.transport === 'sse'
        ? { type: 'sse' as const, url: h.url, ...(h.headers ? { headers: { ...h.headers } } : {}) }
        : { type: 'http' as const, url: h.url, ...(h.headers ? { headers: { ...h.headers } } : {}) },
    ]);
  }
  const env = harness?.env ? { ...claudeEnv(p.env), ...harness.env } : claudeEnv(p.env);
  return {
    pathToClaudeCodeExecutable: p.argv[0],
    spawnClaudeCodeProcess: spawner(
      { procs: p.procs, argv: p.argv, timing: t, signal: run.ac.signal, skipped: args.onSkippedLine },
      (s) => {
        run.spawn = s;
        s.started.then(
          (proc) => {
            own.add(proc.pid);
            void proc.exited.then(() => own.delete(proc.pid));
          },
          () => {},
        );
      },
    ),
    cwd: p.cwd,
    env,
    // Without it the SDK gives Claude Code an empty system prompt.
    systemPrompt: harness?.appendSystemPrompt
      ? { type: 'preset', preset: 'claude_code', append: harness.appendSystemPrompt }
      : { type: 'preset', preset: 'claude_code' },
    // Read-only rendered managed skills directories (<base>/collab-config/rendered/<ver>/claude).
    ...(harness?.pluginOrAddDirs?.length ? { additionalDirectories: [...harness.pluginOrAddDirs] } : {}),
    // The project's own settings (and with them its hooks, MCP servers
    // and CLAUDE.md) only in a folder someone trusted: Claude Code asks
    // nothing of a program it runs headless.
    settingSources: trusted ? ['user', 'project', 'local'] : ['user'],
    // The session's own servers (built-in collab + compiled managed mcp/*.json)
    // beside those of the settings.
    ...(mcpEntries.length > 0 ? { mcpServers: Object.fromEntries(mcpEntries) } : {}),
    permissionMode: claudeMode(mode),
    ...(allowBypass ? { allowDangerouslySkipPermissions: true } : {}),
    includePartialMessages: true,
    enableFileCheckpointing: true,
    perTaskStopAffordance: true,
    ...(resume ? { resume: sessionId } : { sessionId }),
    ...(resume && resumeSessionAt ? { resumeSessionAt } : {}),
    ...(effectiveModel ? { model: effectiveModel } : {}),
    canUseTool: (tool, input, o) =>
      args.canUseTool(run, { tool, input, toolUseId: o.toolUseID, suggestions: o.suggestions, agentId: o.agentID ?? '' }, o.signal),
    abortController: run.ac,
  };
}

/** Invokes sdk.query() while restoring process.env[SDK_VARIABLE]: query() sets
 * the variable in the host's own environment, which the host gives the login
 * shell whose environment every agent gets. */
export function startQuery(sdk: SdkModule, args: Parameters<SdkModule['query']>[0]): Query {
  const saved = process.env[SDK_VARIABLE];
  try {
    return sdk.query(args);
  } catch (e) {
    throw perr(Code.StartFailed, 'claude: ' + messageOf(e));
  } finally {
    if (saved === undefined) delete process.env[SDK_VARIABLE];
    else process.env[SDK_VARIABLE] = saved;
  }
}

/** Lifecycle state of a single Claude Code process run. */
export type RunState = { readonly kind: 'running' } | { readonly kind: 'over'; readonly err: ChatError };

const RUNNING_RUN: Extract<RunState, { kind: 'running' }> = { kind: 'running' };

/** A run of the program: one query() and its process. */
export class Run {
  q!: Query;
  spawn: AgentSpawn | null = null;
  readonly prompts = new Prompts();
  readonly ac = new AbortController();
  private _state: RunState = RUNNING_RUN;
  readonly done: Promise<void>;
  private resolveDone!: () => void;

  constructor() {
    this.done = new Promise((r) => (this.resolveDone = r));
  }

  /** Every message was taken and the program and its group are gone. */
  get over(): boolean {
    return this._state.kind === 'over';
  }

  /** Why it ended, once over. */
  get err(): ChatError | undefined {
    return this._state.kind === 'over' ? this._state.err : undefined;
  }

  /** Marks this run finished with its exit error and resolves done. */
  finish(err: ChatError): void {
    if (this._state.kind === 'over') return;
    this._state = { kind: 'over', err };
    this.resolveDone();
  }

  /** No answer comes any more: the program's output ended. */
  get silent(): boolean {
    return this._state.kind === 'over' || (this.spawn?.outputEnded ?? false);
  }
}

/** Why a run ended: its exit and the end of its standard error. */
export function exitError(run: Run, code: string): ChatError {
  const proc = run.spawn?.process;
  let message = 'claude exited';
  const status = proc?.status() ?? '';
  if (status !== '' && status !== 'exit status 0') message += ': ' + status;
  const e: ChatError = { code, message };
  const stderr = proc?.stderr() ?? '';
  if (stderr) e.stderr = stderr;
  return e;
}

/** Why a run did not start: its end, as not_found when it had no such
 * session to resume. */
export function startError(run: Run, resume: boolean): ChatError {
  const e = exitError(run, Code.StartFailed);
  if (resume && e.stderr?.includes(NO_SESSION)) {
    e.code = Code.NotFound;
    e.message = 'claude: no such session; ' + e.message;
  }
  return e;
}

/** Runs a short-lived Claude Code query probe to fetch the current model list
 * without persisting a session, stopping the process before returning. */
export async function probeModels(
  sdk: SdkModule,
  p: ModelsParams,
  t: ClaudeTiming,
  own: Set<number>,
  signal: AbortSignal,
): Promise<chat.ModelOption[]> {
  signal.throwIfAborted();
  const prompts = new Prompts();
  const ac = new AbortController();
  let spawn: AgentSpawn | null = null;
  const q = startQuery(sdk, {
    prompt: prompts,
    options: {
      pathToClaudeCodeExecutable: p.argv[0],
      spawnClaudeCodeProcess: spawner(
        { procs: p.procs, argv: p.argv, timing: t, signal: AbortSignal.any([signal, ac.signal]), skipped: () => {} },
        (s) => {
          spawn = s;
          s.started.then(
            (proc) => {
              own.add(proc.pid);
              void proc.exited.then(() => own.delete(proc.pid));
            },
            () => {},
          );
        },
      ),
      cwd: p.cwd,
      env: claudeEnv(p.env),
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      settingSources: ['user'],
      permissionMode: 'default',
      persistSession: false,
      perTaskStopAffordance: true,
      abortController: ac,
    },
  });
  const drain = (async () => {
    try {
      for await (const _ of q) {
        // Ignore frames during probe.
      }
    } catch {
      // Handled via supportedModels / exit.
    }
  })();
  try {
    try {
      await spawn!.started;
    } catch (e) {
      throw perr(Code.StartFailed, 'claude: ' + messageOf(e));
    }
    const raw = await within(q.supportedModels(), t.initialize, signal, () =>
      perr(Code.Failed, `claude: no answer to initialize within ${t.initialize / 1000}s`),
    );
    return modelOptionsOf(raw);
  } catch (e) {
    if (e instanceof ChatProtoError) throw e;
    if (signal.aborted) throw e;
    throw perr(Code.Failed, 'claude: models: ' + messageOf(e));
  } finally {
    prompts.end(gone());
    ac.abort();
    const s = spawn as AgentSpawn | null;
    if (s) {
      if (signal.aborted) s.killNow();
      else void s.stop();
      await s.ended;
    }
    q.close();
    await drain;
  }
}

// One-shot isolated ACP runner for Hub AI Assistant subscriptions (Antigravity,
// Kimi Code, Grok). Bypasses Chat sessions, chat.db journal, project env, and
// Vault injection; runs in an empty 0700 scratch directory and denies every
// agent permission and RPC request.
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Logger } from '#shared/lib/log.ts';
import type { ChatSpec } from '#shared/agents/kinds.ts';
import { Fail } from '#kernel/fail.ts';
import { AgentProcesses, type AgentProcess, type StopTiming } from '../agentproc.ts';
import { agentEnv, type Env } from '../host/env.ts';
import { OneshotCode, oneshotFail, stderrSaid } from '../oneshotfail.ts';
import { ClosedError, Conn, PROTOCOL_VERSION, RequestError, RpcCode } from './rpc.ts';
import { isObj, str, type Obj } from './state.ts';

const ACP_ONESHOT_TIMING: StopTiming = { grace: 2000, term: 3000, drain: 1500 };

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
  /** Parent directory for ephemeral 0700 scratch cwds (defaults to OS tmpdir). */
  scratchRoot?: string;
  logger: Logger;
  signal: AbortSignal;
}

export interface AcpOneshotResult {
  text: string;
  model: string;
}

function makeScratchDir(root?: string): string {
  const parent = root || tmpdir();
  if (root) {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') chmodSync(parent, 0o700);
  }
  const dir = mkdtempSync(join(parent, 'ai-acp-'));
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
  return dir;
}

function extractUpdateText(params: unknown): string {
  if (!isObj(params)) return '';
  const update = isObj(params.update) ? params.update : params;
  const kind = str(update.sessionUpdate) || str(update.type);
  if (kind !== 'agent_message_chunk' && kind !== 'agent_message') return '';
  const content = update.content;
  if (isObj(content) && content.type === 'text' && typeof content.text === 'string') return content.text;
  if (typeof update.text === 'string') return update.text;
  return '';
}

/** What an agent said in its error answer: the message, and the data's
 * details when it gives them as text. */
export function acpSaid(e: RequestError): string {
  const d = e.data;
  const details = typeof d === 'string' ? d : isObj(d) && typeof d.details === 'string' ? d.details : '';
  const msg = e.message.trim();
  return details.trim() && details.trim() !== msg ? `${msg} (${details.trim()})` : msg;
}

export async function runAcpOneshot(req: AcpOneshotRequest): Promise<AcpOneshotResult> {
  req.signal.throwIfAborted();
  const agent = `acp(${req.kind})`;
  const scratchDir = makeScratchDir(req.scratchRoot);
  let proc: AgentProcess | undefined;
  let conn: Conn | undefined;
  const chunks: string[] = [];
  let sessionId = '';
  let supportsClose = false;

  try {
    const env = agentEnv(req.userEnv, req.spec.env, scratchDir);
    proc = await req.procs.spawn([...req.argv], { cwd: scratchDir, env });

    conn = new Conn(
      proc,
      {
        notification(method, params) {
          if (method === 'session/update') {
            const piece = extractUpdateText(params);
            if (piece) chunks.push(piece);
          }
        },
        async request(method) {
          if (method === 'session/request_permission') {
            return { outcome: { outcome: 'cancelled' } };
          }
          throw RequestError.methodNotFound(method);
        },
      },
      { name: req.kind, logger: req.logger },
    );

    const init = (await conn.call(
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: req.client.name, version: req.client.version },
      },
      { signal: req.signal },
    )) as Obj;

    const caps = isObj(init.agentCapabilities) ? init.agentCapabilities : undefined;
    const sessCaps = caps && isObj(caps.sessionCapabilities) ? caps.sessionCapabilities : undefined;
    supportsClose = Boolean(sessCaps?.close);

    const created = (await conn.call(
      'session/new',
      {
        cwd: scratchDir,
        mcpServers: [],
        ...(req.spec.newSessionMeta ? { _meta: req.spec.newSessionMeta } : {}),
      },
      { signal: req.signal },
    )) as Obj;

    sessionId = str(created.sessionId) ?? '';
    if (!sessionId) throw oneshotFail(OneshotCode.ProviderError, agent, '', 'empty sessionId');

    // Prefer read-only/plan mode if advertised by the agent.
    const modes = isObj(created.modes) && Array.isArray(created.modes.availableModes) ? created.modes.availableModes : [];
    const planMode = modes.find((m) => isObj(m) && str(m.id) === 'plan');
    if (planMode) {
      await conn.call('session/set_mode', { sessionId, modeId: 'plan' }, { signal: req.signal }).catch(() => {});
    }
    if (req.model) {
      await conn
        .call('session/set_config_option', { sessionId, configId: 'model', value: req.model }, { signal: req.signal })
        .catch(() => {});
    }

    const combinedPrompt = `${req.system}\n\n${req.user}`;
    await conn.call(
      'session/prompt',
      {
        sessionId,
        prompt: [{ type: 'text', text: combinedPrompt }],
      },
      { signal: req.signal },
    );

    const text = chunks.join('').trim();
    if (!text) throw oneshotFail(OneshotCode.ProviderError, agent, '', 'empty response');
    return { text, model: req.model || req.kind };
  } catch (e) {
    if (req.signal.aborted) throw e;
    if (e instanceof Fail) throw e;
    // The agent's error answer: the protocol's code says a sign-in is
    // needed (as the chat adapter reads it: acp/session.ts callError);
    // ACP has none for a usage limit, whose text the agent's message is.
    if (e instanceof RequestError) {
      throw oneshotFail(e.code === RpcCode.AuthRequired ? OneshotCode.AuthRequired : OneshotCode.ProviderError, agent, acpSaid(e));
    }
    // The agent ended: its last words on its standard error.
    if (e instanceof ClosedError && proc) throw oneshotFail(OneshotCode.ProviderError, agent, stderrSaid(proc.stderr()), e.message);
    throw oneshotFail(OneshotCode.ProviderError, agent, (e as Error).message);
  } finally {
    if (conn && sessionId && supportsClose) {
      await conn.call('session/close', { sessionId }, { ms: 2_000 }).catch(() => {});
    }
    conn?.close();
    if (proc) await proc.stop(ACP_ONESHOT_TIMING).catch(() => {});
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

// One RPC process per request. The isolated agent directory is also
// essential with --no-session: Pi can read SYSTEM.md and evaluate secrets
// from user configuration before a prompt ever reaches the model.
import { constants, fstatSync, mkdirSync, mkdtempSync, readSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { Fail } from '../../../../backend/shared/lib/fail.ts';
import { closeQuietly, openNoLinks } from '../../../../backend/machine/sys/fs.ts';
import { ensurePrivateDirSync } from '../../../../backend/shared/host/hostdirs.ts';
import { waitForResult } from '../../../../backend/shared/lib/wait.ts';
import { ChatProtoError, Code } from '../../../../backend/shared/proto/chatproto/index.ts';
import type { AgentProcesses } from '../agentproc.ts';
import { buildOneshotPrompt, extractAndValidateJson } from '../oneshot-text.ts';
import { PiRpc, object, type Frame } from './rpc.ts';

const FLAGS = ['-p', '--mode', 'rpc', '--no-session', '-nt', '-ne', '-ns', '-np', '-nc', '--no-mcp', '--no-approve'];
const PROVIDER = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const MODEL = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/;
const denied = () => new Fail('isolation_failed', 503, 'Pi isolation check failed');
const missing = () => new Fail('auth_required', 503, 'Pi needs a file-backed API key');
const failed = () => new Fail('provider_error', 502, 'Pi did not return a complete answer');

interface Request {
  procs: AgentProcesses;
  userEnv: Record<string, string>;
  argv: readonly string[];
  signal: AbortSignal;
  scratchRoot: string;
}

interface Prompt extends Request {
  system: string;
  user: string;
  model?: string;
  maxOutputTokens?: number;
  jsonSchema?: Record<string, unknown>;
}

// Rebuild each credential from its literal value. Never pass shell commands,
// environment references, custom model definitions or refresh tokens to Pi.
function credentials(env: Request['userEnv'], provider?: string) {
  if (!env.HOME || !isAbsolute(env.HOME)) throw missing();
  const home = realpathSync(env.HOME);
  const path = env.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent');
  const root = path.startsWith('~/') ? join(home, path.slice(2)) : path;
  if (!isAbsolute(root)) throw denied();
  let data: unknown;
  try {
    const fd = openNoLinks(join(root, 'auth.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.uid !== process.getuid!() || st.nlink !== 1 || st.mode & 0o077 || st.size < 2 || st.size > 1 << 20)
        throw denied();
      const buf = Buffer.alloc(st.size);
      if (readSync(fd, buf, 0, buf.length, 0) !== buf.length) throw denied();
      data = JSON.parse(buf.toString('utf8'));
    } finally {
      closeQuietly(fd);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw missing();
    throw denied();
  }
  if (!object(data)) throw denied();
  const auth = new Map<string, { type: string; key: string }>();
  for (const [id, v] of Object.entries(data)) {
    if (provider && id !== provider) continue;
    if (!PROVIDER.test(id) || !object(v) || v.type !== 'api_key') continue;
    const key = v.key;
    if (typeof key !== 'string' || !key || key.length > 16384 || key.startsWith('!') || /[$\s\x00-\x1f\x7f]/.test(key)) throw denied();
    auth.set(id, { type: 'api_key', key });
  }
  if (!auth.size) throw missing();
  return auth;
}

async function isolated<T>(
  req: Request,
  provider: string | undefined,
  run: (rpc: PiRpc, models: string[], signal: AbortSignal) => Promise<T>,
  event: (e: Frame) => void = () => {},
) {
  req.signal.throwIfAborted();
  const auth = credentials(req.userEnv, provider);
  ensurePrivateDirSync(req.scratchRoot);
  const root = mkdtempSync(join(req.scratchRoot, 'ai-pi-'));
  try {
    const agent = join(root, 'agent'),
      cwd = join(root, 'work');
    for (const dir of [agent, cwd]) mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(agent, 'auth.json'), JSON.stringify(Object.fromEntries(auth)), { flag: 'wx', mode: 0o600 });
    const env = {
      HOME: root,
      PATH: req.userEnv.PATH ?? '/usr/bin:/bin',
      PI_CODING_AGENT_DIR: agent,
      PI_OFFLINE: '1',
      PI_SKIP_VERSION_CHECK: '1',
      CI: 'true',
      TMPDIR: root,
    };
    const signal = AbortSignal.any([req.signal, AbortSignal.timeout(120000)]);
    const proc = await req.procs.spawn([...req.argv, ...FLAGS], { cwd, env, signal: req.signal });
    const rpc = new PiRpc(proc, event);
    try {
      const state = await rpc.call('get_state', {}, signal);
      if (!object(state) || state.sessionFile != null || state.messageCount !== 0 || state.isStreaming !== false) throw denied();
      const result = await rpc.call('get_available_models', {}, signal);
      if (!object(result) || !Array.isArray(result.models)) throw failed();
      const models: string[] = [];
      for (const m of result.models) {
        if (!object(m) || typeof m.provider !== 'string' || !auth.has(m.provider) || typeof m.id !== 'string') continue;
        const name = m.provider + '/' + m.id;
        if (MODEL.test(name)) models.push(name);
      }
      return await run(rpc, models, signal);
    } finally {
      rpc.close();
      await proc.stop({ grace: 2000, term: 3000 });
    }
  } catch (e) {
    req.signal.throwIfAborted();
    if (e instanceof Fail) throw e;
    if (e instanceof ChatProtoError && e.code === Code.AuthRequired) throw missing();
    throw failed();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function listPiModels(req: Request) {
  return isolated(req, undefined, async (_rpc, models) => models.map((id) => ({ id })));
}

export async function runPiOneshot(req: Prompt) {
  const model = req.model;
  if (!model || !MODEL.test(model) || !model.includes('/')) throw new Fail('model_unavailable', 503, 'Pi needs provider/model');
  const provider = model.slice(0, model.indexOf('/'));
  const finished = Promise.withResolvers<void>();
  let reply: Frame | undefined;
  const event = (frame: Frame) => {
    if (frame.type === 'tool_execution_start') throw denied();
    if (frame.type === 'message_end' && object(frame.message) && frame.message.role === 'assistant') reply = frame.message;
    if (frame.type === 'agent_end' && frame.willRetry !== true) finished.resolve();
  };
  return isolated(
    req,
    provider,
    async (rpc, models, signal) => {
      if (!models.includes(model)) throw new Fail('model_unavailable', 503, 'Pi does not offer that model');
      const selected = await rpc.call('set_model', { provider, modelId: model.slice(provider.length + 1) }, signal);
      if (!object(selected) || selected.provider !== provider || selected.id !== model.slice(provider.length + 1)) throw denied();
      await rpc.call('prompt', { message: buildOneshotPrompt(req) }, signal);
      await waitForResult(
        Promise.race([
          finished.promise,
          rpc.closed.then(() => {
            throw failed();
          }),
        ]),
        signal,
      );
      if (!reply || reply.stopReason !== 'stop' || !Array.isArray(reply.content)) throw failed();
      const raw = reply.content
        .filter((c) => object(c) && c.type === 'text' && typeof c.text === 'string')
        .map((c) => c.text)
        .join('');
      const text = req.jsonSchema ? extractAndValidateJson(raw, req.jsonSchema) : raw;
      if (!text) throw failed();
      const usage = object(reply.usage) ? reply.usage : {};
      const count = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
      return { text, model, inputTokens: count(usage.input), outputTokens: count(usage.output) };
    },
    event,
  );
}

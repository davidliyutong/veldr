// @state vault-pending | Hub, authenticated machine and request ID | approval, timeout or caller departure | share a live prompt for the same tool and names | retire on the first decision, last departure, machine removal or shutdown | Vault approvals and live agent streams
// Machine MCP request handling (op vault) and pending user approval queue.
import { Answer, MAX_PENDING, type VaultRequest as PendingRequest } from '../../shared/contract.ts';
import { randomBytes } from 'node:crypto';
import { Fail } from '../../../../backend/kernel/fail.ts';
import { closeStream, type AgentStream } from '../../../../backend/kernel/machines/transport/session.ts';
import { formatRFC3339 } from '../../../../backend/shared/lib/times.ts';
import {
  readLine,
  VaultTool,
  writeLine,
  type Header,
  type VaultProcess,
  type VaultRequest,
  type VaultResponse,
} from '../../../../backend/shared/proto/agentproto/index.ts';
import { released, Result, type Access } from '../accesslog.ts';
import { since, type Stamp } from '../gate.ts';
import { allows, MAX_APP, MAX_NAME, type Store } from '../store.ts';
import { clip, clipProcess, MAX_NAMES, MAX_PENDING_PER_MACHINE, within, type VaultHost } from './types.ts';

// Only these display hints may come from the requester. The authenticated
// machine and node-observed process chain come from the stream.
function caller(req: VaultRequest, process: VaultProcess[]) {
  return {
    ...(req.client ? { client: clip(req.client, 64) } : {}),
    ...(req.terminal ? { terminal: clip(req.terminal, 64) } : {}),
    ...(req.cwd ? { cwd: clip(req.cwd, 1024) } : {}),
    ...(process.length ? { process: clipProcess(process) } : {}),
  };
}

type Outcome = Answer | 'timeout' | 'gone';
type RequestHost = Pick<VaultHost, 'gate' | 'stopped' | 'open' | 'record' | 'approvalTimeout' | 'touch' | 'runLimits'> & {
  ctx: Pick<VaultHost['ctx'], 'logger' | 'broadcast'>;
};
interface Pending {
  req: PendingRequest;
  created: Stamp;
  timeout: number;
  timer: ReturnType<typeof setTimeout>;
  waiters: Set<(answer: Outcome) => void>;
}

const cancelled = (): VaultResponse => ({ ok: false, code: 'denied', error: 'the request was cancelled' });

export class PendingRequests {
  readonly #host: RequestHost;
  readonly #pending = new Map<string, Pending>();

  constructor(host: RequestHost) {
    this.#host = host;
  }

  /** Serves an MCP server's request an agent relayed (op vault): the
   * machine is the stream's, the process chain the header's. */
  async serveAgent(machine: string, conn: AgentStream, h: Header): Promise<void> {
    const { stream, reader } = conn;
    const gone = new AbortController();
    try {
      await writeLine(stream, { ok: true });
      const req = await within(readLine<VaultRequest>(reader), 30_000);
      if (!req || typeof req !== 'object' || typeof req.tool !== 'string') return;
      // The MCP server going away (its stream closed) ends a wait.
      void reader.chunk().then(
        () => gone.abort(),
        () => gone.abort(),
      );
      const resp = await this.handle(machine, req, h.process ?? [], gone.signal);
      if (!gone.signal.aborted) await within(writeLine(stream, resp), 10_000);
    } catch {
      // the stream broke
    } finally {
      gone.abort();
      closeStream(stream);
    }
  }

  /** Answers req of machine m and records it; values leave only once their
   * record is written. */
  async handle(m: string, req: VaultRequest, process: VaultProcess[], gone: AbortSignal): Promise<VaultResponse> {
    const names = (Array.isArray(req.names) ? req.names : []).slice(0, MAX_NAMES).map((n) => clip(String(n), MAX_NAME));
    const rec: Omit<Access, 'id'> = {
      time: formatRFC3339(new Date()),
      m,
      tool: clip(req.tool, 16),
      ...(names.length ? { names } : {}),
      ...caller(req, process),
      result: '',
    };
    const [resp, result] = await this.#answer(m, req, process, rec, gone);
    if (this.#host.stopped()) return cancelled();
    rec.result = gone.aborted && released(result) ? Result.Cancelled : result;
    if (!(await this.#host.record(null, 'vault.access', rec)))
      return { ok: false, code: Result.LogFailed, error: 'the access could not be recorded, so the values were not released' };
    if (released(result)) {
      if (gone.aborted || this.#host.stopped()) return cancelled();
      this.#host.touch();
      if (req.tool === VaultTool.Env) resp.run = this.#host.runLimits();
    }
    return resp;
  }

  async #answer(
    m: string,
    req: VaultRequest,
    process: VaultProcess[],
    rec: Omit<Access, 'id'>,
    gone: AbortSignal,
  ): Promise<[VaultResponse, string]> {
    const refuse = (code: string, error: string): [VaultResponse, string] => [{ ok: false, code, error }, code];
    let s: Store;
    try {
      s = this.#host.open();
    } catch (e) {
      return refuse('unavailable', (e as Error).message);
    }
    // The app that asked, as the machine's kernel names it: the parent of
    // the process connected to vault.sock; a name longer than an exempted
    // one can be is none (cut, it would be every name it begins).
    const app = process.length >= 2 && Buffer.byteLength(process[1].name ?? '') <= MAX_APP ? (process[1].name ?? '') : '';
    const exempt = await s.exempt(m, app);
    if (gone.aborted || this.#host.stopped()) return [cancelled(), Result.Cancelled];
    if (req.tool === VaultTool.List) {
      const variables = s.list().map((i) => ({
        name: i.name,
        ...(i.description ? { description: i.description } : {}),
        ...(i.injectOnly ? { inject_only: true } : {}),
        ...(!allows(i, m) && !exempt ? { approval: true } : {}),
      }));
      return [{ ok: true, ...(variables.length ? { variables } : {}) }, Result.Listed];
    }
    const given = Array.isArray(req.names) ? req.names.map(String) : [];
    if (req.tool === VaultTool.Get) {
      if (given.length !== 1) return refuse('bad_request', 'get takes one name');
    } else if (req.tool === VaultTool.Env) {
      if (!given.length || given.length > MAX_NAMES) return refuse('bad_request', 'env takes 1 to 64 names');
    } else return refuse('bad_request', 'unknown tool');
    const names = [...new Set(given)];
    rec.names = names;
    const ask: string[] = [];
    for (const n of names) {
      const i = s.get(n);
      if (!i) return refuse('not_found', `no variable ${n}`);
      if (req.tool === VaultTool.Get && i.injectOnly)
        return refuse('inject_only', `${n} can only be injected into a command (run_with_env)`);
      if (!allows(i, m)) ask.push(n);
    }
    if (s.status().locked) return refuse('vault_locked', 'the vault is locked; unlock it in the UI');
    let result: string = Result.Allowed;
    if (ask.length && exempt) result = Result.Exempted;
    else if (ask.length) {
      const answer = await this.#ask(m, req, ask, process, gone);
      switch (answer) {
        case Answer.Once:
          result = Result.Approved;
          break;
        case Answer.Always:
          result = Result.ApprovedAlways;
          for (const n of ask) {
            if (gone.aborted || this.#host.stopped()) return [cancelled(), Result.Cancelled];
            await s.allow(n, m).catch((e) => this.#host.ctx.logger(`vault: allowing ${n} on ${m}: ${(e as Error).message}`));
          }
          break;
        case 'timeout':
          return [{ ok: false, code: 'denied', error: 'nobody approved the request within the time allowed' }, Result.Expired];
        case 'gone':
          return [cancelled(), Result.Cancelled];
        case 'busy':
          return refuse('busy', 'too many requests of this machine wait for an answer; answer them or try again later');
        default:
          return refuse(Result.Denied, 'the user denied the request');
      }
    }
    const values: Record<string, string> = {};
    for (const n of names) {
      if (gone.aborted || this.#host.stopped()) return [cancelled(), Result.Cancelled];
      try {
        values[n] = await s.value(n);
      } catch (e) {
        return refuse(e instanceof Fail ? e.code : 'failed', (e as Error).message);
      }
    }
    return [{ ok: true, values }, result];
  }

  // All waiters share the original deadline. A timer can be delayed by
  // sleep or a busy event loop, so every lookup also checks both clocks.
  #waiting() {
    const now = this.#host.gate.at();
    for (const p of this.#pending.values()) if (since(p.created, now) >= p.timeout) this.#finish(p, 'timeout');
    return this.#pending;
  }

  async #ask(m: string, req: VaultRequest, names: string[], process: VaultProcess[], gone: AbortSignal): Promise<Outcome | 'busy'> {
    const pending = this.#waiting();
    if (gone.aborted || this.#host.stopped()) return 'gone';
    const mine = [...pending.values()].filter((p) => p.req.m === m);
    const shared = mine.find(
      ({ req: r }) => r.tool === req.tool && r.names.length === names.length && names.every((n) => r.names.includes(n)),
    );
    if (shared) return this.#wait(shared, gone);
    if (mine.length >= MAX_PENDING_PER_MACHINE || pending.size >= MAX_PENDING) return 'busy';
    const created = this.#host.gate.at();
    const timeout = this.#host.approvalTimeout();
    const request: PendingRequest = {
      id: randomBytes(12).toString('hex'),
      m,
      tool: req.tool,
      names,
      ...caller(req, process),
      created: formatRFC3339(new Date(created.wall)),
      expires: formatRFC3339(new Date(created.wall + timeout)),
    };
    const p: Pending = {
      req: request,
      created,
      timeout,
      timer: setTimeout(() => this.#finish(p, 'timeout'), timeout),
      waiters: new Set(),
    };
    pending.set(request.id, p);
    // Register the first waiter before a synchronous answer or disconnect.
    const response = this.#wait(p, gone);
    this.#host.ctx.broadcast({ type: 'request', request }, m);
    return response;
  }

  #wait(p: Pending, gone: AbortSignal) {
    return new Promise<Outcome>((resolve) => {
      const settle = (answer: Outcome) => {
        gone.removeEventListener('abort', leave);
        p.waiters.delete(settle);
        resolve(answer);
      };
      const leave = () => {
        settle('gone');
        if (!p.waiters.size) this.#finish(p, Answer.Deny);
      };
      p.waiters.add(settle);
      gone.addEventListener('abort', leave, { once: true });
    });
  }

  #finish(p: Pending, answer: Outcome) {
    if (this.#pending.get(p.req.id) !== p) return;
    this.#pending.delete(p.req.id);
    clearTimeout(p.timer);
    for (const settle of p.waiters) settle(answer);
    this.#host.ctx.broadcast({ type: 'resolved', id: p.req.id, answer: answer === 'gone' ? Answer.Deny : answer }, p.req.m);
  }

  cancel(machine?: string) {
    for (const p of this.#pending.values()) if (machine === undefined || p.req.m === machine) this.#finish(p, 'gone');
  }

  answerRequest(id: string, answer: Answer): PendingRequest | undefined {
    const p = this.#waiting().get(id);
    if (p) this.#finish(p, answer);
    return p?.req;
  }

  pendingRequest(id: string): PendingRequest | undefined {
    return this.#waiting().get(id)?.req;
  }

  pending(): PendingRequest[] {
    return Array.from(this.#waiting().values(), (p) => p.req);
  }
}

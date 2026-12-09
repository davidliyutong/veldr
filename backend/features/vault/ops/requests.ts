// Machine MCP request handling (op vault) and pending user approval queue.
import { randomBytes } from 'node:crypto';
import { Fail } from '#kernel/fail.ts';
import { closeStream, type AgentStream } from '#kernel/machines/transport/session.ts';
import { formatRFC3339 } from '#shared/lib/times.ts';
import {
  readLine,
  VaultTool,
  writeLine,
  type Header,
  type VaultProcess,
  type VaultRequest,
  type VaultResponse,
} from '#shared/proto/agentproto/index.ts';
import { released, Result, type Access } from '../accesslog.ts';
import { allows, MAX_APP, MAX_NAME, type Store } from '../store.ts';
import {
  Answer,
  clip,
  clipProcess,
  MAX_NAMES,
  MAX_PENDING,
  MAX_PENDING_PER_MACHINE,
  within,
  type Pending,
  type PendingRequest,
  type VaultHost,
} from './types.ts';

export class PendingRequests {
  readonly #host: VaultHost;
  readonly #pending = new Map<string, Pending>();

  constructor(host: VaultHost) {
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
      await within(writeLine(stream, resp), 10_000);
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
      ...(req.client ? { client: clip(req.client, 64) } : {}),
      ...(req.terminal ? { terminal: clip(req.terminal, 64) } : {}),
      ...(req.cwd ? { cwd: clip(req.cwd, 1024) } : {}),
      ...(process.length ? { process: clipProcess(process) } : {}),
      result: '',
    };
    const [resp, result] = await this.#answer(m, req, process, rec, gone);
    rec.result = result;
    if (!(await this.#host.record(null, 'vault.access', rec)))
      return { ok: false, code: Result.LogFailed, error: 'the access could not be recorded, so the values were not released' };
    if (released(result)) {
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
      const answer = await this.ask(m, req, ask, process, gone);
      switch (answer) {
        case Answer.Once:
          result = Result.Approved;
          break;
        case Answer.Always:
          result = Result.ApprovedAlways;
          for (const n of ask)
            await s.allow(n, m).catch((e) => this.#host.ctx.logger(`vault: allowing ${n} on ${m}: ${(e as Error).message}`));
          break;
        case 'timeout':
          return [{ ok: false, code: 'denied', error: 'nobody approved the request within the time allowed' }, Result.Expired];
        case 'gone':
          return [{ ok: false, code: 'denied', error: 'the request was cancelled' }, Result.Cancelled];
        case 'busy':
          return refuse('busy', 'too many requests of this machine wait for an answer; answer them or try again later');
        default:
          return refuse(Result.Denied, 'the user denied the request');
      }
    }
    const values: Record<string, string> = {};
    for (const n of names) {
      try {
        values[n] = await s.value(n);
      } catch (e) {
        return refuse(e instanceof Fail ? e.code : 'failed', (e as Error).message);
      }
    }
    return [{ ok: true, values }, result];
  }

  /** Shows the request on every page and waits for the first answer, the
   * timeout or the requester's leaving. An identical waiting request
   * (machine, tool, names) shares the prompt; past 4 of a machine or 32 in
   * all a request is busy. Whatever comes first decides, so a page's answer
   * that was taken is what the requesters get. */
  async ask(m: string, req: VaultRequest, names: string[], process: VaultProcess[], gone: AbortSignal): Promise<string> {
    let p = [...this.#pending.values()].find(
      (x) => x.req.m === m && x.req.tool === req.tool && x.req.names.length === names.length && names.every((n) => x.req.names.includes(n)),
    );
    const fresh = !p;
    if (!p) {
      const mine = [...this.#pending.values()].filter((x) => x.req.m === m).length;
      if (mine >= MAX_PENDING_PER_MACHINE || this.#pending.size >= MAX_PENDING) return 'busy';
      const now = Date.now();
      const expiresAt = now + this.#host.approvalTimeout();
      const r: PendingRequest = {
        id: randomBytes(12).toString('hex'),
        m,
        tool: req.tool,
        names,
        ...(req.client ? { client: clip(req.client, 64) } : {}),
        ...(req.terminal ? { terminal: clip(req.terminal, 64) } : {}),
        ...(req.cwd ? { cwd: clip(req.cwd, 1024) } : {}),
        ...(process.length ? { process: clipProcess(process) } : {}),
        created: formatRFC3339(new Date(now)),
        expires: formatRFC3339(new Date(expiresAt)),
      };
      p = { req: r, createdAt: now, expiresAt, waiters: 0, answer: '', announced: false, wake: [] };
      this.#pending.set(r.id, p);
    }
    const pr = p;
    pr.waiters++;
    if (fresh) this.#host.ctx.broadcast({ type: 'request', request: pr.req }, m);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onGone: (() => void) | undefined;
    const outcome = await new Promise<'done' | 'timeout' | 'gone'>((resolve) => {
      if (pr.answer) return resolve('done');
      pr.wake.push(() => resolve('done'));
      timer = setTimeout(() => resolve('timeout'), Math.max(0, pr.expiresAt - Date.now()));
      onGone = () => resolve('gone');
      if (gone.aborted) onGone();
      else gone.addEventListener('abort', onGone, { once: true });
    });
    clearTimeout(timer);
    if (onGone) gone.removeEventListener('abort', onGone);
    if (outcome === 'timeout') this.resolve(pr, 'timeout');
    if (outcome === 'gone' && --pr.waiters === 0) this.resolve(pr, Answer.Deny);
    const answer = pr.answer;
    if (answer && !pr.announced) {
      pr.announced = true;
      this.#host.ctx.broadcast({ type: 'resolved', id: pr.req.id, answer }, m);
    }
    // This requester left: others may still wait, or it was the last.
    if (outcome === 'gone' && (!answer || answer === Answer.Deny)) return 'gone';
    return answer;
  }

  /** Gives a request its answer unless it has one. */
  resolve(p: Pending, answer: string): boolean {
    if (p.answer) return false;
    p.answer = answer;
    this.#pending.delete(p.req.id);
    for (const w of p.wake.splice(0)) w();
    return true;
  }

  /** Answers a pending request: the first answer wins; later ones, and
   * answers after it expired, find none. */
  answerRequest(id: string, answer: string): PendingRequest | undefined {
    const p = this.#pending.get(id);
    return p && this.resolve(p, answer) ? p.req : undefined;
  }

  pendingRequest(id: string): PendingRequest | undefined {
    return this.#pending.get(id)?.req;
  }

  pending(): PendingRequest[] {
    return [...this.#pending.values()].sort((a, b) => a.createdAt - b.createdAt).map((p) => p.req);
  }
}

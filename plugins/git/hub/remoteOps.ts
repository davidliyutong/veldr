// Hub-side session manager for interactive remote Git operations with SSH
// askpass prompts (docs/features/31-git.md, SECURITY.md).
//
// Each active operation owns one streaming `git.remoteRun` call to the target
// machine, relaying SSH prompts one at a time to the UI on the original request
// without persisting or logging secrets. Bounded in concurrency (8 ops), per-
// prompt wait time (2 minutes), total duration (WRITE_MS = 5 minutes), and
// answer size (4096 chars).
import { randomBytes } from 'node:crypto';
import type { RemoteAction, RemotePrompt, RemoteStep } from '../shared/contract.ts';
import { Pending } from '../../../backend/plugin-api/async.ts';
import { writeLine } from '../../../backend/plugin-api/agentproto.ts';
import { Fail } from '../../../backend/plugin-api/errors.ts';
import type { Audit, Who } from '../../../backend/plugin-api/log.ts';
import { closeStream, type AgentStream, type Machine } from '../../../backend/plugin-api/machines.ts';
import { WRITE_MS, remoteEvent, type Params, MAX_REMOTE_EVENT_LINE, type RemoteCommand, type RemoteRunParams } from '../protocol.ts';

/** Maximum concurrent interactive remote Git operations held by the hub. */
export const MAX_REMOTE_OPS = 8;
/** Maximum characters accepted for one interactive prompt answer. */
export const MAX_ANSWER = 4096;
/** Maximum time a prompt waits for the UI before being automatically declined. */
export const DEFAULT_PROMPT_TIMEOUT_MS = 2 * 60_000;
/** Maximum total wall-clock duration of one interactive remote Git operation. */
export const DEFAULT_TOTAL_TIMEOUT_MS = WRITE_MS;

export interface GitRemoteOpsOptions {
  open: (m: Machine, p: RemoteRunParams, signal: AbortSignal) => Promise<{ conn: AgentStream }>;
  audit: Audit;
  onDone: (machine: string, repo: string | undefined, action: RemoteAction, ok: boolean, code?: string) => void;
  maxOps?: number;
  promptTimeoutMs?: number;
  totalTimeoutMs?: number;
}

interface ActiveOp {
  readonly id: string;
  readonly machine: string;
  readonly repo?: string;
  readonly action: RemoteAction;
  readonly who: Who | null;
  readonly auditFields: Record<string, unknown>;
  readonly stop: AbortController;
  conn?: AgentStream;
  totalTimer?: ReturnType<typeof setTimeout>;
  pending?: { prompt: RemotePrompt; timer: ReturnType<typeof setTimeout> };
  done?: Extract<RemoteStep, { done: true }>;
  wake?: () => void;
  cancelled: boolean;
  timedOut: boolean;
}

const codeOf = (e: unknown): string =>
  e instanceof Fail ? e.code : e instanceof Error && e.name === 'AbortError' ? 'transport' : 'failed';

export class GitRemoteOps {
  private readonly o: GitRemoteOpsOptions;
  private readonly maxOps: number;
  private readonly promptTimeoutMs: number;
  private readonly totalTimeoutMs: number;
  private readonly work = new Pending();
  private readonly ops = new Map<string, ActiveOp>();

  constructor(o: GitRemoteOpsOptions) {
    this.o = o;
    this.maxOps = o.maxOps ?? MAX_REMOTE_OPS;
    this.promptTimeoutMs = o.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS;
    this.totalTimeoutMs = o.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
  }

  get activeCount(): number {
    return this.ops.size;
  }

  /** The initiating request owns the operation until its final result. */
  async start(
    m: Machine,
    action: RemoteAction,
    p: Params,
    who: Who | null,
    fields: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ReadableStream<Uint8Array>> {
    if (this.ops.size >= this.maxOps) {
      throw new Fail('busy', 503, `at most ${this.maxOps} remote git operations may run at once`);
    }
    const op: ActiveOp = {
      id: randomBytes(12).toString('hex'),
      machine: m.id,
      repo: p.repo,
      action,
      who,
      auditFields: fields,
      stop: new AbortController(),
      cancelled: false,
      timedOut: false,
    };
    this.ops.set(op.id, op);

    const onCallerAbort = () => this.cancel(m.id, op.id);
    if (signal?.aborted) {
      this.ops.delete(op.id);
      throw new Fail('cancelled', 400, `git ${action}: cancelled`);
    }
    signal?.addEventListener('abort', onCallerAbort, { once: true });

    let conn: AgentStream;
    try {
      const opened = await this.o.open(m, { ...p, action }, op.stop.signal);
      conn = opened.conn;
    } catch (e) {
      signal?.removeEventListener('abort', onCallerAbort);
      if (!op.done) {
        const code = codeOf(e);
        this.finish(op, { done: true, ok: false, code });
      }
      throw e;
    }
    signal?.removeEventListener('abort', onCallerAbort);

    if (op.cancelled) {
      conn.reader.releaseRaw();
      closeStream(conn.stream);
      this.finish(op, { done: true, ok: false, code: 'cancelled', message: `git ${action}: cancelled` });
      throw new Fail('cancelled', 400, `git ${action}: cancelled`);
    }

    op.conn = conn;
    conn.stream.on('error', () => {});
    op.totalTimer = setTimeout(() => {
      op.timedOut = true;
      op.stop.abort();
      this.abortConn(op);
      this.finish(op, { done: true, ok: false, code: 'timeout', message: `git ${action} took too long` });
    }, this.totalTimeoutMs);

    void this.work.track(this.readLoop(op, conn));
    return this.steps(op, signal);
  }

  /** Submits a secret or text answer for the active prompt. Host key prompts
   * can never be accepted here and are declined instead. */
  answer(machine: string, opId: string, promptId: string, value: string): void {
    if (value.length > MAX_ANSWER) throw new Fail('bad_params', 400, `answer exceeds ${MAX_ANSWER} characters`);
    const { op, prompt } = this.requirePending(machine, opId, promptId);
    this.clearPending(op);
    if (prompt.kind === 'hostkey') {
      this.sendCmd(op, { t: 'decline', id: promptId });
      return;
    }
    this.sendCmd(op, { t: 'answer', id: promptId, value });
  }

  /** Accepts an unseen host key only when both prompt id and fingerprint match. */
  acceptHostKey(machine: string, opId: string, promptId: string, fingerprint: string, who: Who | null): void {
    const { op, prompt } = this.requirePending(machine, opId, promptId);
    if (prompt.kind !== 'hostkey' || !prompt.fingerprint || prompt.fingerprint !== fingerprint) {
      throw new Fail('host_key_mismatch', 409, 'the git operation asks about no such key');
    }
    this.clearPending(op);
    this.o.audit.log(who, 'git.ssh.hostkey_accepted', {
      machine,
      ...(op.repo ? { repo: op.repo } : {}),
      action: op.action,
      ...(prompt.host ? { host: prompt.host } : {}),
      fingerprint,
    });
    this.sendCmd(op, { t: 'acceptHostKey', id: promptId, fingerprint });
  }

  /** Declines the current prompt without cancelling the whole git run (so ssh
   * may fall through to another key or authentication method). */
  decline(machine: string, opId: string, promptId: string): void {
    const { op } = this.requirePending(machine, opId, promptId);
    this.clearPending(op);
    this.sendCmd(op, { t: 'decline', id: promptId });
  }

  /** Cancels one operation belonging to `machine`. */
  cancel(machine: string, opId: string): boolean {
    const op = this.ops.get(opId);
    if (!op || op.machine !== machine) return false;
    op.cancelled = true;
    op.stop.abort();
    this.abortConn(op);
    this.finish(op, { done: true, ok: false, code: 'cancelled', message: `git ${op.action}: cancelled` });
    return true;
  }

  /** Cancels all active operations for a removed or forgotten machine. */
  cancelMachine(machine: string): void {
    for (const op of [...this.ops.values()]) {
      if (op.machine === machine) this.cancel(machine, op.id);
    }
  }

  /** Cancels all active operations (plugin deactivation or hub shutdown). */
  async close(): Promise<void> {
    for (const op of [...this.ops.values()]) this.cancel(op.machine, op.id);
    await this.work.idle();
  }

  private requirePending(machine: string, opId: string, promptId: string): { op: ActiveOp; prompt: RemotePrompt } {
    const op = this.ops.get(opId);
    if (!op || op.machine !== machine || !op.pending || op.pending.prompt.id !== promptId) {
      throw new Fail('op_gone', 409, 'the git operation ended or waits for no answer');
    }
    return { op, prompt: op.pending.prompt };
  }

  private clearPending(op: ActiveOp): void {
    if (!op.pending) return;
    clearTimeout(op.pending.timer);
    op.pending = undefined;
    op.wake?.();
  }

  private sendCmd(op: ActiveOp, cmd: RemoteCommand): void {
    const conn = op.conn;
    if (!conn) return;
    void writeLine(conn.stream, cmd).catch(() => {
      if (!op.done) {
        this.abortConn(op);
        this.finish(op, { done: true, ok: false, code: 'failed', message: 'failed to send answer to machine' });
      }
    });
  }

  /** Destroys the underlying yamux stream without detaching Reader so an active
   * `readLoop` wakes immediately on `'close'` and performs final reader cleanup. */
  private abortConn(op: ActiveOp): void {
    const conn = op.conn;
    if (!conn) return;
    conn.stream.on('error', () => {});
    if (!conn.stream.destroyed) conn.stream.destroy();
  }

  private closeConn(op: ActiveOp): void {
    const conn = op.conn;
    if (!conn) return;
    op.conn = undefined;
    conn.reader.releaseRaw();
    closeStream(conn.stream);
  }

  private async readLoop(op: ActiveOp, conn: AgentStream): Promise<void> {
    try {
      for (;;) {
        const line = await conn.reader.line(MAX_REMOTE_EVENT_LINE);
        let raw: unknown;
        try {
          raw = JSON.parse(line);
        } catch {
          break;
        }
        const parsed = remoteEvent.safeParse(raw);
        if (!parsed.success) break;
        const ev = parsed.data;
        if (ev.t === 'prompt') {
          this.clearPending(op);
          const prompt: RemotePrompt = {
            id: ev.id,
            kind: ev.kind,
            text: ev.text,
            ...(ev.host !== undefined ? { host: ev.host } : {}),
            ...(ev.fingerprint !== undefined ? { fingerprint: ev.fingerprint } : {}),
          };
          const timer = setTimeout(() => {
            if (op.pending?.prompt.id !== prompt.id) return;
            this.clearPending(op);
            this.sendCmd(op, { t: 'decline', id: prompt.id });
          }, this.promptTimeoutMs);
          op.pending = { prompt, timer };
          op.wake?.();
        } else {
          const done: Extract<RemoteStep, { done: true }> = ev.ok
            ? { done: true, ok: true, ...(ev.output ? { output: ev.output } : {}) }
            : {
                done: true,
                ok: false,
                code: ev.code ?? 'git_failed',
                ...(ev.message ? { message: ev.message } : {}),
                ...(ev.detail ? { detail: ev.detail } : {}),
              };
          this.finish(op, done);
          return;
        }
      }
    } catch {
      // Stream closed or errored.
    } finally {
      this.closeConn(op);
      if (!op.done) {
        const code = op.cancelled ? 'cancelled' : op.timedOut ? 'timeout' : 'failed';
        const message = op.cancelled
          ? `git ${op.action}: cancelled`
          : op.timedOut
            ? `git ${op.action} took too long`
            : 'machine stream closed unexpectedly';
        this.finish(op, { done: true, ok: false, code, message });
      }
    }
  }

  private finish(op: ActiveOp, done: Extract<RemoteStep, { done: true }>): void {
    if (op.done) return;
    op.done = done;
    if (op.totalTimer !== undefined) {
      clearTimeout(op.totalTimer);
      op.totalTimer = undefined;
    }
    this.clearPending(op);
    if (this.ops.get(op.id) === op) this.ops.delete(op.id);
    const failCode = done.ok ? undefined : done.code;
    this.o.audit.log(op.who, `git.${op.action}.done`, {
      ...op.auditFields,
      machine: op.machine,
      ok: done.ok,
      ...(failCode ? { code: failCode } : {}),
    });
    this.o.onDone(op.machine, op.repo, op.action, done.ok, failCode);
    op.wake?.();
  }

  // Only the current prompt matters. A slow client skips superseded prompts
  // and always sees the final result, even if nobody answered the last prompt.
  private steps(op: ActiveOp, signal?: AbortSignal): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    let shown: RemotePrompt | undefined;
    const cancel = () => {
      signal?.removeEventListener('abort', cancel);
      this.cancel(op.machine, op.id);
    };
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
    return new ReadableStream<Uint8Array>({
      async pull(out) {
        while (!op.done && op.pending?.prompt === shown) {
          await new Promise<void>((resolve) => {
            op.wake = resolve;
          });
          op.wake = undefined;
        }
        shown = op.pending?.prompt;
        const step: RemoteStep = op.done ?? { op: op.id, prompt: shown ?? null };
        out.enqueue(encoder.encode(JSON.stringify(step) + '\n'));
        if (op.done) {
          signal?.removeEventListener('abort', cancel);
          out.close();
        }
      },
      cancel,
    });
  }
}

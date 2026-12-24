import { hubWorker, StateWorker, type StateWorkerClient, type StateWorkerPool } from '../../../backend/plugin-api/worker.ts';
import type { AccessLogWorkerData, operations } from './state-worker.ts';
import { AccessLog, Result, type Access, type AccessLogOptions } from './accesslog.ts';

type Worker = StateWorkerClient<ReturnType<typeof operations>>;

export interface WorkerAccessLogOptions extends AccessLogOptions {
  /** Shared hub-db state worker pool (priority: high so audit writes are never starved). */
  pool?: StateWorkerPool;
}

/** The persisted log runs on the hub's worker, including durable releases. */
export class WorkerAccessLog {
  private readonly worker?: Worker;
  private readonly pooled: boolean;
  private used = false;
  private readonly memory?: AccessLog;
  private readonly options: AccessLogOptions;

  constructor(options: WorkerAccessLogOptions) {
    this.options = options;
    const { logger, pool, ...opts } = options;
    if (opts.db) {
      const data: AccessLogWorkerData = { kind: 'vault', options: opts };
      if (pool?.ownsDomain(opts.db)) {
        this.pooled = true;
        this.worker = pool.open<ReturnType<typeof operations>>(data, { name: 'vault', priority: 'high', onLog: logger });
      } else {
        this.pooled = false;
        this.worker = new StateWorker(() => hubWorker<AccessLogWorkerData>(data), logger);
      }
    } else {
      this.pooled = false;
      this.memory = new AccessLog(options);
    }
  }

  async add(rec: Omit<Access, 'id'>, coalesce: boolean, durable: boolean): Promise<{ kept: Access; ok: boolean }> {
    if (this.memory) return this.memory.add(rec, coalesce, durable);
    this.used = true;
    try {
      return await this.worker!.write('add', AbortSignal.timeout(15_000), rec, coalesce, durable);
    } catch (e) {
      this.options.logger(`vault: access log: ${(e as Error).message}`);
      return { kept: { ...rec, id: 0, result: durable ? Result.LogFailed : rec.result }, ok: !durable };
    }
  }

  async list(): Promise<Access[]> {
    if (this.memory) return this.memory.list();
    this.used = true;
    try {
      return await this.worker!.request('list', AbortSignal.timeout(15_000));
    } catch (e) {
      this.options.logger(`vault: access log: ${(e as Error).message}`);
      return [];
    }
  }

  async close(): Promise<void> {
    this.memory?.close();
    if (!this.worker) return;
    if (this.pooled) {
      // Pooled slot.close() invokes ops.dispose() (AccessLog.close()) only when
      // opened and enforces closeGraceMs if the underlying disk is stalled.
      await this.worker.close();
      return;
    }
    try {
      // Non-blocking request() lets the 1s timeout reach finally -> terminate() on a stalled disk.
      if (this.used) await this.worker.request('close', AbortSignal.timeout(1000));
    } catch {
      // A stalled disk may outlast the hub.
    } finally {
      await this.worker.close();
    }
  }
}

// Hub-side worker proxy for Whiteboard SQLite persistence, offloading
// synchronous node:sqlite reads/writes (up to 16 MiB) onto a dedicated thread.
import { Fail } from '../../../backend/plugin-api/errors.ts';
import { hubWorker } from '../../../backend/plugin-api/worker.ts';
import type { Logger } from '../../../backend/plugin-api/log.ts';
import { StateWorker } from '../../../backend/plugin-api/worker.ts';
import type { WhiteboardWorkerData, operations } from './state-worker.ts';
import { MemoryWhiteboardStore } from './store.ts';
import type {
  BindWorkspacesInput,
  BindWorkspacesResult,
  BoardFile,
  CreateBoardInput,
  CreateBoardResult,
  DeleteBoardResult,
  RenameBoardResult,
  SaveBoardInput,
  SaveBoardResult,
  WhiteboardListFilter,
  WhiteboardPersistence,
  WhiteboardRecord,
  WhiteboardSummary,
} from './types.ts';

type Worker = StateWorker<ReturnType<typeof operations>>;

export interface WorkerWhiteboardStoreOptions {
  /** Override per-request worker timeout in ms (default 20_000; tests). */
  timeoutMs?: number;
  /** Override StateWorker instance (tests). */
  worker?: Worker;
  spawn?: typeof hubWorker;
  settingsFile?: string;
}

const DEFAULT_WORKER_TIMEOUT_MS = 20_000;

export class WorkerWhiteboardStore implements WhiteboardPersistence {
  private readonly worker?: Worker;
  private readonly fallback?: MemoryWhiteboardStore;
  readonly file: string;
  private readonly timeoutMs: number;
  private readonly log: Logger;

  constructor(file: string, log: Logger, opts: WorkerWhiteboardStoreOptions = {}) {
    this.file = file;
    this.log = log;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS;
    if (opts.worker) this.worker = opts.worker;
    else if (file)
      this.worker = new StateWorker(
        () => (opts.spawn ?? hubWorker)<WhiteboardWorkerData>({ kind: 'whiteboard', path: file, settingsFile: opts.settingsFile }),
        log,
      );
    else this.fallback = new MemoryWhiteboardStore();
  }

  private async run<T>(f: (worker: Worker, signal: AbortSignal) => Promise<T>): Promise<T> {
    if (!this.worker) throw new Fail('io', 500, 'whiteboard store worker unavailable');
    const signal = AbortSignal.timeout(this.timeoutMs);
    try {
      return await f(this.worker, signal);
    } catch (e) {
      this.log(`whiteboard store: ${(e as Error).message}`);
      if (e instanceof Fail) throw e;
      if (signal.aborted || (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError'))) {
        throw new Fail('timeout', 504, 'whiteboard store operation timed out');
      }
      throw new Fail('io', 500, 'whiteboard store operation failed');
    }
  }

  list(filter?: WhiteboardListFilter): Promise<WhiteboardSummary[]> {
    if (this.fallback) return this.fallback.list(filter);
    return this.run((w, s) => w.request('list', s, filter));
  }

  get(id: string): Promise<WhiteboardRecord | undefined> {
    if (this.fallback) return this.fallback.get(id);
    return this.run((w, s) => w.request('get', s, id));
  }

  getFile(boardId: string, fileId: string): Promise<BoardFile | undefined> {
    if (this.fallback) return this.fallback.getFile(boardId, fileId);
    return this.run((w, s) => w.request('getFile', s, boardId, fileId));
  }

  summary(id: string): Promise<WhiteboardSummary | undefined> {
    if (this.fallback) return this.fallback.summary(id);
    return this.run((w, s) => w.request('summary', s, id));
  }

  create(input: CreateBoardInput): Promise<CreateBoardResult> {
    if (this.fallback) return this.fallback.create(input);
    return this.run((w, s) => w.write('create', s, input));
  }

  save(id: string, input: SaveBoardInput): Promise<SaveBoardResult> {
    if (this.fallback) return this.fallback.save(id, input);
    return this.run((w, s) => w.request('save', s, id, input));
  }

  setWorkspaces(id: string, input: BindWorkspacesInput): Promise<BindWorkspacesResult> {
    if (this.fallback) return this.fallback.setWorkspaces(id, input);
    return this.run((w, s) => w.write('setWorkspaces', s, id, input));
  }

  rename(id: string, title: string, nowMs?: number): Promise<RenameBoardResult> {
    if (this.fallback) return this.fallback.rename(id, title, nowMs);
    return this.run((w, s) => w.request('rename', s, id, title, nowMs));
  }

  delete(id: string): Promise<DeleteBoardResult> {
    if (this.fallback) return this.fallback.delete(id);
    return this.run((w, s) => w.request('delete', s, id));
  }

  async forgetMachine(machine: string): Promise<number> {
    if (this.fallback) return this.fallback.forgetMachine(machine);
    return this.run((w, s) => w.write('forgetMachine', s, machine));
  }

  async close(): Promise<void> {
    await this.worker?.close();
  }
}

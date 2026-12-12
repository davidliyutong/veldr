// The whiteboard store's operations on the hub's state worker thread
// (hosts/common/hub-state-worker.ts runs them for the kind 'whiteboard'),
// which WorkerWhiteboardStore (store-worker.ts) requests.
import { stateLog } from '#shared/lib/state-worker.ts';
import { WhiteboardStore } from './store.ts';
import type { CreateBoardInput, SaveBoardInput, WhiteboardListFilter, WorkspaceRef } from './types.ts';

/** What the worker thread of the whiteboard store starts with. */
export interface WhiteboardWorkerData {
  kind: 'whiteboard';
  path: string;
}

export function whiteboardOperations(path: string) {
  const store = new WhiteboardStore(path, stateLog);
  return {
    list: (_signal: AbortSignal, filter?: WhiteboardListFilter) => store.list(filter),
    get: (_signal: AbortSignal, id: string) => store.get(id),
    create: (_signal: AbortSignal, input: CreateBoardInput) => store.create(input),
    save: (_signal: AbortSignal, id: string, input: SaveBoardInput) => store.save(id, input),
    setWorkspaces: (_signal: AbortSignal, id: string, workspaces: WorkspaceRef[], nowMs?: number) =>
      store.setWorkspaces(id, workspaces, nowMs),
    rename: (_signal: AbortSignal, id: string, title: string, nowMs?: number) => store.rename(id, title, nowMs),
    delete: (_signal: AbortSignal, id: string) => store.delete(id),
    forgetMachine: (_signal: AbortSignal, machine: string) => store.forgetMachine(machine),
  };
}

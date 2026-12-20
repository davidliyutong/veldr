import { stateLog } from '../../../backend/plugin-api/worker.ts';
import { WhiteboardStore, prepareBoardStorage } from './store.ts';
import type { BindWorkspacesInput, CreateBoardInput, SaveBoardInput, WhiteboardListFilter } from './types.ts';

/** What the worker thread of the whiteboard store starts with. */
export interface WhiteboardWorkerData {
  kind: 'whiteboard';
  path: string;
  settingsFile?: string;
}

export function operations({ path, settingsFile }: WhiteboardWorkerData) {
  if (settingsFile) prepareBoardStorage(settingsFile, path);
  const store = new WhiteboardStore(path, stateLog);
  return {
    list: (_signal: AbortSignal, filter?: WhiteboardListFilter) => store.list(filter),
    get: (_signal: AbortSignal, id: string) => store.get(id),
    summary: (_signal: AbortSignal, id: string) => store.summary(id),
    create: (_signal: AbortSignal, input: CreateBoardInput) => store.create(input),
    save: (_signal: AbortSignal, id: string, input: SaveBoardInput) => store.save(id, input),
    setWorkspaces: (_signal: AbortSignal, id: string, input: BindWorkspacesInput) => store.setWorkspaces(id, input),
    rename: (_signal: AbortSignal, id: string, title: string, nowMs?: number) => store.rename(id, title, nowMs),
    delete: (_signal: AbortSignal, id: string) => store.delete(id),
    forgetMachine: (_signal: AbortSignal, machine: string) => store.forgetMachine(machine),
  };
}

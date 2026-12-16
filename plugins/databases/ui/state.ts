// @state database-summaries | Window and connection generation | reconnect, identity or connection change | re-read summaries from the hub | never retry a query or replace row drafts | Saved database connections
// @state-input window-access | Session changes clear summaries and abort the pending fetch
import { useAccess } from '@host/access';
import { listReader } from '@host/listReader';
// Shared reactive state for the Database Viewer plugin: external connection
// summaries, single-flight owed reload, /ws broadcast dispatch (`connections`,
// `sessions`, `table`), and /ws reconnect resynchronization.
import { create } from 'zustand';
import { onReconnect } from '@host/reconnect';
import { databasesApi, dbErrorText, type DbConnectionSummary } from './api';

export interface DatabaseChangeEvent {
  seq: number;
  m: string;
  kind: 'connections' | 'sessions' | 'table' | 'reconnect';
  sessionId?: string;
  table?: string;
}

export interface DatabasesState {
  connections: DbConnectionSummary[];
  connectionsLoaded: boolean;
  connectionsError: string | null;
  lastEvent?: DatabaseChangeEvent;
}

export const useDatabases = create<DatabasesState>(() => ({
  connections: [],
  connectionsLoaded: false,
  connectionsError: null,
}));

let eventSeq = 0;
const summaries = listReader(
  (signal) => databasesApi.listConnections(signal),
  ({ connections }) => useDatabases.setState({ connections, connectionsLoaded: true, connectionsError: null }),
  (e) => useDatabases.setState({ connectionsError: dbErrorText(e), connectionsLoaded: true }),
);

export async function loadDatabaseConnections(opts?: { fresh?: boolean }): Promise<DbConnectionSummary[]> {
  return (await summaries.load(opts?.fresh))?.connections ?? [];
}

export function bindDatabaseReads(signal: AbortSignal) {
  summaries.bind(signal, () => {
    clearSummaries();
  });
  const access = useAccess.subscribe(reset);
  const reconnect = onReconnect(resyncDatabases);
  return () => {
    access();
    reconnect();
  };
}

function clearSummaries() {
  useDatabases.setState({ connections: [], connectionsLoaded: false, connectionsError: null, lastEvent: undefined });
}

function reset() {
  if (!summaries.enabled()) return;
  const resume = summaries.reset() || useDatabases.getState().connectionsLoaded;
  clearSummaries();
  if (resume) {
    void loadDatabaseConnections().catch(() => {});
  }
}

export function databasesMessage(m: string, data: unknown): void {
  if (!summaries.enabled() || !data || typeof data !== 'object') return;
  const d = data as {
    t?: unknown;
    kind?: unknown;
    sessionId?: unknown;
    table?: unknown;
  };
  if (d.t !== 'changed') return;
  const kind = d.kind === 'connections' || d.kind === 'sessions' || d.kind === 'table' ? d.kind : 'connections';
  if (kind === 'connections') {
    void loadDatabaseConnections({ fresh: true }).catch(() => {});
  }
  useDatabases.setState({
    lastEvent: {
      seq: ++eventSeq,
      m,
      kind,
      ...(typeof d.sessionId === 'string' ? { sessionId: d.sessionId } : {}),
      ...(typeof d.table === 'string' ? { table: d.table } : {}),
    },
  });
}

export function resyncDatabases() {
  reset();
  if (!summaries.enabled()) return;
  useDatabases.setState({
    lastEvent: { seq: ++eventSeq, m: '', kind: 'reconnect' },
  });
}

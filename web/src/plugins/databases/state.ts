// Shared reactive state for the Database Viewer plugin: external connection
// summaries, single-flight owed reload, /ws broadcast dispatch (`connections`,
// `sessions`, `table`), and /ws reconnect resynchronization.
import { create } from 'zustand';
import { onReconnect } from '../../lib/reconnect';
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

let inflightConnections: Promise<DbConnectionSummary[]> | undefined;
let reloadConnectionsNeeded = false;
let eventSeq = 0;

export function loadDatabaseConnections(opts?: { fresh?: boolean }): Promise<DbConnectionSummary[]> {
  if (inflightConnections) {
    if (!opts?.fresh) return inflightConnections;
    reloadConnectionsNeeded = true;
    return inflightConnections.catch(() => []).then(() => inflightConnections ?? loadDatabaseConnections());
  }
  const run = (): Promise<DbConnectionSummary[]> =>
    databasesApi
      .listConnections()
      .then((res) => {
        useDatabases.setState({
          connections: res.connections,
          connectionsLoaded: true,
          connectionsError: null,
        });
        return res.connections;
      })
      .catch((e: unknown) => {
        const msg = dbErrorText(e);
        useDatabases.setState({ connectionsError: msg, connectionsLoaded: true });
        throw e;
      })
      .finally(() => {
        if (reloadConnectionsNeeded) {
          reloadConnectionsNeeded = false;
          inflightConnections = run();
          void inflightConnections.catch(() => {});
        } else {
          inflightConnections = undefined;
        }
      });
  inflightConnections = run();
  return inflightConnections;
}

export function databasesMessage(m: string, data: unknown): void {
  if (!data || typeof data !== 'object') return;
  const d = data as { t?: unknown; kind?: unknown; sessionId?: unknown; table?: unknown };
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

onReconnect(() => {
  if (useDatabases.getState().connectionsLoaded) {
    void loadDatabaseConnections({ fresh: true }).catch(() => {});
  }
  useDatabases.setState({
    lastEvent: { seq: ++eventSeq, m: '', kind: 'reconnect' },
  });
});

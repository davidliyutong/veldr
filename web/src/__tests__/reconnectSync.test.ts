// @vitest-environment jsdom
//
// Cross-module /ws reconnect resynchronization, single-flight owed-reload
// (`reloadNeeded`) guarantees, and search file-activity staleness tracking.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { providersMessage, useProviders } from '../ai/providers';
import { onDepsChanged } from '../lib/depsApi';
import { emitReconnect } from '../lib/reconnect';
import { useAi } from '../plugins/ai/state';
import { browserMessage, loadForwards, useForwards } from '../plugins/browser/api';
import { useCollab } from '../plugins/collab/api';
import { databasesMessage, loadDatabaseConnections, useDatabases } from '../plugins/databases/state';
import { fileDecorationsApi } from '../plugins/files/decorations';
import { notifyFileActivity } from '../plugins/files/gone';
import { FileDecorationsService } from '../plugins/platform';
import { withService } from './fixtures';
import { runSearch, setSearch, useSearch } from '../plugins/search/state';
import { applyWhiteboardMessage, loadWhiteboards, useWhiteboards } from '../plugins/whiteboard/state';

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });

withService(FileDecorationsService, fileDecorationsApi);

describe('single-flight owed-reload & /ws reconnect resynchronization', () => {
  beforeEach(() => {
    useProviders.setState({ loaded: false, rev: 0, providers: [], purposes: [], addable: [], problems: [], models: {} });
    useWhiteboards.setState({ boards: {}, order: [], loaded: false, loading: false, deleted: {}, lastChange: {} });
    useForwards.setState({ forwards: [], unrestored: [], available: undefined, rev: 0 });
    useDatabases.setState({ connections: [], connectionsLoaded: false, connectionsError: null, lastEvent: undefined });
    useAi.setState({ status: undefined, statusLoading: false, cacheRev: 0, habitsRev: 0 });
    useCollab.setState({ hubId: '', workspaces: [], sessions: [], messagesBySession: {} });
    setSearch({ query: '', result: undefined, stale: false, busy: false, error: undefined });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('queues an owed reload when a /ws change arrives while a single-flight list fetch is already running', async () => {
    let providerCalls = 0;
    let releaseFirstProvider!: () => void;
    const firstProviderGate = new Promise<void>((r) => (releaseFirstProvider = r));

    let boardCalls = 0;
    let releaseFirstBoard!: () => void;
    const firstBoardGate = new Promise<void>((r) => (releaseFirstBoard = r));

    let forwardCalls = 0;
    let releaseFirstForward!: () => void;
    const firstForwardGate = new Promise<void>((r) => (releaseFirstForward = r));

    let dbCalls = 0;
    let releaseFirstDb!: () => void;
    const firstDbGate = new Promise<void>((r) => (releaseFirstDb = r));

    vi.stubGlobal('fetch', async (input: string) => {
      const url = new URL(input, 'http://x').pathname;
      if (url === '/api/p/providers') {
        const call = ++providerCalls;
        if (call === 1) await firstProviderGate;
        return json({
          rev: call,
          providers: [{ id: `p${call}`, type: 'openai', enabled: true }],
          purposes: [],
          addable: [],
        });
      }
      if (url === '/api/p/whiteboard/boards') {
        const call = ++boardCalls;
        if (call === 1) await firstBoardGate;
        return json({
          boards: [{ id: `b${call}`, title: `Board ${call}`, version: call, bytes: 0, createdAt: call, updatedAt: call, workspaces: [] }],
        });
      }
      if (url === '/api/p/browser/forwards') {
        const call = ++forwardCalls;
        if (call === 1) await firstForwardGate;
        return json({
          available: true,
          rev: call,
          forwards: [{ m: 'm', port: 3000 + call, local: 3000 + call, created: 'now', connections: 0 }],
        });
      }
      if (url === '/api/p/databases/connections') {
        const call = ++dbCalls;
        if (call === 1) await firstDbGate;
        return json({
          connections: [
            {
              id: `c${call}`,
              name: `Conn ${call}`,
              engine: 'postgres',
              host: 'h',
              port: 5432,
              database: 'd',
              user: 'u',
              ssl: false,
              readOnly: false,
              hasPassword: true,
              updatedAt: 'now',
            },
          ],
        });
      }
      return json({});
    });

    // Start initial loads (held at call #1).
    const p1 = useProviders.getState().load();
    const w1 = loadWhiteboards();
    const f1 = loadForwards();
    const d1 = loadDatabaseConnections();

    // Deliver /ws change broadcasts while call #1 is still in flight.
    providersMessage({ t: 'changed', rev: 2 });
    applyWhiteboardMessage({ t: 'changed', kind: 'created', boardId: 'b2', version: 1 });
    browserMessage('', { t: 'forwards', rev: 2 });
    databasesMessage('', { t: 'changed', kind: 'connections' });

    // Release call #1 and wait for owed call #2 to finish.
    releaseFirstProvider();
    releaseFirstBoard();
    releaseFirstForward();
    releaseFirstDb();
    await Promise.all([p1, w1, f1, d1]);
    for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));

    expect(providerCalls).toBe(2);
    expect(useProviders.getState().providers.map((p) => p.id)).toEqual(['p2']);

    expect(boardCalls).toBe(2);
    expect(useWhiteboards.getState().order).toEqual(['b2']);

    expect(forwardCalls).toBe(2);
    expect(useForwards.getState().forwards.map((f) => f.port)).toEqual([3002]);

    expect(dbCalls).toBe(2);
    expect(useDatabases.getState().connections.map((c) => c.id)).toEqual(['c2']);
  });

  it('resynchronizes active stores and active collab message threads on /ws reconnect', async () => {
    const requested: string[] = [];
    vi.stubGlobal('fetch', async (input: string) => {
      const url = new URL(input, 'http://x').pathname;
      requested.push(url);
      if (url === '/api/p/providers') return json({ rev: 5, providers: [], purposes: [], addable: [] });
      if (url === '/api/p/whiteboard/boards') return json({ boards: [] });
      if (url === '/api/p/browser/forwards') return json({ available: true, rev: 5, forwards: [] });
      if (url === '/api/p/databases/connections') return json({ connections: [] });
      if (url === '/api/p/collab') return json({ hubId: 'h1', workspaces: [], sessions: [], approvals: [], questions: [] });
      if (url === '/api/p/collab/config') return json({ releases: [], activations: [] });
      if (url === '/api/p/collab/messages/s1') return json({ received: [], sent: [] });
      return json({});
    });

    useProviders.setState({ loaded: true, rev: 1, models: { local: { models: [] } } });
    useWhiteboards.setState({ loaded: true });
    useForwards.setState({ available: true });
    useDatabases.setState({ connectionsLoaded: true });
    useCollab.setState({ hubId: 'h1', messagesBySession: { s1: { received: [], sent: [] } } });

    let depsNotified = 0;
    const offDeps = onDepsChanged(() => depsNotified++);
    try {
      emitReconnect();
      for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));

      expect(depsNotified).toBe(1);
      expect(useAi.getState().cacheRev).toBe(1);
      expect(useAi.getState().habitsRev).toBe(1);
      expect(useProviders.getState().models.local).toBeUndefined();
      expect(requested).toContain('/api/p/providers');
      expect(requested).toContain('/api/p/whiteboard/boards');
      expect(requested).toContain('/api/p/browser/forwards');
      expect(requested).toContain('/api/p/databases/connections');
      expect(requested).toContain('/api/p/collab');
      expect(requested).toContain('/api/p/collab/messages/s1');
    } finally {
      offDeps();
    }
  });

  it('marks project search stale on file activity inside the searched directory and re-runs cleanly', async () => {
    let searchCalls = 0;
    vi.stubGlobal('fetch', async (input: string) => {
      const url = new URL(input, 'http://x').pathname;
      if (url.endsWith('/p/search/search')) {
        searchCalls++;
        return json({ engine: 'rg', dir: '/proj', files: [], matchCount: searchCalls, truncated: false });
      }
      return json({});
    });

    setSearch({ query: 'needle' });
    await runSearch('m', '/proj');
    expect(searchCalls).toBe(1);
    expect(useSearch.getState().stale).toBe(false);

    // Unrelated directory does not mark search stale.
    notifyFileActivity('m', '/other/file.ts', true);
    expect(useSearch.getState().stale).toBe(false);

    // Activity inside /proj marks result stale so runSearch re-executes without force=true.
    notifyFileActivity('m', '/proj/src/new.ts', true);
    expect(useSearch.getState().stale).toBe(true);

    await runSearch('m', '/proj');
    expect(searchCalls).toBe(2);
    expect(useSearch.getState().stale).toBe(false);
  });
});

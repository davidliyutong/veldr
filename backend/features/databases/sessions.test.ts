import { describe, expect, test } from 'bun:test';
import { discard } from '#shared/lib/log.ts';
import { SessionManager } from './sessions.ts';
import type { DbDriver } from './types.ts';

function fakeDriver(onClose: () => void): DbDriver {
  return {
    engine: 'postgres',
    readOnly: false,
    ping: async () => {},
    schema: async () => ({ engine: 'postgres', database: 'd', readOnly: false, objects: [] }),
    queryRows: async () => ({ columns: [], rows: [], page: 1, pageSize: 50, total: 0, hasMore: false, primaryKeys: [], readOnly: false }),
    fetchCell: async () => ({ value: null, byteLength: 4, sha256: '0'.repeat(64), kind: 'null' }),
    insertRow: async () => ({ inserted: 1 }),
    updateRow: async () => ({ updated: 1 }),
    deleteRow: async () => ({ deleted: 1 }),
    deleteRows: async () => ({ deleted: 1 }),
    close: async () => {
      onClose();
    },
  };
}

describe('SessionManager', () => {
  test('enforces maxSessions cap and reaps idle sessions automatically', async () => {
    let clock = 10_000;
    const closed: string[] = [];
    const mgr = new SessionManager({
      maxSessions: () => 2,
      idleMs: () => 5_000,
      now: () => clock,
      logger: discard,
    });

    await mgr.withSession(
      'db_0000000000000001',
      'postgres',
      async () => fakeDriver(() => closed.push('1')),
      async () => 'ok',
    );
    await mgr.withSession(
      'db_0000000000000002',
      'mysql',
      async () => fakeDriver(() => closed.push('2')),
      async () => 'ok',
    );
    expect(mgr.size).toBe(2);

    // Third session is refused while both are within idle window.
    await expect(
      mgr.withSession(
        'db_0000000000000003',
        'mongodb',
        async () => fakeDriver(() => closed.push('3')),
        async () => 'ok',
      ),
    ).rejects.toMatchObject({ code: 'too_many_sessions', status: 429 });

    // Advance past idle timeout: opening a third session reaps idle ones first and succeeds.
    clock += 6_000;
    await mgr.withSession(
      'db_0000000000000003',
      'mongodb',
      async () => fakeDriver(() => closed.push('3')),
      async () => 'ok',
    );
    expect(closed.sort()).toEqual(['1', '2']);
    expect(mgr.size).toBe(1);

    await mgr.closeAll();
    expect(mgr.size).toBe(0);
    expect(closed).toContain('3');
  });

  test('defers closing a session with in-flight work until the request completes', async () => {
    let closedCount = 0;
    let releaseWork!: () => void;
    let notifyStarted!: () => void;
    const started = new Promise<void>((r) => (notifyStarted = r));
    const mgr = new SessionManager({ logger: discard });

    const work = mgr.withSession(
      'db_0000000000000001',
      'postgres',
      async () => fakeDriver(() => closedCount++),
      async () => {
        notifyStarted();
        await new Promise<void>((r) => (releaseWork = r));
        return 'done';
      },
    );

    await started;
    await mgr.close('db_0000000000000001');
    expect(closedCount).toBe(0);

    releaseWork();
    expect(await work).toBe('done');
    expect(closedCount).toBe(1);
    expect(mgr.size).toBe(0);
  });
});

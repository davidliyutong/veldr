import { describe, expect, test } from 'bun:test';
import { discard } from '../../../../backend/shared/lib/log.ts';
import type { DbDriver, RemoteEngine } from '../../shared/types.ts';
import { SessionManager } from '../sessions.ts';

function driver(close: DbDriver['close']): DbDriver {
  const unused = async (): Promise<never> => {
    throw new Error('unexpected query');
  };
  return {
    engine: 'postgres',
    readOnly: false,
    close,
    ping: unused,
    schema: unused,
    queryRows: unused,
    fetchCell: unused,
    insertRow: unused,
    updateRow: unused,
    deleteRow: unused,
    deleteRows: unused,
  };
}

const done = async () => 'done';
const full = { code: 'too_many_sessions', status: 429 };

describe('SessionManager', () => {
  test('reaps idle drivers before applying the cap and releases the rest at shutdown', async () => {
    let clock = 10_000;
    const closed: string[] = [];
    const mgr = new SessionManager({ maxSessions: () => 2, idleMs: () => 5_000, now: () => clock, logger: discard });
    const use = (id: string, engine: RemoteEngine) =>
      mgr.withSession(
        id,
        engine,
        async () =>
          driver(async () => {
            closed.push(id);
          }),
        done,
      );
    await use('a', 'postgres');
    await use('b', 'mysql');
    expect(mgr.size).toBe(2);
    await expect(use('c', 'mongodb')).rejects.toMatchObject(full);
    clock += 6_000;
    await use('c', 'mongodb');
    expect(closed.sort()).toEqual(['a', 'b']);
    expect(mgr.size).toBe(1);
    await mgr.closeAll();
    expect(mgr.size).toBe(0);
    expect(closed).toEqual(['a', 'b', 'c']);
  });

  test('one open serves simultaneous callers and holds its slot through driver shutdown', async () => {
    const mgr = new SessionManager({ logger: discard, maxSessions: () => 1 });
    const opened = Promise.withResolvers<DbDriver>();
    const closing = Promise.withResolvers<void>();
    let opens = 0;
    const use = (id: string) =>
      mgr.withSession(
        id,
        'postgres',
        () => {
          opens++;
          return opens === 1 ? opened.promise : Promise.resolve(driver(async () => {}));
        },
        done,
      );
    const both = Promise.all([use('a'), use('a')]);
    await expect(use('b')).rejects.toMatchObject(full);
    expect(opens).toBe(1);
    opened.resolve(driver(() => closing.promise));
    expect(await both).toEqual(['done', 'done']);
    const waiting = mgr.close('a');
    await expect(use('b')).rejects.toMatchObject(full);
    closing.resolve();
    expect(await waiting).toBe(true);
    await use('b');
    expect(opens).toBe(2);
    await mgr.closeAll();
  });

  test('a cancelled probe keeps its own slot until the late driver closes', async () => {
    const mgr = new SessionManager({ logger: discard, maxSessions: () => 2 });
    const use = (id: string) => mgr.withSession(id, 'postgres', async () => driver(async () => {}), done);
    await use('a');
    const started = Promise.withResolvers<void>();
    const opened = Promise.withResolvers<DbDriver>();
    const disposed = Promise.withResolvers<void>();
    const abort = new AbortController();
    const events: string[] = [];
    const probe = mgr.withSession(
      { probe: 'a', signal: abort.signal },
      'postgres',
      () => {
        started.resolve();
        return opened.promise;
      },
      async () => events.push('ping'),
      () => disposed.resolve(),
    );
    await started.promise;
    abort.abort(new Error('probe cancelled'));
    await expect(probe).rejects.toThrow('probe cancelled');
    await expect(use('b')).rejects.toMatchObject(full);
    opened.resolve(
      driver(async () => {
        events.push('close');
      }),
    );
    await disposed.promise;
    expect(events).toEqual(['close']);
    expect(mgr.list()).toMatchObject([{ connId: 'a' }]);
    await use('b');
    await mgr.closeAll();
  });

  test('a retired open cannot start work or remove a replacement of the same ID', async () => {
    const mgr = new SessionManager({ logger: discard, maxSessions: () => 2 });
    const started = Promise.withResolvers<void>();
    const opened = Promise.withResolvers<DbDriver>();
    const events: string[] = [];
    const old = mgr.withSession(
      'a',
      'postgres',
      () => {
        started.resolve();
        return opened.promise;
      },
      async () => events.push('stale query'),
      () => events.push('release'),
    );
    await started.promise;
    await mgr.closeAll();
    const replacement = driver(async () => {
      events.push('new close');
    });
    await mgr.withSession('a', 'mysql', async () => replacement, done);
    opened.resolve(
      driver(async () => {
        events.push('old close');
      }),
    );
    await expect(old).rejects.toMatchObject({ code: 'session_closed', status: 410 });
    expect(mgr.list()).toMatchObject([{ connId: 'a', engine: 'mysql', inFlight: 0 }]);
    expect(events).toEqual(['old close', 'release']);
    await mgr.closeAll();
    expect(events).toEqual(['old close', 'release', 'new close']);
  });

  test('a failed open releases the slot and every caller’s redaction registration once', async () => {
    const mgr = new SessionManager({ logger: discard, maxSessions: () => 1 });
    let opens = 0;
    const released: number[] = [];
    const use = (id: number) =>
      mgr.withSession(
        'a',
        'postgres',
        async () => {
          opens++;
          throw new Error('open failed');
        },
        done,
        () => released.push(id),
      );
    const results = await Promise.allSettled([use(1), use(2)]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(opens).toBe(1);
    expect(released.sort()).toEqual([1, 2]);
    expect(mgr.size).toBe(0);
    await mgr.withSession('a', 'postgres', async () => driver(async () => {}), done);
    await mgr.closeAll();
  });

  test('a running request finishes on its own driver even if the same ID reopens', async () => {
    const mgr = new SessionManager({ logger: discard });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let closes = 0;
    const open = async () =>
      driver(async () => {
        closes++;
      });
    const work = mgr.withSession('a', 'postgres', open, async () => {
      started.resolve();
      await release.promise;
      return 'done';
    });
    await started.promise;
    expect(await mgr.close('a')).toBe(true);
    expect(await mgr.close('a')).toBe(false);
    expect(closes).toBe(0);
    await mgr.withSession('a', 'postgres', open, done);
    release.resolve();
    expect(await work).toBe('done');
    expect(closes).toBe(1);
    expect(mgr.size).toBe(1);
    await mgr.closeAll();
    expect(closes).toBe(2);
  });
});

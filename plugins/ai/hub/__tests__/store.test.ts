import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Fail } from '../../../../backend/kernel/fail.ts';
import { openShared } from '../../../../backend/shared/store/index.ts';
import {
  AI_SCHEMA_VERSION,
  AiStore,
  CACHE_FILES_LIMIT,
  HABIT_MAX_CHARS,
  HABITS_MAX_ROWS,
  HABITS_PER_USER,
  HABITS_TTL_MS,
  MemoryAiStore,
  REVIEW_CACHE_TTL_MS,
  type ReviewCacheEntry,
} from '../store.ts';
import { WorkerAiStore } from '../store-worker.ts';

const sampleEntry = (i: number, overrides: Partial<ReviewCacheEntry> = {}): ReviewCacheEntry => ({
  cacheKey: `${String(i).padStart(64, '0')}`,
  machine: 'local',
  repo: '/repo/app',
  path: `src/file${i}.ts`,
  hunkDigest: `${String(i).padStart(64, 'a')}`,
  language: 'en',
  provider: 'openai',
  model: 'gpt-4.1-mini',
  promptVersion: 'v1',
  explanation: `Explanation ${i}: ${'x'.repeat(200)}`,
  ...overrides,
});

describe('AiStore (SQLite hub DB)', () => {
  test('aggregates long-term usage daily across ranges without evicting old days', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-store-'));
    try {
      const store = new AiStore(join(dir, 'hub-test.db'), () => {});
      store.recordUsage({
        day: '2025-01-10',
        task: 'commit',
        provider: 'openai',
        model: 'gpt-4.1-mini',
        requests: 1,
        ok: 1,
        inputTokens: 500,
        outputTokens: 60,
        durationMs: 420,
        costUsdMicros: 300,
      });
      store.recordUsage({
        day: '2026-11-28',
        task: 'explain',
        provider: 'anthropic',
        model: 'claude-haiku-4-5',
        requests: 2,
        ok: 2,
        inputTokens: 800,
        outputTokens: 200,
        durationMs: 900,
        costUsdMicros: 1600,
      });

      const nowMs = Date.parse('2026-11-29T00:00:00Z');
      const week = store.queryUsage('7d', nowMs);
      expect(week.totals.requests).toBe(2);
      expect(week.byTask).toHaveLength(1);
      expect(week.byTask[0]!.task).toBe('explain');

      const all = store.queryUsage('all', nowMs);
      expect(all.totals.requests).toBe(3);
      expect(all.totals.inputTokens).toBe(1300);
      expect(all.totals.costUsdMicros).toBe(1900);
      expect(all.byDay.map((d) => d.day)).toEqual(['2025-01-10', '2026-11-28']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('evicts expired entries first, then LRU to stay within byte cap, and supports all 5 clear scopes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-cache-'));
    try {
      const dbPath = join(dir, 'hub-test.db');
      const t0 = Date.parse('2026-10-01T00:00:00Z');
      // Small byte cap (~1100 bytes fits ~2 entries of ~400 bytes each).
      const store = new AiStore(dbPath, () => {}, { maxBytes: 1100, ttlMs: REVIEW_CACHE_TTL_MS });

      const e1 = sampleEntry(1, { repo: '/repo/a' });
      const e2 = sampleEntry(2, { repo: '/repo/a' });
      const e3 = sampleEntry(3, { repo: '/repo/b' });
      store.putReviewBatch([e1], t0);
      store.putReviewBatch([e2], t0 + 1000);
      // Touch e1 so e2 becomes least recently used.
      expect(store.getReviewBatch([e1.cacheKey], t0 + 2000)[e1.cacheKey]?.explanation).toBe(e1.explanation);
      // Inserting e3 pushes over 1100 bytes -> evicts e2 (oldest last_accessed_at), keeps e1 and e3.
      store.putReviewBatch([e3], t0 + 3000);

      const got = store.getReviewBatch([e1.cacheKey, e2.cacheKey, e3.cacheKey], t0 + 4000);
      expect(got[e1.cacheKey]?.explanation).toBe(e1.explanation);
      expect(got[e2.cacheKey]?.explanation).toBeUndefined();
      expect(got[e3.cacheKey]?.explanation).toBe(e3.explanation);

      // Expired-first ordering: advance past e1's TTL while e3 is still alive (by giving e3 a fresher write).
      const e4 = sampleEntry(4, { repo: '/repo/c' });
      // Refresh e3 near end of e1's TTL, then insert e4 past e1's expiry -> e1 (expired) is evicted first, e3 survives.
      const almostExp = t0 + REVIEW_CACHE_TTL_MS - 500;
      store.putReviewBatch([e3], almostExp);
      const afterE1Exp = t0 + REVIEW_CACHE_TTL_MS + 100;
      store.putReviewBatch([e4], afterE1Exp);
      const afterExpEvict = store.getReviewBatch([e1.cacheKey, e3.cacheKey, e4.cacheKey], afterE1Exp + 1);
      expect(afterExpEvict[e1.cacheKey]?.explanation).toBeUndefined();
      expect(afterExpEvict[e3.cacheKey]?.explanation).toBe(e3.explanation);
      expect(afterExpEvict[e4.cacheKey]?.explanation).toBe(e4.explanation);

      // Granular clear across all 5 scopes on SQLite.
      const big = new AiStore(dbPath, () => {});
      big.clearCache({ scope: 'all' });
      const h1 = sampleEntry(10, { machine: 'm1', repo: '/r1', path: 'a.ts' });
      const h2 = sampleEntry(11, { machine: 'm1', repo: '/r1', path: 'a.ts' });
      const h3 = sampleEntry(12, { machine: 'm1', repo: '/r1', path: 'b.ts' });
      const h4 = sampleEntry(13, { machine: 'm1', repo: '/r2', path: 'c.ts' });
      const h5 = sampleEntry(14, { machine: 'm2', repo: '/r3', path: 'd.ts' });
      big.putReviewBatch([h1, h2, h3, h4, h5], t0);
      expect(big.cacheSummary(t0).totalEntries).toBe(5);

      expect(big.clearCache({ scope: 'hunk', machine: 'm1', repo: '/r1', path: 'a.ts', hunkDigest: h1.hunkDigest })).toBe(1);
      expect(big.cacheSummary(t0).totalEntries).toBe(4);
      expect(big.clearCache({ scope: 'file', machine: 'm1', repo: '/r1', path: 'a.ts' })).toBe(1);
      expect(big.cacheSummary(t0).totalEntries).toBe(3);
      expect(big.clearCache({ scope: 'repo', machine: 'm1', repo: '/r1' })).toBe(1);
      expect(big.cacheSummary(t0).totalEntries).toBe(2);
      expect(big.clearCache({ scope: 'machine', machine: 'm1' })).toBe(1);
      expect(big.cacheSummary(t0).totalEntries).toBe(1);
      expect(big.clearCache({ scope: 'all' })).toBe(1);
      expect(big.cacheSummary(t0).totalEntries).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('migrates to the current schema: the review cache table is recreated without context_digest, the counters table added', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-schema-'));
    try {
      const dbPath = join(dir, 'hub-schema.db');
      // A database of schema version 1 holding an entry keyed the old way.
      const v1 = openShared(dbPath);
      try {
        v1.migrate('ai', [
          `CREATE TABLE ai_usage_daily (day TEXT NOT NULL, task TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
            requests INTEGER NOT NULL DEFAULT 0, ok_count INTEGER NOT NULL DEFAULT 0, error_count INTEGER NOT NULL DEFAULT 0,
            cancel_count INTEGER NOT NULL DEFAULT 0, cache_hits INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0, audio_ms INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER NOT NULL DEFAULT 0,
            cost_usd_micros INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, task, provider, model));
          CREATE TABLE ai_review_cache (cache_key TEXT PRIMARY KEY, machine TEXT NOT NULL, repo TEXT NOT NULL, path TEXT NOT NULL,
            hunk_digest TEXT NOT NULL, context_digest TEXT NOT NULL, language TEXT NOT NULL, provider TEXT NOT NULL,
            model TEXT NOT NULL, prompt_version TEXT NOT NULL, explanation TEXT NOT NULL, bytes INTEGER NOT NULL,
            created_at INTEGER NOT NULL, last_accessed_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);`,
        ]);
        v1.run("INSERT INTO ai_usage_daily(day,task,provider,model,requests,cost_usd_micros) VALUES ('2026-01-01','review','p','m',3,101)");
        v1.run(
          `INSERT INTO ai_review_cache VALUES ('old', 'local', '/r', 'a.ts', ?, ?, 'en', 'openai', 'm', 'v1', 'Old.', 10, 1, 1, 9999999999999)`,
          'a'.repeat(64),
          'b'.repeat(64),
        );
      } finally {
        v1.close();
      }

      const store = new AiStore(dbPath, () => {});
      const e1 = sampleEntry(1);
      store.putReviewBatch([e1], 1000);
      expect(AI_SCHEMA_VERSION).toBe(7);
      expect(store.queryUsage('all').totals.costs).toEqual([{ status: 'legacy', version: '', requests: 3, costUsdMicros: 101 }]);
      const db = openShared(dbPath);
      try {
        expect(db.get<{ version: number }>("SELECT version FROM store_features WHERE feature = 'ai'")?.version).toBe(AI_SCHEMA_VERSION);
        expect(db.all<{ name: string }>('PRAGMA table_info(ai_stats_daily)').map((c) => c.name)).toContain('value');
        const cols = db.all<{ name: string }>('PRAGMA table_info(ai_review_cache)').map((c) => c.name);
        expect(cols).not.toContain('context_digest');
        expect(db.all<{ cache_key: string }>('SELECT cache_key FROM ai_review_cache').map((r) => r.cache_key)).toEqual([e1.cacheKey]);
      } finally {
        db.close();
      }
      // A hit carries what the review UI shows about it.
      expect(store.getReviewBatch([e1.cacheKey], 2000)[e1.cacheKey]).toEqual({
        explanation: e1.explanation,
        model: e1.model,
        createdAt: 1000,
      });
      store.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('tracks ai_review_cache_meta.total_bytes via triggers and defers read-path touches until flush/eviction/dispose', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-meta-touches-'));
    try {
      const dbPath = join(dir, 'hub-meta.db');
      const store = new AiStore(dbPath, () => {});
      const e1 = sampleEntry(1, { path: 'src/a.ts', explanation: 'short' });
      const e2 = sampleEntry(2, { path: 'src/b.ts', explanation: 'medium explanation text' });
      const assertExactBytes = () => {
        const db = openShared(dbPath);
        try {
          const meta = db.get<{ total_bytes: number }>('SELECT total_bytes FROM ai_review_cache_meta WHERE id = 1')?.total_bytes;
          const sum = db.get<{ total: number }>('SELECT COALESCE(SUM(bytes), 0) AS total FROM ai_review_cache')?.total;
          expect(Number(meta)).toBe(Number(sum));
        } finally {
          db.close();
        }
      };

      store.putReviewBatch([e1, e2], 1000);
      assertExactBytes();

      // Upsert with larger payload updates total_bytes via AFTER UPDATE OF bytes trigger.
      store.putReviewBatch([{ ...e1, explanation: 'a'.repeat(500) }], 1500);
      assertExactBytes();

      // getReviewBatch does NOT synchronously write last_accessed_at, but overlays cacheFiles.
      const hit = store.getReviewBatch([e1.cacheKey, e2.cacheKey, 'missing'], 5000);
      expect(Object.keys(hit).sort()).toEqual([e1.cacheKey, e2.cacheKey].sort());
      const inspectBefore = openShared(dbPath);
      try {
        expect(
          inspectBefore.get<{ last_accessed_at: number }>('SELECT last_accessed_at FROM ai_review_cache WHERE cache_key = ?', e1.cacheKey)
            ?.last_accessed_at,
        ).toBe(1500);
      } finally {
        inspectBefore.close();
      }
      expect(store.cacheFiles('local', '/repo/app', [], 6000).files.map((f) => [f.path, f.lastAccessedAt])).toEqual([
        ['src/a.ts', 5000],
        ['src/b.ts', 5000],
      ]);

      // clearCache removes matching pending touches and updates total_bytes via AFTER DELETE trigger.
      expect(store.clearCache({ scope: 'file', machine: 'local', repo: '/repo/app', path: 'src/b.ts' })).toBe(1);
      assertExactBytes();

      // dispose() flushes remaining pending touches to SQLite.
      store.dispose();
      const inspectAfter = openShared(dbPath);
      try {
        expect(
          inspectAfter.get<{ last_accessed_at: number }>('SELECT last_accessed_at FROM ai_review_cache WHERE cache_key = ?', e1.cacheKey)
            ?.last_accessed_at,
        ).toBe(5000);
      } finally {
        inspectAfter.close();
      }

      // Immediate flush at >= 512 pending touches.
      const bulk = new AiStore(dbPath, () => {});
      try {
        const batch = Array.from({ length: 512 }, (_, i) => sampleEntry(1000 + i));
        bulk.putReviewBatch(batch, 10_000);
        assertExactBytes();
        const got = bulk.getReviewBatch(
          batch.map((e) => e.cacheKey),
          20_000,
        );
        expect(Object.keys(got)).toHaveLength(512);
        const checkFlushed = openShared(dbPath);
        try {
          const updated = checkFlushed.get<{ n: number }>('SELECT COUNT(*) AS n FROM ai_review_cache WHERE last_accessed_at = 20000')?.n;
          expect(Number(updated)).toBe(512);
        } finally {
          checkFlushed.close();
        }
        expect(bulk.clearCache({ scope: 'all' })).toBeGreaterThan(0);
        assertExactBytes();
      } finally {
        bulk.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('lists a repository’s cached explanations per file, sorted by path, narrowed to paths and bounded', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-files-'));
    const store = new AiStore(join(dir, 'hub-files.db'), () => {});
    try {
      store.putReviewBatch(
        [
          sampleEntry(1, { path: 'src/b.ts' }),
          sampleEntry(2, { path: 'src/a.ts' }),
          sampleEntry(3, { path: 'src/b.ts' }),
          sampleEntry(4, { path: 'src/c.ts', repo: '/repo/other' }),
          sampleEntry(5, { path: 'src/d.ts', machine: 'm2' }),
        ],
        1000,
      );
      store.getReviewBatch([sampleEntry(3).cacheKey], 5000);
      const all = store.cacheFiles('local', '/repo/app', [], 6000);
      expect(all.truncated).toBe(false);
      expect(all.files.map((f) => [f.path, f.entries, f.lastAccessedAt])).toEqual([
        ['src/a.ts', 1, 1000],
        ['src/b.ts', 2, 5000],
      ]);
      expect(all.files.every((f) => f.bytes > 0)).toBe(true);
      expect(store.cacheFiles('local', '/repo/app', ['src/b.ts', 'src/none.ts'], 6000).files.map((f) => f.path)).toEqual(['src/b.ts']);
      // Expired entries are not listed.
      expect(store.cacheFiles('local', '/repo/app', [], 1000 + REVIEW_CACHE_TTL_MS).files).toEqual([]);

      const many = new MemoryAiStore();
      many.putReviewBatch(
        Array.from({ length: CACHE_FILES_LIMIT + 3 }, (_, i) => sampleEntry(100 + i, { path: `f${String(i).padStart(4, '0')}.ts` })),
        1000,
      );
      const bounded = many.cacheFiles('local', '/repo/app', [], 2000);
      expect(bounded.truncated).toBe(true);
      expect(bounded.files).toHaveLength(CACHE_FILES_LIMIT);
      expect(bounded.files[0]!.path).toBe('f0000.ts');
    } finally {
      store.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('deferred LRU touch flush skips without recreating a deleted database file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-touch-deleted-'));
    const dbPath = join(dir, 'hub-deleted.db');
    const store = new AiStore(dbPath, () => {});
    try {
      const e1 = sampleEntry(1);
      store.putReviewBatch([e1], 1000);
      expect(store.getReviewBatch([e1.cacheKey], 5000)[e1.cacheKey]).toBeDefined();
      rmSync(dir, { recursive: true, force: true });
      expect(existsSync(dir)).toBe(false);

      // dispose() triggers #flushPendingTouches(); it must clear touches without recreating dir or DB.
      store.dispose();
      expect(existsSync(dir)).toBe(false);
      expect(existsSync(dbPath)).toBe(false);
    } finally {
      store.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('falls back to read-only when database feature schema is newer (NewerError)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-newer-'));
    try {
      const dbPath = join(dir, 'hub-newer.db');
      const logs: string[] = [];
      const writer = new AiStore(dbPath, (l) => logs.push(l));
      const e1 = sampleEntry(1);
      writer.putReviewBatch([e1], 1000);
      writer.recordUsage({ day: '2026-11-29', task: 'explain', provider: 'openai', model: 'gpt-4.1-mini', requests: 1, ok: 1 });

      // Simulate a newer build having migrated feature "ai" to version 99.
      const db = openShared(dbPath);
      try {
        db.run("UPDATE store_features SET version = 99 WHERE feature = 'ai'");
      } finally {
        db.close();
      }

      const reader = new AiStore(dbPath, (l) => logs.push(l));
      expect(reader.getReviewBatch([e1.cacheKey], 2000)[e1.cacheKey]?.explanation).toBe(e1.explanation);
      expect(reader.queryUsage('all', 2000).totals.requests).toBe(1);
      // Background cache writes silently no-op instead of throwing.
      const e2 = sampleEntry(2);
      reader.putReviewBatch([e2], 2000);
      expect(reader.getReviewBatch([e2.cacheKey], 2000)[e2.cacheKey]).toBeUndefined();
      // Explicit user mutations propagate 503 service_unavailable instead of faking 0 removed.
      for (const op of [
        () => reader.clearCache({ scope: 'all' }),
        () => reader.clearHabits('ann'),
        () => reader.addHabit('ann', { surface: 'chat', raw: 'a', final: 'b' }, 2000),
      ]) {
        let caught: unknown;
        try {
          op();
        } catch (e) {
          caught = e;
        }
        expect(caught).toBeInstanceOf(Fail);
        expect((caught as Fail).status).toBe(503);
        expect((caught as Fail).code).toBe('service_unavailable');
      }
      expect(logs.some((l) => l.includes('version 99'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('readOnly mode never creates hub DB, never migrates, and never updates last_accessed_at on cache hit', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-ro-'));
    try {
      const missingPath = join(dir, 'hub-missing.db');
      const roMissing = new AiStore(missingPath, () => {}, { readOnly: true });
      expect(roMissing.queryUsage('30d', 1000).totals.requests).toBe(0);
      expect(roMissing.cacheSummary(1000).totalEntries).toBe(0);
      expect(roMissing.getReviewBatch(['0'.repeat(64)], 1000)).toEqual({});
      roMissing.recordUsage({ day: '2026-11-29', task: 'explain', provider: 'openai', model: 'gpt-4.1-mini', requests: 1, ok: 1 });
      roMissing.putReviewBatch([sampleEntry(1)], 1000);
      expect(existsSync(missingPath)).toBe(false);

      // Existing shared DB without feature "ai" migrated must not be mutated.
      const unmigratedPath = join(dir, 'hub-other.db');
      const otherDb = openShared(unmigratedPath);
      otherDb.close();
      const roUnmigrated = new AiStore(unmigratedPath, () => {}, { readOnly: true });
      expect(roUnmigrated.cacheSummary(1000).totalEntries).toBe(0);
      const verifyUnmigrated = openShared(unmigratedPath);
      try {
        expect(verifyUnmigrated.get("SELECT version FROM store_features WHERE feature = 'ai'")).toBeUndefined();
      } finally {
        verifyUnmigrated.close();
      }

      // Existing populated DB: readOnly cache hit returns data without touching last_accessed_at.
      const dbPath = join(dir, 'hub-existing.db');
      const rw = new AiStore(dbPath, () => {});
      const e1 = sampleEntry(1);
      rw.putReviewBatch([e1], 1000);

      const ro = new AiStore(dbPath, () => {}, { readOnly: true });
      expect(ro.getReviewBatch([e1.cacheKey], 9999)[e1.cacheKey]?.explanation).toBe(e1.explanation);
      ro.putReviewBatch([sampleEntry(2)], 9999);
      ro.recordUsage({ day: '2026-11-29', task: 'review', provider: 'openai', model: 'gpt-4.1-mini', requests: 1, ok: 1 });
      for (const op of [
        () => ro.clearCache({ scope: 'all' }),
        () => ro.clearHabits('ann'),
        () => ro.addHabit('ann', { surface: 'chat', raw: 'a', final: 'b' }, 9999),
      ]) {
        let caught: unknown;
        try {
          op();
        } catch (e) {
          caught = e;
        }
        expect(caught).toBeInstanceOf(Fail);
        expect((caught as Fail).status).toBe(403);
        expect((caught as Fail).code).toBe('read_only');
      }

      const inspect = openShared(dbPath);
      try {
        const row = inspect.get<{ last_accessed_at: number }>(
          'SELECT last_accessed_at FROM ai_review_cache WHERE cache_key = ?',
          e1.cacheKey,
        );
        expect(row?.last_accessed_at).toBe(1000);
        const cnt = inspect.get<{ n: number }>('SELECT COUNT(*) AS n FROM ai_review_cache');
        expect(cnt?.n).toBe(1);
        const uCnt = inspect.get<{ n: number }>('SELECT COUNT(*) AS n FROM ai_usage_daily');
        expect(uCnt?.n).toBe(0);
      } finally {
        inspect.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('propagates Fail instead of returning 0 when SQLite clear/habit writes fail', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-fail-'));
    try {
      // A directory at dbPath makes SQLite open fail deterministically across OSes.
      const dirAsDb = join(dir, 'not-a-db');
      mkdirSync(dirAsDb);
      const broken = new AiStore(dirAsDb, () => {});
      for (const op of [
        () => broken.clearCache({ scope: 'all' }),
        () => broken.clearHabits('ann'),
        () => broken.addHabit('ann', { surface: 'chat', raw: 'a', final: 'b' }, 1000),
      ]) {
        let caught: unknown;
        try {
          op();
        } catch (e) {
          caught = e;
        }
        expect(caught).toBeInstanceOf(Fail);
        expect((caught as Fail).status).toBe(500);
        expect((caught as Fail).code).toBe('io');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('WorkerAiStore', () => {
  test('round-trips usage and review cache through worker thread and respects readOnly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-worker-'));
    const dbPath = join(dir, 'hub-worker.db');
    const missingPath = join(dir, 'hub-worker-ro.db');
    const worker = new WorkerAiStore(dbPath, () => {});
    const roWorker = new WorkerAiStore(missingPath, () => {}, true);
    try {
      await worker.recordUsage({
        day: '2026-11-29',
        task: 'explain',
        provider: 'openai',
        model: 'gpt-4.1-mini',
        requests: 1,
        ok: 1,
        inputTokens: 100,
        outputTokens: 50,
        costUsdMicros: 120,
      });
      const usage = await worker.queryUsage('30d', Date.parse('2026-11-29T12:00:00Z'));
      expect(usage.totals.requests).toBe(1);
      expect(usage.totals.costUsdMicros).toBe(120);

      const e1 = sampleEntry(1);
      await worker.putReviewBatch([e1], 1000);
      const hits = await worker.getReviewBatch([e1.cacheKey], 2000);
      expect(hits[e1.cacheKey]?.explanation).toBe(e1.explanation);
      expect((await worker.cacheSummary(2000)).totalEntries).toBe(1);
      expect((await worker.cacheFiles('local', '/repo/app', [], 2000)).files.map((f) => f.path)).toEqual([e1.path]);
      expect(await worker.clearCache({ scope: 'all' })).toBe(1);
      expect((await worker.cacheSummary(2000)).totalEntries).toBe(0);

      // Read-only WorkerAiStore must not create a nonexistent DB file and refuses explicit clears.
      expect((await roWorker.cacheSummary(2000)).totalEntries).toBe(0);
      await roWorker.recordUsage({ day: '2026-11-29', task: 'explain', provider: 'openai', model: 'gpt-4.1-mini', requests: 1, ok: 1 });
      expect(existsSync(missingPath)).toBe(false);
      await expect(roWorker.clearCache({ scope: 'all' })).rejects.toMatchObject({ code: 'read_only', status: 403 });
      await expect(roWorker.clearHabits('ann')).rejects.toMatchObject({ code: 'read_only', status: 403 });
      await expect(roWorker.addHabit('ann', { surface: 'chat', raw: 'a', final: 'b' }, 2000)).rejects.toMatchObject({
        code: 'read_only',
        status: 403,
      });
    } finally {
      await worker.close();
      await roWorker.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('propagates worker timeouts (504) and DB errors (500/503) on clearHabits and clearCache without swallowing into 0', async () => {
    // 1) Timeout from slow/hanging worker -> Fail('timeout', 504).
    const hangingWorker = {
      write: (_op: string, signal: AbortSignal) =>
        new Promise<never>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason ?? new DOMException('Timed out', 'TimeoutError')), { once: true });
        }),
      close: async () => {},
    };
    const timed = new WorkerAiStore('/unused.db', () => {}, false, {
      timeoutMs: 25,
      worker: hangingWorker as unknown as NonNullable<ConstructorParameters<typeof WorkerAiStore>[3]>['worker'],
    });
    await expect(timed.clearHabits('ann')).rejects.toMatchObject({ code: 'timeout', status: 504 });
    await expect(timed.clearCache({ scope: 'all' })).rejects.toMatchObject({ code: 'timeout', status: 504 });
    await expect(timed.addHabit('ann', { surface: 'chat', raw: 'a', final: 'b' }, 1000)).rejects.toMatchObject({
      code: 'timeout',
      status: 504,
    });

    // 2) Unexpected worker rejection -> Fail('io', 500); Fail errors pass through unchanged.
    const failingWorker = {
      write: async (op: string) => {
        if (op === 'clearHabits') throw new Fail('busy', 503, 'AI database is busy');
        throw new Error('disk full');
      },
      close: async () => {},
    };
    const broken = new WorkerAiStore('/unused.db', () => {}, false, {
      worker: failingWorker as unknown as NonNullable<ConstructorParameters<typeof WorkerAiStore>[3]>['worker'],
    });
    await expect(broken.clearHabits('ann')).rejects.toMatchObject({ code: 'busy', status: 503 });
    await expect(broken.clearCache({ scope: 'all' })).rejects.toMatchObject({ code: 'io', status: 500 });

    // 3) Real worker thread against an unusable DB path propagates Fail('io', 500).
    const dir = mkdtempSync(join(tmpdir(), 'ai-worker-fail-'));
    const dirAsDb = join(dir, 'not-a-db');
    mkdirSync(dirAsDb);
    const realBroken = new WorkerAiStore(dirAsDb, () => {});
    try {
      await expect(realBroken.clearHabits('ann')).rejects.toMatchObject({ code: 'io', status: 500 });
      await expect(realBroken.clearCache({ scope: 'all' })).rejects.toMatchObject({ code: 'io', status: 500 });
    } finally {
      await realBroken.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('MemoryAiStore', () => {
  test('supports hunk, file, repo, machine, and all cache clearing and rejects clears when readOnly', () => {
    const store = new MemoryAiStore();
    const e1 = sampleEntry(1, { machine: 'm1', repo: '/r1', path: 'a.ts' });
    const e2 = sampleEntry(2, { machine: 'm1', repo: '/r1', path: 'b.ts' });
    const e3 = sampleEntry(3, { machine: 'm2', repo: '/r2', path: 'c.ts' });
    store.putReviewBatch([e1, e2, e3], 1000);
    expect(store.cacheSummary(1000).totalEntries).toBe(3);

    expect(store.clearCache({ scope: 'hunk', machine: 'm1', repo: '/r1', path: 'a.ts', hunkDigest: e1.hunkDigest })).toBe(1);
    expect(store.cacheSummary(1000).totalEntries).toBe(2);

    expect(store.clearCache({ scope: 'file', machine: 'm1', repo: '/r1', path: 'b.ts' })).toBe(1);
    expect(store.cacheSummary(1000).totalEntries).toBe(1);

    expect(store.clearCache({ scope: 'all' })).toBe(1);
    expect(store.cacheSummary(1000).totalEntries).toBe(0);

    const roMem = new MemoryAiStore({ readOnly: true });
    expect(() => roMem.clearCache({ scope: 'all' })).toThrow(Fail);
    expect(() => roMem.clearHabits('ann')).toThrow(Fail);
    expect(() => roMem.addHabit('ann', { surface: 'chat', raw: 'a', final: 'b' }, 1000)).toThrow(Fail);
  });
});

describe('AI stats counters', () => {
  test('sums counters per kind, provider, model and name over a range, in SQLite and in memory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-counters-'));
    try {
      const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
      const now = Date.UTC(2026, 10, 29);
      for (const store of [new AiStore(join(dir, 'hub-c.db'), () => {}), new MemoryAiStore()]) {
        store.addCounters({ day: day(now), kind: 'complete', provider: 'local', model: 'm', counters: { ok: 1, lat_2: 1, zero: 0 } });
        store.addCounters({ day: day(now), kind: 'complete', provider: 'local', model: 'm', counters: { ok: 2, accepted: 1 } });
        store.addCounters({ day: day(now - 40 * 86400_000), kind: 'complete', provider: 'local', model: 'm', counters: { ok: 5 } });
        store.addCounters({ day: day(now), kind: 'speech', provider: 'local', model: 's', counters: { sessions: 1 } });
        const rows = store.queryCounters('30d', now);
        const get = (kind: string, name: string) => rows.find((r) => r.kind === kind && r.name === name)?.value;
        expect(get('complete', 'ok')).toBe(3);
        expect(get('complete', 'accepted')).toBe(1);
        expect(get('complete', 'lat_2')).toBe(1);
        expect(get('complete', 'zero')).toBeUndefined();
        expect(get('speech', 'sessions')).toBe(1);
        expect(store.queryCounters('all', now).find((r) => r.name === 'ok')?.value).toBe(8);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("keeps each user's last dictations, newest first, within the bounds, in SQLite, in memory and through the worker", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-habits-'));
    try {
      const now = Date.UTC(2026, 10, 29);
      const worker = new WorkerAiStore(join(dir, 'hub-w.db'), () => {});
      try {
        for (const store of [new AiStore(join(dir, 'hub-h.db'), () => {}), new MemoryAiStore(), worker]) {
          // Older than the retention: gone with the next one kept.
          await store.addHabit('ann', { surface: 'chat', raw: 'old', final: 'Old.' }, now - HABITS_TTL_MS - 1);
          for (let i = 0; i < HABITS_PER_USER + 3; i++)
            await store.addHabit('ann', { surface: 'chat', raw: `heard ${i}`, final: `Kept ${i}.` }, now + i);
          await store.addHabit('', { surface: 'terminal', raw: 'git status', final: 'git status' }, now);
          // Cut to the bound; an empty one is not kept.
          await store.addHabit('bob', { surface: 'editor', raw: 'x'.repeat(HABIT_MAX_CHARS + 50), final: ' y ' }, now);
          await store.addHabit('bob', { surface: 'editor', raw: '  ', final: 'z' }, now);
          const ann = await store.listHabits('ann', now + 100);
          expect(ann).toHaveLength(HABITS_PER_USER);
          expect(ann[0]).toEqual({
            id: expect.any(Number),
            surface: 'chat',
            raw: `heard ${HABITS_PER_USER + 2}`,
            final: `Kept ${HABITS_PER_USER + 2}.`,
            at: now + HABITS_PER_USER + 2,
          });
          expect(ann.some((h) => h.raw === 'old')).toBe(false);
          expect((await store.listHabits('', now)).map((h) => h.final)).toEqual(['git status']);
          const bob = await store.listHabits('bob', now);
          expect([bob.length, bob[0]!.raw.length, bob[0]!.final]).toEqual([1, HABIT_MAX_CHARS, 'y']);
          // Past the retention they are not read.
          expect(await store.listHabits('', now + HABITS_TTL_MS)).toEqual([]);
          // One is forgotten alone, and only by its user.
          expect(await store.deleteHabit('bob', ann[0].id!)).toBe(false);
          expect(await store.deleteHabit('ann', ann[0].id!)).toBe(true);
          expect(await store.deleteHabit('ann', ann[0].id!)).toBe(false);
          expect((await store.listHabits('ann', now + 100))[0].final).toBe(`Kept ${HABITS_PER_USER + 1}.`);
          expect(await store.clearHabits('ann')).toBe(HABITS_PER_USER - 1);
          expect(await store.listHabits('ann', now)).toEqual([]);
          expect((await store.listHabits('bob', now)).length).toBe(1);
        }
      } finally {
        await worker.close();
      }
      // Every user's together stay within HABITS_MAX_ROWS.
      const mem = new MemoryAiStore();
      for (let u = 0; u <= HABITS_MAX_ROWS / HABITS_PER_USER; u++)
        for (let i = 0; i < HABITS_PER_USER; i++) mem.addHabit(`u${u}`, { surface: 'chat', raw: 'a', final: 'b' }, now + u * 100 + i);
      expect(mem.listHabits('u0', now + 1e6)).toEqual([]);
      expect(mem.listHabits(`u${HABITS_MAX_ROWS / HABITS_PER_USER}`, now + 1e6)).toHaveLength(HABITS_PER_USER);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('same-day price changes keep their original amounts and count unknown requests separately', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ai-pricing-'));
  try {
    const file = join(dir, 'hub.db');
    for (const store of [new MemoryAiStore(), new AiStore(file, () => {})]) {
      const item = { day: '2026-11-29', task: 'explain', provider: 'openai', model: 'm', requests: 1, inputTokens: 100 };
      store.recordUsage({ ...item, costUsdMicros: 123 });
      store.recordUsage({ ...item, costStatus: 'estimated', priceVersion: 'a', costUsdMicros: 100 });
      store.recordUsage({ ...item, costStatus: 'estimated', priceVersion: 'b', costUsdMicros: 200 });
      store.recordUsage({ ...item, costStatus: 'missing_price', priceVersion: 'b', requests: 3 });
      const report = store.queryUsage('all');
      for (const row of [report.totals, ...report.byDay, ...report.byTask, ...report.byModel]) {
        expect(row.requests).toBe(6);
        expect(row.costUsdMicros).toBe(423);
        expect(row.costs).toHaveLength(4);
        expect(row.costs).toContainEqual({ status: 'missing_price', version: 'b', requests: 3, costUsdMicros: 0 });
        expect(row.costs).toContainEqual({ status: 'legacy', version: '', requests: 1, costUsdMicros: 123 });
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('missing AI requests are backfilled at individual tiers once across restarts', async () => {
  const { tempDir } = await import('../../../../backend/shared/testdata/tempdir.ts');
  const { fixturePricing } = await import('../../../../backend/shared/testdata/pricing.ts');
  const path = join(tempDir('ai-prices-'), 'hub.db');
  const store = new AiStore(path, () => {});
  const now = Date.UTC(2027, 0, 1);
  {
    for (const inputTokens of [200000, 300000])
      store.recordUsage({
        day: '2027-01-01',
        task: 'explain',
        provider: 'custom',
        model: 'gpt-5.4',
        inputTokens,
        outputTokens: 0,
        requests: 1,
        ok: 1,
        costStatus: 'missing_price',
        pending: { provider: 'openai', at: now },
      });
    expect(store.queryUsage('all').totals.costs).toMatchObject([{ status: 'missing_price', requests: 2 }]);
  }
  const next = new AiStore(path, () => {});
  {
    next.resolvePrices({ providers: fixturePricing.providers }, now);
    next.resolvePrices(
      { providers: fixturePricing.providers, own: { 'gpt-5.4': { inputMax: null, input: 1, cached: 1, output: 1 } } },
      now,
    );
    expect(next.queryUsage('all').totals).toMatchObject({
      requests: 2,
      ok: 2,
      inputTokens: 500000,
      costUsdMicros: 2000000,
      costs: [{ status: 'estimated', requests: 2 }],
    });
  }
});

import { describe, expect, test } from 'bun:test';
import { defaultRedactor } from '#shared/lib/redact.ts';
import { Op, writeLine } from '#shared/proto/agentproto/index.ts';
import { Settings } from '../config/settings/index.ts';
import { createHub } from '../hub.ts';
import { Fail } from '../fail.ts';
import { Guard } from '../http/guard.ts';
import { Machine } from '../machines/machine.ts';
import { Machines } from '../machines/manager.ts';
import { Registry } from '../machines/registry.ts';
import {
  agentDialer,
  checkGuarded,
  memoryAudit,
  running,
  sshSpec,
  TEST_HOST,
  TEST_ORIGIN,
  testHub,
  testMachines,
  testPeer,
  waitFor,
} from '../testing.ts';
import { DiagnosticHub, diagnosticRoutes, MAX_REMOTE_LOG_BYTES } from './index.ts';

describe('DiagnosticHub ring buffer', () => {
  test('metadata is scrubbed without redirecting a machine entry to a different machine', () => {
    const hub = new DiagnosticHub();
    const secret = 'registered-probe-value-2345689';
    const off = defaultRedactor.register(secret);
    try {
      const entry = hub.record({
        source: 'machine',
        channel: 'machine:' + secret,
        machineId: secret,
        pluginId: secret,
        code: secret,
        at: secret,
        level: 'info',
        message: 'known',
      });
      expect(JSON.stringify(entry)).not.toContain(secret);
      expect(entry.channel.startsWith('machine:')).toBe(false);
      expect(entry.machineId).toBeUndefined();
    } finally {
      off();
    }
  });
  test('enforces both maxEntries and maxBytes eviction while scrubbing secrets and preserving newlines', () => {
    const hub = new DiagnosticHub({ maxEntries: 5, maxBytes: 2048 });
    const secret = 'sk-proj-secretvalue1234567890abcdef';
    const e1 = hub.record({
      source: 'hub',
      channel: 'hub',
      level: 'error',
      message: `auth failed with ${secret}`,
      detail: `Error: boom ${secret}\n    at fn (file.ts:10)\n    at main (file.ts:20)`,
    });
    expect(e1.seq).toBe(1);
    expect(e1.message).not.toContain(secret);
    expect(e1.message).toContain('[key]');
    expect(e1.detail).not.toContain(secret);
    expect(e1.detail).toContain('\n    at fn (file.ts:10)\n');

    for (let i = 0; i < 10; i++) {
      hub.record({ source: 'hub', channel: 'hub', level: 'info', message: `entry-${i}` });
    }
    expect(hub.size).toBe(5);
    expect(hub.query().entries.map((e) => e.message)).toEqual(['entry-5', 'entry-6', 'entry-7', 'entry-8', 'entry-9']);

    // Byte cap evicts older entries even when count < maxEntries.
    const small = new DiagnosticHub({ maxEntries: 100, maxBytes: 1200 });
    for (let i = 0; i < 20; i++) {
      small.record({ source: 'hub', channel: 'hub', level: 'info', message: `m${i}-` + 'a'.repeat(300) });
    }
    expect(small.size).toBeLessThanOrEqual(4);
    expect(small.bytes).toBeLessThanOrEqual(1200);
  });

  test('asLogger forwards to downstream and infers level; wrapAudit masks secret fields', () => {
    const hub = new DiagnosticHub();
    const seen: string[] = [];
    const log = hub.asLogger('feature:terminals', { source: 'feature', pluginId: 'terminals' }, (l) => seen.push(l));
    log('started core');
    log('retrying after timeout');
    log('ENOSPC: failed to open store');
    expect(seen).toHaveLength(3);
    expect(hub.query().entries.map((e) => e.level)).toEqual(['info', 'warn', 'error']);

    const mem = memoryAudit();
    const wrapped = hub.wrapAudit(mem.audit);
    wrapped.log({ user: 'admin', remote: '10.0.0.1' }, 'vault.reveal', { secret: 'supersecret12345', name: 'API_KEY' });
    expect(mem.records()).toHaveLength(1);
    const auditEntries = hub.query({ channel: 'audit' }).entries;
    expect(auditEntries).toHaveLength(1);
    expect(auditEntries[0]!.message).not.toContain('supersecret12345');
    expect(auditEntries[0]!.message).toContain('secret=[key]');
  });

  test('Machine dial errors remain in DiagnosticHub across connecting retries', async () => {
    const diagnostics = new DiagnosticHub();
    let attempts = 0;
    const m = new Machine(sshSpec('gpu-1', 'u@gpu-1'), {
      dial: async () => {
        attempts++;
        throw new Error('ssh: Connection refused (attempt ' + attempts + ')');
      },
      logger: () => {},
      publish: () => {},
      streams: () => undefined,
      localSupported: true,
      timing: { backoffMinMs: 5, backoffMaxMs: 10 },
      diagnostics,
    });
    const ac = new AbortController();
    const run = m.run(ac.signal);
    await waitFor('two dial errors recorded', () => diagnostics.query({ channel: 'machine:gpu-1' }).entries.length >= 2);
    ac.abort();
    await run;
    const entries = diagnostics.query({ channel: 'machine:gpu-1' }).entries;
    expect(entries.length).toBeGreaterThanOrEqual(2);
    expect(entries[0]!.message).toContain('Connection refused (attempt 1)');
    expect(entries[1]!.message).toContain('Connection refused (attempt 2)');
  });
});

describe('Diagnostic HTTP routes', () => {
  async function makeRig() {
    const hubSecret = 'custom-unprefixed-hub-secret-987654321';
    const unregister = defaultRedactor.register(hubSecret, 'test-hub');

    const dial = agentDialer({
      serve: async (h, c) => {
        if (h.op === Op.Logs) {
          await writeLine(c.stream, {
            ok: true,
            logs: {
              sources: ['chat-host.log', 'node.log'],
              name: h.log ?? 'node.log',
              text: `node ready\nleaked hub token: ${hubSecret}\n`,
              truncated: false,
            },
          });
          return;
        }
        await writeLine(c.stream, { ok: false, error: 'unsupported' });
      },
    });
    const diagnostics = new DiagnosticHub();
    const machines = new Machines({
      specs: [sshSpec('gpu-1', 'u@gpu-1'), sshSpec('cpu-1', 'u@cpu-1')],
      registry: Registry.memory(),
      dial,
      logger: () => {},
      diagnostics,
    });
    const hub = createHub({
      guard: new Guard({ allowedOrigins: [TEST_ORIGIN] }),
      audit: memoryAudit().audit,
      logger: () => {},
      machines,
      settings: new Settings(),
      catalog: [],
      diagnostics,
    });
    diagnosticRoutes(hub.http, { diagnostics, machines });

    // Seed global, audit, and per-machine diagnostic entries.
    diagnostics.record({ source: 'hub', channel: 'hub', level: 'error', message: 'hub internal 500' });
    diagnostics.record({ source: 'audit', channel: 'audit', level: 'info', message: 'device.revoke' });
    diagnostics.record({ source: 'feature', channel: 'feature:providers', level: 'warn', message: 'provider rate limit' });
    diagnostics.record({ source: 'machine', channel: 'machine:gpu-1', machineId: 'gpu-1', level: 'error', message: 'gpu-1 disk full' });
    diagnostics.record({ source: 'machine', channel: 'machine:cpu-1', machineId: 'cpu-1', level: 'error', message: 'cpu-1 ssh timeout' });

    const stop = running(hub);
    await waitFor('machines connected', () => Boolean(machines.get('gpu-1')?.ready && machines.get('cpu-1')?.ready));

    const req = (
      method: string,
      path: string,
      opts: { user?: string; deviceClass?: 'desktop' | 'mobile'; desktop?: boolean; origin?: string } = {},
    ) => {
      const headers = new Headers({ Host: TEST_HOST });
      if (opts.origin ?? (method !== 'GET' ? TEST_ORIGIN : undefined)) {
        headers.set('Origin', opts.origin ?? TEST_ORIGIN);
      }
      return hub.fetch(
        new Request(`https://${TEST_HOST}${path}`, { method, headers }),
        testPeer({
          user: opts.user,
          desktop: opts.desktop ?? false,
          deviceClass: opts.deviceClass ?? 'desktop',
        }),
      );
    };

    return {
      hub,
      diagnostics,
      hubSecret,
      req,
      stop: async () => {
        unregister();
        await stop();
      },
    };
  }

  test('filters by machine, redacts machine logs and audits clearing the ring', async () => {
    const r = await makeRig();
    try {
      const all = await r.req('GET', '/api/diagnostics', { deviceClass: 'mobile' });
      expect(all.status).toBe(200);
      const body = (await all.json()) as { entries: Array<{ channel: string }>; channels: string[] };
      expect(body.channels).toEqual(expect.arrayContaining(['hub', 'audit', 'feature:providers', 'machine:gpu-1', 'machine:cpu-1']));

      const gpuDiag = await r.req('GET', '/api/m/gpu-1/diagnostics');
      expect(gpuDiag.status).toBe(200);
      const gpuDiagBody = (await gpuDiag.json()) as { entries: Array<{ message: string; channel: string }> };
      expect(gpuDiagBody.entries.map((e) => e.channel)).toEqual(['machine:gpu-1']);
      expect(gpuDiagBody.entries[0]!.message).toContain('gpu-1 disk full');

      // Double redaction: hub-registered secret returned from remote agent is scrubbed before response.
      const gpuLogs = await r.req('GET', `/api/m/gpu-1/diagnostics/logs?max_bytes=${MAX_REMOTE_LOG_BYTES * 4}`);
      expect(gpuLogs.status).toBe(200);
      const logBody = (await gpuLogs.json()) as { sources: string[]; name: string; text: string };
      expect(logBody.sources).toEqual(['chat-host.log', 'node.log']);
      expect(logBody.text).toContain('node ready');
      expect(logBody.text).not.toContain(r.hubSecret);
      expect(logBody.text).toContain('[key]');

      const del = await r.req('DELETE', '/api/diagnostics', { deviceClass: 'mobile' });
      expect(del.status).toBe(200);
      const afterClear = r.diagnostics.query().entries;
      expect(afterClear.filter((e) => e.channel !== 'audit')).toEqual([]);
      expect(afterClear.map((e) => e.code)).toEqual(['diagnostics.clear']);
    } finally {
      await r.stop();
    }
  });

  test('Http.onError records 5xx and 4xx Fails into DiagnosticHub and passes checkGuarded', async () => {
    const rw = testHub({ catalog: [], machines: testMachines([sshSpec('m1')]) });
    diagnosticRoutes(rw.hub.http, { diagnostics: rw.hub.diagnostics, machines: rw.hub.machines });
    const { problems } = await checkGuarded(rw, { machine: 'm1' });
    expect(problems).toEqual([]);

    // Verify app.onError records 502 Fails on a fresh hub before matcher freeze.
    const tcErr = testHub({ catalog: [], machines: testMachines([sshSpec('m1')]) });
    tcErr.hub.http.app.get('/api/test-fail-502', () => {
      throw new Fail('upstream_down', 502, 'remote failed', { detail: 'Bearer tok_secret1234567890' });
    });
    const res = await tcErr.request('GET', '/api/test-fail-502');
    expect(res.status).toBe(502);
    const entries = tcErr.hub.diagnostics.query({ channel: 'hub' }).entries;
    const hit = entries.find((e) => e.code === 'upstream_down');
    expect(hit).toBeDefined();
    expect(hit!.level).toBe('error');
    expect(hit!.detail).not.toContain('tok_secret1234567890');
    expect(hit!.detail).toContain('[key]');
  });
});

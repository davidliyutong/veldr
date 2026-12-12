import { describe, expect, test } from 'bun:test';
import { defaultRedactor } from '#shared/lib/redact.ts';
import { Op, writeLine } from '#shared/proto/agentproto/index.ts';
import { Access, type Grant } from '../access/index.ts';
import { createHub } from '../hub.ts';
import { Fail } from '../fail.ts';
import { Guard } from '../http/guard.ts';
import { Machine } from '../machines/machine.ts';
import { Machines } from '../machines/manager.ts';
import { Registry } from '../machines/registry.ts';
import {
  agentDialer,
  checkGuarded,
  fakeSettings,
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

describe('Diagnostic HTTP routes & multi-user authorization (SECURITY.md)', () => {
  async function makeAuthRig() {
    const access = new Access(
      [
        { subject: 'admin', tag: '*', level: 'admin' },
        { subject: 'op-all', tag: '*', level: 'operate' },
        { subject: 'viewer', tag: '*', level: 'view' },
        { subject: 'gpu-op', tag: 'gpu', level: 'operate' },
        { subject: 'gpu-view', tag: 'gpu', level: 'view' },
      ] satisfies Grant[],
      {
        resourceTags: [
          { kind: 'machine', resourceId: 'gpu-1', tag: 'gpu', createdAt: 0 },
          { kind: 'machine', resourceId: 'cpu-1', tag: 'cpu', createdAt: 0 },
        ],
      },
    );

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
      access,
      logger: () => {},
      machines,
      settings: fakeSettings(),
      features: [],
      diagnostics,
    });
    diagnosticRoutes(hub.http, { diagnostics, access, machines });

    // Seed global, audit, and per-machine diagnostic entries.
    diagnostics.record({ source: 'hub', channel: 'hub', level: 'error', message: 'hub internal 500' });
    diagnostics.record({ source: 'audit', channel: 'audit', level: 'info', message: 'access.grant user=admin' });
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

  test('enforces admin-only global channels, operate/admin-only machine logs, tag scoping, and mobile denial', async () => {
    const r = await makeAuthRig();
    try {
      // 1. Admin sees global hub, audit, feature, and all machine channels.
      const adminAll = await r.req('GET', '/api/diagnostics', { user: 'admin' });
      expect(adminAll.status).toBe(200);
      const adminBody = (await adminAll.json()) as { entries: Array<{ channel: string }>; channels: string[] };
      expect(adminBody.channels).toEqual(expect.arrayContaining(['hub', 'audit', 'feature:providers', 'machine:gpu-1', 'machine:cpu-1']));

      // 2. Non-admin with global operate CANNOT see hub/audit/global feature channels.
      const opAll = await r.req('GET', '/api/diagnostics', { user: 'op-all' });
      expect(opAll.status).toBe(200);
      const opBody = (await opAll.json()) as { entries: Array<{ channel: string }>; channels: string[] };
      expect(opBody.channels).toEqual(['machine:cpu-1', 'machine:gpu-1']);
      expect(opBody.entries.every((e) => e.channel.startsWith('machine:'))).toBe(true);
      expect((await r.req('GET', '/api/diagnostics?channel=hub', { user: 'op-all' })).status).toBe(403);
      expect((await r.req('GET', '/api/diagnostics?channel=audit', { user: 'op-all' })).status).toBe(403);
      expect((await r.req('DELETE', '/api/diagnostics', { user: 'op-all' })).status).toBe(403);

      // 3. View-only user CANNOT read global diagnostics, machine diagnostics, or remote logs.
      expect((await r.req('GET', '/api/diagnostics', { user: 'viewer' })).status).toBe(403);
      expect((await r.req('GET', '/api/m/gpu-1/diagnostics', { user: 'viewer' })).status).toBe(403);
      expect((await r.req('GET', '/api/m/gpu-1/diagnostics/logs', { user: 'viewer' })).status).toBe(403);
      expect((await r.req('GET', '/api/m/gpu-1/diagnostics', { user: 'gpu-view' })).status).toBe(403);
      expect((await r.req('GET', '/api/m/gpu-1/diagnostics/logs', { user: 'gpu-view' })).status).toBe(403);

      // 4. Mobile device (even admin!) is refused with 403 device_class_denied on all diagnostics routes.
      for (const path of ['/api/diagnostics', '/api/m/gpu-1/diagnostics', '/api/m/gpu-1/diagnostics/logs']) {
        const res = await r.req('GET', path, { user: 'admin', deviceClass: 'mobile' });
        expect(res.status).toBe(403);
        const body = (await res.json()) as { error: string };
        expect(body.error).toBe('device_class_denied');
      }

      // 5. Tag-scoped user (gpu-op: operate on tag 'gpu' only) can read gpu-1 diagnostics & logs,
      //    but NOT cpu-1 or global hub/audit channels.
      expect((await r.req('GET', '/api/diagnostics', { user: 'gpu-op' })).status).toBe(403);
      expect((await r.req('GET', '/api/m/cpu-1/diagnostics', { user: 'gpu-op' })).status).toBe(403);
      expect((await r.req('GET', '/api/m/cpu-1/diagnostics/logs', { user: 'gpu-op' })).status).toBe(403);

      const gpuDiag = await r.req('GET', '/api/m/gpu-1/diagnostics', { user: 'gpu-op' });
      expect(gpuDiag.status).toBe(200);
      const gpuDiagBody = (await gpuDiag.json()) as { entries: Array<{ message: string; channel: string }> };
      expect(gpuDiagBody.entries.map((e) => e.channel)).toEqual(['machine:gpu-1']);
      expect(gpuDiagBody.entries[0]!.message).toContain('gpu-1 disk full');

      // Double redaction: hub-registered secret returned from remote agent is scrubbed before response.
      const gpuLogs = await r.req('GET', `/api/m/gpu-1/diagnostics/logs?max_bytes=${MAX_REMOTE_LOG_BYTES * 4}`, { user: 'gpu-op' });
      expect(gpuLogs.status).toBe(200);
      const logBody = (await gpuLogs.json()) as { sources: string[]; name: string; text: string };
      expect(logBody.sources).toEqual(['chat-host.log', 'node.log']);
      expect(logBody.text).toContain('node ready');
      expect(logBody.text).not.toContain(r.hubSecret);
      expect(logBody.text).toContain('[key]');

      // 6. Admin can clear diagnostics (all prior entries gone; only the clear audit record remains).
      const del = await r.req('DELETE', '/api/diagnostics', { user: 'admin' });
      expect(del.status).toBe(200);
      const afterClear = r.diagnostics.query().entries;
      expect(afterClear.filter((e) => e.channel !== 'audit')).toEqual([]);
      expect(afterClear.map((e) => e.code)).toEqual(['diagnostics.clear']);
    } finally {
      await r.stop();
    }
  });

  test('Http.onError records 5xx and 4xx Fails into DiagnosticHub and passes checkGuarded', async () => {
    const build = (level: 'admin' | 'view') => {
      const tc = testHub({ features: [], level, machines: testMachines([sshSpec('m1')]) });
      diagnosticRoutes(tc.hub.http, {
        diagnostics: tc.hub.diagnostics,
        access: tc.hub.http.options.access,
        machines: tc.hub.machines,
      });
      return tc;
    };
    const rw = build('admin');
    const viewer = build('view');
    const { problems } = await checkGuarded(rw, viewer, { machine: 'm1' });
    expect(problems).toEqual([]);

    // Verify app.onError records 502 Fails on a fresh hub before matcher freeze.
    const tcErr = testHub({ features: [], level: 'admin', machines: testMachines([sshSpec('m1')]) });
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

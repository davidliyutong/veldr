import { expect, test } from 'bun:test';
import { readBody, writeLine, type Header } from '../../../../backend/shared/proto/agentproto/index.ts';
import { closeStream, type AgentStream } from '../../../../backend/kernel/machines/transport/session.ts';
import { agentDialer, sshSpec, running, waitFor, localSpec, testHub, testMachines } from '../../../../backend/kernel/testing.ts';
import { latexFeature } from '../index.ts';

test('probing an offline machine', async () => {
  const hub = testHub({
    features: [latexFeature()],
    settings: { 'plugins.latex.enabled': true },
    machines: testMachines([localSpec()]),
  });
  const response = await hub.request('GET', '/api/m/local/p/latex/tools');
  expect(response.status).toBe(409);
});

test('compilation is an audited machine operation with strict, bounded source inputs', async () => {
  const settings = { 'plugins.latex.enabled': true };
  const operator = testHub({ features: [latexFeature()], settings, machines: testMachines([localSpec()]) });
  const request = (hub: typeof operator, action: string, body: unknown) =>
    hub.request('POST', '/api/m/local/p/latex/' + action, { body: JSON.stringify(body) });
  const valid = { main: 'document.tex', files: [{ name: 'document.tex', text: 'private project data' }] };
  for (const bad of [
    { ...valid, args: ['-shell-escape'] },
    { ...valid, main: 'other.tex' },
    { ...valid, files: [] },
    { ...valid, pinned: false },
    { ...valid, graphics: { root: '/tmp', names: ['unreferenced.pdf'] } },
    { ...valid, files: [...valid.files, ...valid.files] },
  ]) {
    expect((await request(operator, 'compile', bad)).status).toBe(400);
  }
  expect((await request(operator, 'source', { root: '/tmp', name: 'file.tex', pinned: false })).status).toBe(400);
  expect((await request(operator, 'source', { root: 'relative', name: 'file.tex' })).status).toBe(400);
  expect((await request(operator, 'source', { root: '/tmp', name: '../unsafe.tex' })).status).toBe(400);
  expect((await request(operator, 'compile', valid)).status).toBe(409);
  const records = operator.audit.records();
  expect(records.some((r) => r.event === 'latex.compile')).toBe(true);
  expect(JSON.stringify(records)).not.toContain('private project data');
});

test('compilation timings are response-local and optional on older nodes', async () => {
  let old = false;
  const serve = async (h: Header, conn: AgentStream) => {
    try {
      if (h.params_length) await readBody(conn.reader, h.params_length);
      await writeLine(conn.stream, {
        ok: true,
        plugin: {
          execution: { args: 'private-source' },
          version: 'a'.repeat(64),
          log: '',
          locations: [],
          ...(old
            ? {}
            : {
                nodeTiming: {
                  prepareMs: 4,
                  compileMs: 12,
                  resources: { running: -1, filename: 'private-source' },
                  filename: 'private-source',
                },
              }),
        },
      });
    } finally {
      conn.reader.release();
      closeStream(conn.stream);
    }
  };
  const machines = testMachines([sshSpec('x')], { dial: agentDialer({ serve }) });
  const hub = testHub({ features: [latexFeature()], machines, settings: { 'plugins.latex.enabled': true } });
  const stop = running(hub.hub);
  try {
    await waitFor('latex test node', () => machines.get('x')!.ready);
    for (old of [false, true]) {
      const res = await hub.request('POST', '/api/m/x/p/latex/compile', {
        body: JSON.stringify({ main: 'main.tex', files: [{ name: 'main.tex', text: 'private-source' }] }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { execution?: { hubMs: number; node?: unknown }; nodeTiming?: unknown };
      expect(JSON.stringify(body)).not.toContain('private-source');
      expect(body.nodeTiming).toBeUndefined();
      expect(body.execution?.hubMs).toBeGreaterThanOrEqual(0);
      expect(body.execution?.node).toEqual(old ? undefined : { prepareMs: 4, compileMs: 12 });
    }
  } finally {
    await stop();
  }
});

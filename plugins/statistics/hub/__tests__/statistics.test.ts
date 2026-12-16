import { expect, test } from 'bun:test';
import { readBody, writeLine, type Header } from '../../../../backend/shared/proto/agentproto/index.ts';
import { closeStream, type AgentStream } from '../../../../backend/kernel/machines/transport/session.ts';
import { agentDialer, running, waitFor, localSpec, sshSpec, testHub, testMachines } from '../../../../backend/kernel/testing.ts';
import { countFile } from '../../machine/lines.ts';
import { statisticsFeature } from '../index.ts';
import vectors from '../../../../spec/vectors/file-language.json';
test('shared language cases', () => {
  for (const { file, id, first } of vectors) expect(countFile(file, Buffer.from(first ?? '')).id).toBe(id ?? 'unknown');
});

test('a bounded shebang never identifies a truncated command name', () => {
  const head = '#!/usr/bin/env -S'.padEnd(1020, ' ') + 'node';
  const id = (text: string) => countFile('runner', Buffer.from(text)).id;
  expect(id(head)).toBe('javascript');
  expect(id(head + ' --version')).toBe('javascript');
  expect(id('\ufeff' + head + '\r\n')).toBe('javascript');
  expect(id(head + 'tool')).toBe('unknown');
  expect(id(head + 'tool\n#!/bin/bash')).toBe('unknown');
});

test('physical lines keep original byte counts across mixed endings', () => {
  for (const [text, code, comments, blank] of [
    ['', 0, 0, 0],
    ['\n', 0, 0, 1],
    ['// first\rlet a = 1;\r\r', 1, 1, 1],
    ['/*\r\n项\r*/ let b = 2;\n// end', 1, 3, 0],
    ['\r\r\n\n', 0, 0, 3],
    ['  \r\n// test\r\nlet x=1', 1, 1, 1],
    ['/* a\nb\n*/ let x; // c\n', 1, 2, 0],
    ['const x = "/*";\n// hello\n"//"\n/* hello */', 2, 2, 0],
    ['/* comment */ // still comment\nend', 1, 1, 0],
  ] as const) {
    expect(countFile('demo.ts', Buffer.from(text))).toMatchObject({
      bytes: Buffer.byteLength(text),
      code,
      comments,
      blank,
      lines: code + comments + blank,
    });
  }
});

test('statistics requires an explicit absolute path, without client-supplied exclusions', async () => {
  const post = (body: unknown, enabled = true, id = 'local') =>
    testHub({
      features: [statisticsFeature()],
      machines: testMachines([localSpec(), sshSpec('remote')]),
      settings: { 'plugins.statistics.enabled': enabled },
    }).request('POST', '/api/m/' + id + '/p/statistics/scan', { body: JSON.stringify(body) });
  for (const body of [{}, { dir: '~' }, { dir: 'relative' }, { dir: '/tmp', exclude: [] }]) expect((await post(body)).status).toBe(400);
  expect((await post({ dir: '/project' })).status).toBe(409);
  expect((await post({ dir: '/project' }, true, 'remote')).status).toBe(409);
  expect((await post({ dir: '/project' }, false)).status).not.toBe(409);
});

for (const outcome of ['valid', 'old', 'invalid'] as const) {
  test('the hub filters scan evidence for ' + outcome, async () => {
    const key = 'abcd'.repeat(8);
    let received: string | undefined;
    const resources = {
      capacity: 2,
      running: 0,
      draining: 1,
      oldestMs: 36,
      lastCancellation: { workMs: 9, cleanupMs: 27, released: false, matched: true },
      completed: 3,
      cancelled: 1,
      timedOut: 0,
      failed: 0,
      busy: 2,
    };
    const serve = async (h: Header, conn: AgentStream) => {
      try {
        received = h.task_trace;
        if (h.params_length) await readBody(conn.reader, h.params_length);
        await writeLine(conn.stream, {
          ok: true,
          plugin: {
            ...(outcome === 'old'
              ? {}
              : {
                  walk: {
                    directories: 2,
                    visited: outcome === 'invalid' ? -1 : 4,
                    scanMs: 7,
                    pendingCalls: 1,
                    resources: { ...resources, path: 'private', lastCancellation: { ...resources.lastCancellation, file: 'private' } },
                    path: 'private',
                  },
                }),
            status: 'complete',
            languages: [],
            skipped: { binary: 0, large: 0, ignored: 0, link: 0, generated: 0, vendored: 0, unreadable: 0 },
          },
        }).catch(() => {});
      } finally {
        conn.reader.release();
        closeStream(conn.stream);
      }
    };
    const machines = testMachines([sshSpec('x')], { dial: agentDialer({ serve }) });
    const tc = testHub({
      features: [statisticsFeature()],
      machines,
      settings: { 'plugins.statistics.enabled': true },
    });
    const stop = running(tc.hub);
    try {
      await waitFor('statistics ready', () => machines.get('x')!.ready);
      const result = await tc.request('POST', '/api/m/x/p/statistics/scan', {
        body: JSON.stringify({ dir: '/project' }),
        headers: { 'X-Task-Trace': outcome === 'invalid' ? 'private' : key },
      });
      expect(received).toBe(outcome === 'invalid' ? undefined : key);
      expect(result.status).toBe(200);
      const value = (await result.json()) as { walk?: unknown; execution?: { hubMs: number; node?: unknown } };
      expect(value.walk).toBeUndefined();
      expect(JSON.stringify(value)).not.toContain('private');
      expect(value.execution?.hubMs).toBeGreaterThanOrEqual(0);
      expect(value.execution?.node).toEqual(
        outcome === 'valid' ? { directories: 2, visited: 4, scanMs: 7, pendingCalls: 1, resources } : undefined,
      );
    } finally {
      await stop();
    }
  });
}

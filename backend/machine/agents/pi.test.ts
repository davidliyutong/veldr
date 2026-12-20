import { expect, test } from 'bun:test';
import { appendFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { SessionFrom, TranscriptCode } from '#shared/proto/agentproto/index.ts';
import { sessionCandidates } from '../../../plugins/agents/machine/candidates.ts';
import { sid, TestEnv } from './testing.ts';
import { tailOneTranscript } from '../../../plugins/agents/machine/transcript.ts';

const id = sid(1),
  ref = { kind: 'pi', session: id, from: 0, back: true };
const header = (version = 3, uuid = id) =>
  JSON.stringify({ type: 'session', version, id: uuid, cwd: '/work/project', timestamp: '2026-11-15T10:00:00Z' }) + '\n';
const message = JSON.stringify({ type: 'message', id: 'abc12345', parentId: null, message: { role: 'user', content: 'sample' } });
test('Pi never infers a session from cwd or an ambiguous launch', async () => {
  const e = new TestEnv();
  try {
    const resolve = (...args: string[]) => e.identified('pi', { pid: 42, cwd: '/work/project', argv: ['pi', ...args] });
    for (const flag of ['--session-id', '--session']) expect(await resolve(flag, id)).toEqual({ id, source: SessionFrom.Argv });
    for (const args of [
      [],
      ['--continue'],
      ['--session', '../file'],
      ['--session', 'abc'],
      ['--session', id, '--session-id', sid(2)],
      ['--no-session', '--session-id', id],
      ['--', '--session', id],
    ])
      expect(await resolve(...args)).toBeNull();
    expect((await tailOneTranscript(e.r, { ...ref, session: '../a' })).code).toBe(TranscriptCode.BadRequest);
  } finally {
    e.remove();
  }
});
test('Pi checks the file and header UUID, ignores links and waits for LF', async () => {
  const e = new TestEnv();
  try {
    e.vars.set('PI_CODING_AGENT_DIR', '~/custom');
    const rel = 'custom/sessions/--work--/stamp_' + id + '.jsonl';
    const path = e.write(rel, header() + message);
    const other = e.write('custom/sessions/wrong/stamp_' + id + '.jsonl', header(3, sid(2)) + message + '\n', e.now + 5000);
    const target = e.write('other', header() + message + '\n', e.now + 5000);
    symlinkSync(target, other.replace('stamp_', 'link_'));
    expect(await e.r.describe('pi', id)).toEqual({ cwd: '/work/project', started: Date.parse('2026-11-15T10:00:00Z') });
    const candidates = (pid: number, cwd = '/work/project') =>
      sessionCandidates(e.r, 'pi', { pid, argv: ['pi'], cwd }, new AbortController().signal);
    expect((await candidates(0)).map((c) => c.id)).toEqual([id]);
    expect(await candidates(0, '/other')).toEqual([]);
    expect(await candidates(42)).toEqual([]);
    const first = await tailOneTranscript(e.r, ref);
    expect(first.events).toEqual([]);
    expect(first.next).toBe(Buffer.byteLength(header()));
    appendFileSync(path, '\n');
    expect(JSON.stringify((await tailOneTranscript(e.r, { ...ref, back: false, from: first.next })).events)).toContain('sample');
    writeFileSync(path, header(3, sid(2)) + message + '\n');
    expect((await tailOneTranscript(e.r, ref)).events).toEqual([]);
  } finally {
    e.remove();
  }
});
test('older Pi sessions emit only a format notice', async () => {
  for (const version of [1, 2]) {
    const e = new TestEnv();
    try {
      e.write('.pi/agent/sessions/project/stamp_' + id + '.jsonl', header(version) + message + '\n');
      const page = await tailOneTranscript(e.r, ref);
      expect(page.events).toHaveLength(1);
      expect(JSON.stringify(page.events)).toContain('unsupported_session_version');
      expect(JSON.stringify(page.events)).not.toContain('sample');
      expect((await tailOneTranscript(e.r, { ...ref, back: false, from: page.next })).events).toEqual([]);
    } finally {
      e.remove();
    }
  }
});

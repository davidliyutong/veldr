// Pi does not keep a session descriptor open while idle. Only an explicit
// session UUID identifies the foreground process, even in a quiet project.
import type { FileHandle } from 'node:fs/promises';
import { posix } from 'node:path';
import { validSessionId } from '#shared/agents/kinds.ts';
import { piRecord } from '#shared/agents/transcript/pi.ts';
import { CandidateReason, SessionFrom } from '#shared/proto/agentproto/index.ts';
import { resolvedRoot } from './claude.ts';
import { Format, LIMITS, Search, SessionError, mtimeOf, sameDir, type Candidate } from './common.ts';
import { withoutMatch } from './evidence.ts';
import type { Resolver } from './sessions.ts';
import type { SessionDriver } from './driver.ts';
import { readMetadata } from './files.ts';

export function piFileId(path: string): string {
  const name = posix.basename(path);
  const split = name.lastIndexOf('_');
  const id = name.slice(split + 1, -6);
  return split > 0 && name.endsWith('.jsonl') && validSessionId(id) ? id : '';
}

export function piHeader(fh: FileHandle, id: string) {
  return readMetadata(fh, LIMITS.record, (b) => {
    const row = piRecord(b.toString('utf8'));
    if (!id || row?.type !== 'session' || row.id !== id) return null;
    const started = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;
    return {
      version: row.version,
      cwd: typeof row.cwd === 'string' && posix.isAbsolute(row.cwd) ? row.cwd : '',
      started: Number.isFinite(started) ? started : null,
    };
  });
}

async function visitPi(
  r: Resolver,
  requested: string | undefined,
  visit: (root: string, file: string, id: string, info: NonNullable<Awaited<ReturnType<typeof piHeader>>>) => Promise<void>,
  signal?: AbortSignal,
) {
  const dir = r.piDir();
  const root = dir && (await resolvedRoot(r, posix.join(dir, 'sessions')));
  if (!root) return;
  let left: number = LIMITS.archived,
    reads: number = LIMITS.metaReads;
  for (const project of await r.files.readDir(root, LIMITS.entries)) {
    if (signal?.aborted || left <= 0) return;
    if (!project.isDirectory()) continue;
    const path = posix.join(root, project.name);
    for (const entry of await r.files.readDir(path, Math.min(left, LIMITS.entries))) {
      left--;
      if (signal?.aborted) return;
      const id = piFileId(entry.name);
      if (!entry.isFile() || !id || (requested && requested !== id)) continue;
      if (--reads < 0) return;
      const candidate = new Search();
      await candidate.consider(r.files, root, posix.join(path, entry.name));
      if (!candidate.best) continue;
      const { file, id: identity } = candidate.best;
      const fh = await r.files.openAs(file, identity);
      if (!fh) continue;
      try {
        const info = await piHeader(fh, id);
        if (info) await visit(root, file, id, info);
      } finally {
        await fh.close();
      }
    }
    if (!left) return;
  }
}

export const piDriver: SessionDriver = {
  format: Format.Pi,
  async resolve(r, kind, p) {
    const { argv } = p;
    let id = '';
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i];
      if (arg === '--') break;
      if (arg === '--no-session' || arg === '--continue' || arg === '-c' || arg === '--resume' || arg === '-r' || arg === '--session-dir')
        return withoutMatch(r, kind, p);
      if (arg === '--session-id' || arg === '--session') {
        const value = argv[++i];
        if (id || !value || !validSessionId(value)) return withoutMatch(r, kind, p);
        id = value;
      }
    }
    return id ? { status: 'resolved', found: { id, source: SessionFrom.Argv } } : withoutMatch(r, kind, p);
  },
  async stamp(r, _p, last, out) {
    if (last.source !== SessionFrom.User) return;
    const dir = r.piDir();
    const root = dir && (await resolvedRoot(r, posix.join(dir, 'sessions')));
    if (!root) return;
    for (const project of await r.files.readDir(root, LIMITS.metaReads)) {
      if (project.isDirectory()) await r.stampFile(out, posix.join(root, project.name));
    }
  },
  async search(r, s, id) {
    await visitPi(r, id, async (root, file) => {
      await s.consider(r.files, root, file);
    });
  },
  async candidates(r, p, signal) {
    const out: Candidate[] = [];
    if (!p.cwd) return out;
    const requested = p.pid > 0 ? (await piDriver.resolve(r, 'pi', p, signal)).found?.id : undefined;
    if (p.pid > 0 && !requested) return out;
    await visitPi(
      r,
      requested,
      async (_root, file, id, info) => {
        if (!info.cwd || !(await sameDir(r.files, info.cwd, p.cwd))) return;
        const st = await r.files.lstatOwn(file);
        if (st) out.push({ cwd: info.cwd, started: info.started, id, reason: CandidateReason.Recent, modified: mtimeOf(st) });
      },
      signal,
    );
    return out;
  },
  async describe(_r, id, openFile) {
    const { fh } = await openFile();
    try {
      const header = await piHeader(fh, id);
      if (!header) throw new SessionError('not_found');
      return { cwd: header.cwd, started: header.started };
    } finally {
      await fh.close();
    }
  },
};

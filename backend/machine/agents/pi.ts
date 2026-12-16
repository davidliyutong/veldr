// Pi does not keep a session descriptor open while idle. Only an explicit
// session UUID identifies the foreground process, even in a quiet project.
import type { FileHandle } from 'node:fs/promises';
import { posix } from 'node:path';
import { validSessionId } from '#shared/agents/kinds.ts';
import { piRecord } from '#shared/agents/transcript/pi.ts';
import { SessionFrom } from '#shared/proto/agentproto/index.ts';
import { resolvedRoot } from './claude.ts';
import { Format, LIMITS, Search, SessionError } from './common.ts';
import { withoutMatch } from './evidence.ts';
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
  async stamp() {},
  async search(r, s, id) {
    const dir = r.piDir();
    const root = dir && (await resolvedRoot(r, posix.join(dir, 'sessions')));
    if (!root) return;
    let left: number = LIMITS.archived,
      reads: number = LIMITS.metaReads;
    for (const project of await r.files.readDir(root, LIMITS.entries)) {
      if (!project.isDirectory()) continue;
      const path = posix.join(root, project.name);
      for (const entry of await r.files.readDir(path, Math.min(left, LIMITS.entries))) {
        left--;
        if (!entry.isFile() || piFileId(entry.name) !== id) continue;
        if (--reads < 0) return;
        const candidate = new Search();
        await candidate.consider(r.files, root, posix.join(path, entry.name));
        if (!candidate.best) continue;
        const { file, id: identity } = candidate.best;
        const fh = await r.files.openAs(file, identity);
        if (!fh) continue;
        try {
          if (await piHeader(fh, id)) await s.consider(r.files, root, file);
        } finally {
          await fh.close();
        }
      }
      if (!left) return;
    }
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

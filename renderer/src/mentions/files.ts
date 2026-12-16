// The files an `@` names: those of a machine's directory that match what
// was typed after it, by the machine's recursive find (the File Explorer's
// route), else by listing the folder before the query's last `/`. One way
// for every input that takes mentions (a chat's composer through its
// source, a commit message), so they find the same files.
import type { FileSuggestion } from '@workspace/conversation/source';
import { listDir } from '../lib/files';

import { MAX_FILES } from '@workspace/session-views/mentions/model';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The files and folders of `dir` on machine `m` that match `query`, each
 * labelled by its path relative to `dir` (a folder's ending in `/`). A
 * query that does not end in `/` is searched for below `dir` first; a
 * query ending in `/` (or the find failing) lists that folder, names that
 * start with the rest first. Names with white space are left out (a
 * mention ends at a space); hidden ones unless the query names one. */
export async function findFiles(m: string, dir: string, query: string, signal?: AbortSignal): Promise<FileSuggestion[]> {
  if (!dir.startsWith('/') || /\s/.test(query) || signal?.aborted) return [];
  if (query !== '' && !query.startsWith('/') && !query.endsWith('/')) {
    try {
      const params = new URLSearchParams({ dir, query, limit: String(MAX_FILES) });
      const r = await fetch(`/api/m/${encodeURIComponent(m)}/p/files/find?${params}`, { cache: 'no-store', signal });
      if (r.ok) {
        const j: unknown = await r.json();
        if (isObject(j) && Array.isArray(j.matches)) {
          const out: FileSuggestion[] = [];
          for (const f of j.matches.slice(0, MAX_FILES)) {
            if (!isObject(f) || typeof f.path !== 'string' || !f.path || typeof f.rel !== 'string' || !f.rel) continue;
            const isDir = f.is_dir === true;
            const label = isDir && !f.rel.endsWith('/') ? `${f.rel}/` : f.rel;
            out.push(isDir ? { path: f.path, label, isDir: true } : { path: f.path, label });
          }
          return out;
        }
      }
    } catch {
      if (signal?.aborted) return [];
      // Listed below instead.
    }
  }
  if (signal?.aborted) return [];
  const cut = query.lastIndexOf('/');
  const head = cut >= 0 ? query.slice(0, cut + 1) : '';
  const tail = (cut >= 0 ? query.slice(cut + 1) : query).toLowerCase();
  const folder = head.startsWith('/') ? head : `${dir.replace(/\/+$/, '')}/${head}`;
  const listing = await listDir(m, folder.length > 1 ? folder.replace(/\/+$/, '') : folder, signal);
  const entries = (Array.isArray(listing?.entries) ? listing.entries : []).filter(
    (e) => e && typeof e.name === 'string' && e.name && !/\s/.test(e.name) && (tail.startsWith('.') || !e.name.startsWith('.')),
  );
  const starts = entries.filter((e) => e.name.toLowerCase().startsWith(tail));
  const within = entries.filter((e) => !e.name.toLowerCase().startsWith(tail) && e.name.toLowerCase().includes(tail));
  const base = folder.endsWith('/') ? folder : `${folder}/`;
  return [...starts, ...within].slice(0, MAX_FILES).map((e) => ({
    path: base + e.name,
    label: head + e.name + (e.is_dir ? '/' : ''),
    ...(e.is_dir ? { isDir: true } : {}),
  }));
}

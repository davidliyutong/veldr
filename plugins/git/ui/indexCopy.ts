import { fileCopyUri, normalizePosix, workingCopies, workingCopyState, type WorkingCopy } from '@host/documents';

export interface GitIndexBaseline {
  exists: boolean;
  /** Undefined when an older node omitted index identity fields. */
  oid?: string;
  mode?: '100644' | '100755' | '120000';
  size: number;
  binary?: boolean;
  tooLarge?: boolean;
  submodule?: boolean;
  commit?: string;
}

/** Canonical resource URI for a staged Git index entry (stage 0) in repo on machine m. */
export function gitIndexCopyUri(m: string, repo: string, path: string): string {
  const cleanRepo = normalizePosix(repo);
  const cleanPath = path.replace(/^\/+/, '');
  return `git-index://${encodeURIComponent(m)}/${encodeURIComponent(cleanRepo)}/${cleanPath}`;
}

const baselines = workingCopyState<GitIndexBaseline>();
export const indexBaseline = baselines.get;

type IndexSnapshot = { raw: string; savedAt: number; indexMeta: GitIndexBaseline };

// Subscribers restoring a split diff must see the new mode and OID
// synchronously with the saved text.
export function loadIndexCopy(copy: WorkingCopy, { indexMeta, ...text }: IndexSnapshot) {
  baselines.set(copy, indexMeta);
  copy.markLoaded(text);
}
export function saveIndexCopy(copy: WorkingCopy, { indexMeta, ...text }: IndexSnapshot) {
  baselines.set(copy, indexMeta);
  copy.markSaved(text);
}

export function dirtyGitIndexCopies(m: string, repo: string) {
  return workingCopies.dirtyUnder(gitIndexCopyUri(m, repo, ''));
}

/** Whether a file or staged index resource in (m, repo, relPath) has unsaved edits. */
export function hasDirtyGitResource(m: string, repo: string, relPath: string, mode?: 'worktree' | 'staged'): boolean {
  const cleanRepo = normalizePosix(repo);
  const cleanRel = relPath.replace(/^\/+/, '');
  if (mode !== 'staged') {
    const fullPath = cleanRepo === '/' ? `/${cleanRel}` : `${cleanRepo}/${cleanRel}`;
    if (workingCopies.isDirty(fileCopyUri(m, fullPath))) return true;
  }
  if (mode !== 'worktree') {
    if (workingCopies.isDirty(gitIndexCopyUri(m, cleanRepo, cleanRel))) return true;
  }
  return false;
}

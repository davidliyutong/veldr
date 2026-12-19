import { sha256Hex } from '@workspace/client-core/bytes';
import { gitIndexCopyUri, indexBaseline, saveIndexCopy } from './indexCopy';
import { saveReceipts, type Submission, type Observation } from '@host/saveReceipts';
import { workingCopies, type WorkingCopy } from '@host/documents';
import { t } from '@host/i18n';
import { isUnconfirmedWrite } from '@host/http';
import { useStore } from '@host/windowState';
import { gitApi, GitError, writeIndexWithRetry, type WriteIndexResult } from './api';
import type { GitIndexBaseline } from './indexCopy';
import { baseName, join } from './ops';
import { noteMissingRepository, refresh } from './state';

type Pending = Submission & { repo: string; mode?: '100644' | '100755' };
type Match = Pick<WriteIndexResult, 'oid' | 'mode'> & { text: string };
const validOid = (oid?: string): oid is string => typeof oid === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid);

type IndexExpectation =
  | { kind: 'present'; expectedOid: string; expectedMode: '100644' | '100755' }
  | { kind: 'absent'; expectedOid: ''; expectedMode?: undefined; fallbackMode?: '100644' | '100755' }
  | { kind: 'missing_identity' };

/** Derives the checked precondition for a non-forced index save. An older node
 * that omits `oid` or `mode` fails closed rather than degrading to an unchecked write. */
function checkedIndexExpectation(baseline: GitIndexBaseline): IndexExpectation {
  if (baseline.oid === undefined) return { kind: 'missing_identity' };
  if (!baseline.exists) {
    if (baseline.oid !== '') return { kind: 'missing_identity' };
    const fallbackMode = baseline.mode === '100644' || baseline.mode === '100755' ? baseline.mode : undefined;
    return { kind: 'absent', expectedOid: '', fallbackMode };
  }
  if (!baseline.oid || (baseline.mode !== '100644' && baseline.mode !== '100755')) return { kind: 'missing_identity' };
  return { kind: 'present', expectedOid: baseline.oid, expectedMode: baseline.mode };
}

function validSync(res: WriteIndexResult, size: number) {
  switch (res.worktreeSync) {
    case 'synced_equal':
    case 'synced_merged': {
      const stat = res.worktreeStat;
      return (
        !!stat &&
        Number.isSafeInteger(stat.mtime) &&
        Number.isSafeInteger(stat.size) &&
        stat.size >= 0 &&
        (res.worktreeSync === 'synced_merged' || stat.size === size)
      );
    }
    case 'index_only_overlap':
    case 'index_only_missing':
    case 'index_only_changed':
      return true;
    default:
      return false;
  }
}

async function observe(p: Pending, signal: AbortSignal): Promise<Observation<Match>> {
  const response = await gitApi.verifyIndex(p.m, p.repo, p.path, signal);
  if (response?.verifiedIndex !== true || !response.blob) return { kind: 'unknown' };
  const { exists, binary, tooLarge, submodule, size, oid, mode, text } = response.blob;
  if (exists === false) return { kind: 'different' };
  if (exists !== true || !validOid(oid) || typeof text !== 'string' || !Number.isSafeInteger(size)) return { kind: 'unknown' };
  if (
    binary ||
    tooLarge ||
    submodule ||
    size !== p.size ||
    (mode !== '100644' && mode !== '100755') ||
    (p.mode !== undefined ? mode !== p.mode : mode !== '100644')
  )
    return { kind: 'different' };
  // Clean filters can transform the submitted bytes. Only accept an exact match.
  const bytes = new TextEncoder().encode(text);
  if (bytes.length !== size || (await sha256Hex(bytes)) !== p.hash) return { kind: 'different' };
  return { kind: 'match', text, mode, oid };
}

function accept(copy: WorkingCopy, p: Pending, { text, mode, oid }: Match) {
  const { m, repo, path, size, at } = p;
  saveIndexCopy(copy, { raw: text, savedAt: at, indexMeta: { exists: true, mode, oid, size } });
  // Index replacement precedes the optional working tree merge.
  workingCopies.notifyExternalFileSync({ kind: 'changed', m, path: join(repo, path) });
  void refresh(m, repo, { fresh: true });
  useStore.getState().toast(t('git.diff.worktreeSync.unconfirmed', { name: baseName(path) }), undefined, undefined, 'warning');
}

const receipts = saveReceipts(observe, accept, indexBaseline);
export const recoverIndex = receipts.recover;

export async function saveIndex(copy: WorkingCopy, m: string, repo: string, path: string, text: string, at: number, force: boolean) {
  if (copy.uri !== gitIndexCopyUri(m, repo, path)) return;
  const claim = receipts.claim(copy, m, path);
  if (!claim) return;
  const current = () => claim.current() && claim.connected();
  const warn = () => {
    useStore.getState().toast(t('git.diff.indexUnconfirmed', { name: baseName(path) }), undefined, undefined, 'warning');
  };
  try {
    if (!force) {
      const prior = await receipts.check(copy);
      if (!current()) return;
      if (prior?.result.kind === 'unknown') {
        warn();
        return;
      }
      if (prior?.result.kind === 'match') {
        receipts.forget(copy);
        accept(copy, prior.p, prior.result);
        return;
      }
    }
    const baseline = indexBaseline(copy);
    if (!baseline || copy.model?.getAlternativeVersionId() !== at) return;
    let expectedOid: string | undefined;
    let expectedMode: '100644' | '100755' | undefined;
    let expectedReceiptMode: '100644' | '100755' | undefined;
    if (!force) {
      const check = checkedIndexExpectation(baseline);
      if (check.kind === 'missing_identity') {
        throw new GitError('outdated', "the machine's node omitted staged file identity");
      }
      expectedOid = check.expectedOid;
      expectedMode = check.expectedMode;
      expectedReceiptMode = check.kind === 'present' ? check.expectedMode : check.fallbackMode;
    } else {
      expectedReceiptMode = baseline.mode === '100644' || baseline.mode === '100755' ? baseline.mode : undefined;
    }
    const bytes = new TextEncoder().encode(text);
    let res: WriteIndexResult | undefined;
    try {
      res = await writeIndexWithRetry(
        m,
        repo,
        path,
        { text, force, expectedOid, expectedMode },
        { current: () => current() && copy.model?.getAlternativeVersionId() === at },
      );
    } catch (err) {
      if (current()) noteMissingRepository(m, repo, err);
      if (!isUnconfirmedWrite(err)) throw err;
    }
    if (!claim.current()) return;
    if (
      current() &&
      res &&
      validOid(res.oid) &&
      (res.mode === '100644' || res.mode === '100755') &&
      (!expectedMode || res.mode === expectedMode) &&
      validSync(res, bytes.length)
    ) {
      receipts.forget(copy);
      saveIndexCopy(copy, { raw: text, savedAt: at, indexMeta: { exists: true, oid: res.oid, mode: res.mode, size: bytes.length } });
      return res;
    }
    receipts.remember(copy, {
      m,
      repo,
      path,
      at,
      mode: expectedReceiptMode,
      size: bytes.length,
      hash: await sha256Hex(bytes),
      current: claim.current,
    });
    const found = current() ? await receipts.check(copy) : undefined;
    if (current() && found?.result.kind === 'match') {
      receipts.forget(copy);
      accept(copy, found.p, found.result);
    } else if (claim.current()) warn();
  } finally {
    claim.release();
  }
}

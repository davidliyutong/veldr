// Batch Git Review trigger for GitPanel change sections (Staged / Changes) and
// GraphDetail commit/compare file lists: loads blobs via gitApi.blob with
// bounded concurrency, extracts hunks with the same algorithm as the open
// diff (hunks.ts, so a jump finds its hunk and both share cached
// explanations), checks cache first (cacheOnly: true), sends ONLY
// cache-missed hunks in bounded chunks, and presents a portaled results
// drawer jumping straight to each hunk in DiffPane. Its header shows the
// provider and model the batch runs on and the hub's cached explanations
// of the batch's files, which it clears; each result names the provider
// and model that wrote it. The drawer is a float of the overlay stack
// (escape.ts): Escape closes it, a press elsewhere leaves it (a diff it
// opened beside goes on), and it plays its exit.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Database, Sparkles, Square, X } from 'lucide-react';
import { confirmDialog } from '../../dialog';
import { locale, t } from '../../i18n';
import { Markdown } from '../../markdown/Markdown';
import { selectScope } from '../../selectionScope';
import { useStore } from '../../state/store';
import { hasBinaryNul, isDiffSafeText, MAX_DIFF_BYTES } from '../../lib/lineDiff';
import { GitAiHooksService, GitRepoService, resolveService, serviceRegistry, type GitBatchReviewProps, type GitBlob } from '../platform';
import {
  aiApi,
  aiErrorText,
  fixedInSettings,
  notReadyTitle,
  openTaskSettings,
  reviewItemText,
  sourceLabel,
  type ReviewFileInput,
  type ReviewItemResult,
} from './api';
import { cachedBadge, ReviewSource } from './DiffReview';
import { chunkReviewFiles, extractReviewHunks, hunkKey } from './hunks';
import { useAiFloat } from './escape';
import { useAi } from './state';
import { disabledTriggerProps, IconButton, Presence, Tooltip } from '../../ui';
import { StatusBadge } from '../../ui/Badge';
import { ErrorState } from '../../ui/States';
import type { Status } from '../../ui/status';

export { chunkReviewFiles } from './hunks';

const MAX_BATCH_FILES = 20;
const MAX_BLOB_CONCURRENCY = 4;
const MAX_CLEAR_CONCURRENCY = 4;

const EMPTY_BLOB: GitBlob = { exists: false, text: '', size: 0 };

/** Known binary file extensions skipped before downloading blob pairs. */
export const BINARY_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|ico|bmp|tiff?|pdf|zip|tar|gz|tgz|bz2|xz|7z|wasm|woff2?|ttf|otf|eot|mp3|wav|ogg|flac|mp4|mov|webm|avi|exe|dll|so|dylib|a|o|obj|class|jar|pyc|onnx|gguf|bin|dat|sqlite|sqlite3|db)$/i;

export function isKnownBinaryPath(path: string, orig?: string): boolean {
  return BINARY_EXT_RE.test(path) || (orig !== undefined && BINARY_EXT_RE.test(orig));
}

function classifyBlobPair(l: GitBlob, r: GitBlob): { left: string; right: string; binary?: boolean; tooLarge?: boolean } {
  if (l.binary || r.binary) return { left: '', right: '', binary: true };
  if (l.tooLarge || r.tooLarge || l.size > MAX_DIFF_BYTES || r.size > MAX_DIFF_BYTES) return { left: '', right: '', tooLarge: true };
  const left = l.exists ? l.text : '';
  const right = r.exists ? r.text : '';
  if (hasBinaryNul(left) || hasBinaryNul(right)) return { left: '', right: '', binary: true };
  if (!isDiffSafeText(left) || !isDiffSafeText(right)) return { left: '', right: '', tooLarge: true };
  return { left, right };
}

interface BatchItemMeta {
  orig?: string;
  untracked?: boolean;
  startLine: number;
}

interface BatchState {
  open: boolean;
  running: boolean;
  doneFiles: number;
  totalFiles: number;
  items: ReviewItemResult[];
  meta: Record<string, BatchItemMeta>;
  error?: string;
  /** The user cancelled it before it ended. */
  cancelled?: boolean;
  /** The batch's files (their cached explanations are counted and cleared). */
  paths: string[];
  /** The hub's cached explanations of those files (undefined: not known yet). */
  cached?: number;
  clearing?: boolean;
  /** The entry and model the batch ran on: the last answer's (the model
   * the provider reported when it explained anything). */
  source?: { provider: string; model: string; fallback?: boolean };
}

type BatchFileEntry = GitBatchReviewProps['files'][number];

export function effectiveBatchMode(props: Pick<GitBatchReviewProps, 'mode' | 'rev2'>): 'staged' | 'worktree' | 'commit' | 'compare' {
  return props.mode === 'commit' && props.rev2 ? 'compare' : props.mode;
}

/** Loads left & right blobs for one file using GitRepoService.readBlob (same contract as DiffPane.loadSides). */
export async function loadBatchBlobPair(
  props: Pick<GitBatchReviewProps, 'machine' | 'repo' | 'mode' | 'rev' | 'rev2' | 'parent'>,
  f: Pick<BatchFileEntry, 'path' | 'orig' | 'untracked' | 'binary'>,
  signal: AbortSignal,
): Promise<{ left: string; right: string; binary?: boolean; tooLarge?: boolean }> {
  if (f.binary || isKnownBinaryPath(f.path, f.orig)) return { left: '', right: '', binary: true };
  const git = serviceRegistry.get(GitRepoService) ?? (await resolveService(GitRepoService));
  if (!git) return { left: '', right: '' };
  const { machine, repo, rev, rev2, parent } = props;
  const mode = effectiveBatchMode(props);
  const leftPath = f.orig ?? f.path;

  if (mode === 'staged') {
    const [l, r] = await Promise.all([
      git.readBlob(machine, repo, leftPath, 'head', undefined, signal),
      git.readBlob(machine, repo, f.path, 'index', undefined, signal),
    ]);
    return classifyBlobPair(l, r);
  }
  if (mode === 'worktree') {
    const [l0, r] = await Promise.all([
      f.untracked ? Promise.resolve(EMPTY_BLOB) : git.readBlob(machine, repo, leftPath, 'index', undefined, signal),
      git.readBlob(machine, repo, f.path, 'worktree', undefined, signal),
    ]);
    if (r.binary) return { left: '', right: '', binary: true };
    if (r.tooLarge || r.size > MAX_DIFF_BYTES) return { left: '', right: '', tooLarge: true };
    const l = l0.exists || f.untracked ? l0 : await git.readBlob(machine, repo, leftPath, 'head', undefined, signal);
    return classifyBlobPair(l, r);
  }
  if (mode === 'compare') {
    const [l, r] = await Promise.all([
      git.readBlob(machine, repo, leftPath, rev ?? 'head', undefined, signal),
      git.readBlob(machine, repo, f.path, rev2 ?? 'head', undefined, signal),
    ]);
    return classifyBlobPair(l, r);
  }
  // commit: pass commit rev directly + numeric parent (DiffPane.tsx:81) — never append "^N" to source.
  const [l, r] = await Promise.all([
    git.readBlob(machine, repo, leftPath, rev ?? 'HEAD', parent ?? 1, signal).catch(() => EMPTY_BLOB),
    git.readBlob(machine, repo, f.path, rev ?? 'HEAD', undefined, signal),
  ]);
  return classifyBlobPair(l, r);
}

async function runPool<T, R>(items: readonly T[], limit: number, fn: (item: T, idx: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return out;
}

function itemMetaKey(path: string, hId: string, hash: string): string {
  return `${path}\0${hunkKey(hId, hash)}`;
}

/** A result's badge: cached ones say when (ReviewSource beside it names the
 * provider and model); a joined one (computed for a concurrent request)
 * reads as freshly reviewed. */
function statusBadge(item: ReviewItemResult): { label: string; title?: string } {
  switch (item.status) {
    case 'cached':
      return cachedBadge(item) ?? { label: t('ai.review.cached') };
    case 'unavailable':
      return { label: t('ai.review.unavailable') };
    case 'ok':
    case 'joined':
      return { label: t('ai.review.status.ok') };
    case 'error':
      return { label: t('ai.review.status.error') };
  }
}

/** How many cached explanations the hub holds for `paths` (at most 64 paths, MAX_BATCH_FILES here). */
async function cachedOf(machine: string, repo: string, paths: readonly string[], signal?: AbortSignal): Promise<number | undefined> {
  if (paths.length === 0) return 0;
  try {
    const res = await aiApi.cacheFiles(machine, repo, paths, signal);
    return res.files.reduce((n, f) => n + f.entries, 0);
  } catch {
    return undefined;
  }
}

export function BatchReviewButton(props: GitBatchReviewProps) {
  const reviewTask = useAi((s) => s.status?.tasks.review);
  const viewOnly = useStore((s) => s.viewOnly);
  const [batch, setBatch] = useState<BatchState>({
    open: false,
    running: false,
    doneFiles: 0,
    totalFiles: 0,
    items: [],
    meta: {},
    paths: [],
  });
  const abortRef = useRef<AbortController | undefined>(undefined);

  useEffect(() => () => abortRef.current?.abort(), []);

  const closeDrawer = () => {
    abortRef.current?.abort();
    setBatch((p) => ({ ...p, open: false, running: false }));
  };

  const reviewableFiles = props.files.filter((f) => !f.submodule && !f.path.endsWith('/'));
  const ready = reviewTask?.ready ?? false;
  const setup = !batch.running && !ready && fixedInSettings(reviewTask?.reason ?? 'not_configured');
  const disabled = !setup && (reviewableFiles.length === 0 || (!batch.running && !ready));
  const title = batch.running ? t('ai.cancel') : setup ? notReadyTitle('review', reviewTask?.reason) : t('ai.review.batchHint');
  // Why it cannot start now: no model for reviews, or nothing to review.
  const why =
    disabled && !batch.running ? { text: !ready ? notReadyTitle('review', reviewTask?.reason) : t('ai.review.batchNone') } : undefined;
  const mode = effectiveBatchMode(props);

  const runBatch = async () => {
    if (batch.running) {
      abortRef.current?.abort();
      abortRef.current = undefined;
      setBatch((p) => ({ ...p, running: false, cancelled: true }));
      return;
    }
    if (setup) return openTaskSettings('review');
    if (disabled) return;
    const ac = new AbortController();
    abortRef.current = ac;
    const targets = reviewableFiles.slice(0, MAX_BATCH_FILES);
    const paths = [...new Set(targets.map((f) => f.path))];
    const lang = locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
    setBatch({ open: true, running: true, doneFiles: 0, totalFiles: targets.length, items: [], meta: {}, error: undefined, paths });

    try {
      let done = 0;
      const meta: Record<string, BatchItemMeta> = {};
      const prepared = await runPool(targets, MAX_BLOB_CONCURRENCY, async (f): Promise<ReviewFileInput | undefined> => {
        if (ac.signal.aborted) return undefined;
        let out: ReviewFileInput | undefined;
        if (f.binary || isKnownBinaryPath(f.path, f.orig)) {
          out = { path: f.path, mode, rev: props.rev, rev2: props.rev2, binary: true, hunks: [] };
          meta[itemMetaKey(f.path, 'file', '')] = { orig: f.orig, untracked: f.untracked, startLine: 1 };
        } else {
          const pair = await loadBatchBlobPair(props, f, ac.signal);
          if (ac.signal.aborted) return undefined;
          if (pair.binary || pair.tooLarge) {
            out = { path: f.path, mode, rev: props.rev, rev2: props.rev2, binary: pair.binary, tooLarge: pair.tooLarge, hunks: [] };
            meta[itemMetaKey(f.path, 'file', '')] = { orig: f.orig, untracked: f.untracked, startLine: 1 };
          } else {
            const hunks = await extractReviewHunks({ path: f.path, leftText: pair.left, rightText: pair.right });
            for (const h of hunks) {
              meta[itemMetaKey(f.path, h.hunkId, h.contentHash)] = {
                orig: f.orig,
                untracked: f.untracked,
                startLine: h.startLine,
              };
            }
            if (hunks.length > 0) out = { path: f.path, mode, rev: props.rev, rev2: props.rev2, hunks };
          }
        }
        done++;
        if (!ac.signal.aborted) setBatch((p) => ({ ...p, doneFiles: done }));
        return out;
      });
      const preparedFiles = prepared.filter((x): x is ReviewFileInput => Boolean(x));
      if (ac.signal.aborted || preparedFiles.length === 0) {
        const cached = ac.signal.aborted ? undefined : await cachedOf(props.machine, props.repo, paths, ac.signal);
        setBatch((p) => ({ ...p, running: false, meta, cached }));
        return;
      }

      // Probe cache first in bounded chunks so the live batch sends ONLY cache-missed hunks.
      const probeItems: ReviewItemResult[] = [];
      let source: BatchState['source'];
      for (const chunk of chunkReviewFiles(preparedFiles)) {
        if (ac.signal.aborted) return;
        const probe = await aiApi.runReview(
          { machine: props.machine, repo: props.repo, language: lang, scope: 'batch', cacheOnly: true, files: chunk },
          ac.signal,
        );
        probeItems.push(...probe.items);
        source = { provider: probe.provider, model: probe.model };
      }

      const hitKeys = new Set(probeItems.filter((i) => i.status === 'cached').map((i) => itemMetaKey(i.path, i.hunkId, i.contentHash)));
      const cachedItems = probeItems.filter((i) => i.status === 'cached' || (i.status === 'unavailable' && i.reason !== 'cache_miss'));

      const missedFiles: ReviewFileInput[] = [];
      for (const pf of preparedFiles) {
        if (pf.binary || pf.tooLarge) continue;
        const missedHunks = pf.hunks.filter((h) => !h.tooLarge && !hitKeys.has(itemMetaKey(pf.path, h.hunkId, h.contentHash)));
        if (missedHunks.length > 0) missedFiles.push({ ...pf, hunks: missedHunks });
      }

      const liveItems: ReviewItemResult[] = [];
      for (const chunk of chunkReviewFiles(missedFiles)) {
        if (ac.signal.aborted) return;
        const res = await aiApi.runReview(
          { machine: props.machine, repo: props.repo, language: lang, scope: 'batch', files: chunk },
          ac.signal,
        );
        liveItems.push(...res.items);
        source = { provider: res.provider, model: res.model, fallback: !!res.fallbackFrom };
      }

      if (ac.signal.aborted) return;
      const cached = await cachedOf(props.machine, props.repo, paths, ac.signal);
      if (ac.signal.aborted) return;
      setBatch((p) => ({ ...p, running: false, items: [...cachedItems, ...liveItems], meta, cached, source }));
    } catch (e) {
      if (ac.signal.aborted) return;
      setBatch((p) => ({ ...p, running: false, error: aiErrorText(e) }));
    } finally {
      if (abortRef.current === ac) abortRef.current = undefined;
    }
  };

  /** Clears the cached explanations of the batch's files; the results stay shown. */
  const clearCached = async () => {
    if (viewOnly || batch.clearing || !batch.cached) return;
    const paths = batch.paths;
    // The explanations cost model calls to get back: asked first.
    const ok = await confirmDialog({
      title: t('ai.review.clearBatchTitle'),
      message: t('ai.review.clearBatchBody', { n: batch.cached, files: paths.length }),
      confirm: t('ai.review.clearConfirm'),
      danger: true,
    });
    if (!ok) return;
    setBatch((p) => ({ ...p, clearing: true, error: undefined }));
    try {
      const removed = await runPool(paths, MAX_CLEAR_CONCURRENCY, async (path) =>
        aiApi.clearCache({ scope: 'file', machine: props.machine, repo: props.repo, path }).then((r) => r.removed),
      );
      const cached = await cachedOf(props.machine, props.repo, paths);
      setBatch((p) => ({
        ...p,
        clearing: false,
        cached: cached ?? 0,
        // What was read from the cache is no longer there: it reads as reviewed.
        items: p.items.map((it) => (it.status === 'cached' ? { ...it, status: 'ok', createdAt: undefined } : it)),
      }));
      useStore.getState().toast(t('ai.review.cacheCleared', { n: removed.reduce((a, b) => a + b, 0) }));
    } catch (e) {
      setBatch((p) => ({ ...p, clearing: false, error: aiErrorText(e) }));
    }
  };

  // What the batch runs on: its answer's, else the purpose's while it runs.
  const runsOn =
    batch.source ??
    (reviewTask?.provider ? { provider: reviewTask.provider, model: reviewTask.model, fallback: !!reviewTask.fallbackFrom } : undefined);
  const runsOnLabel = runsOn ? sourceLabel(runsOn.provider, runsOn.model, runsOn.fallback) : '';

  const drawer = (
    <>
      <div className="ai-overlay">
        <div className="ai-overlay-head">
          <span className="ai-overlay-title">
            <Sparkles size={15} />
            <span className="ellipsis">{t('ai.review.batchTitle')}</span>
          </span>
          {runsOnLabel && (
            <Tooltip content={t('ai.generatedBy', { source: runsOnLabel })}>
              <span className="ai-review-source muted ellipsis">{runsOnLabel}</span>
            </Tooltip>
          )}
          <span className="spacer" />
          {!batch.running && batch.cached !== undefined && (
            <span className="ai-batch-cache small">
              <Tooltip content={t('ai.review.batchCachedHint')}>
                <span className="ai-batch-cache-count">
                  <Database size={12} />
                  <span>{t('ai.review.batchCached', { n: batch.cached })}</span>
                </span>
              </Tooltip>
              {!viewOnly && batch.cached > 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <Tooltip content={t('ai.review.batchClearHint')} disabledReason={batch.clearing ? 'running' : undefined}>
                    <button
                      type="button"
                      className="link"
                      aria-label={t('ai.review.batchClearHint')}
                      onClick={() => void clearCached()}
                      {...disabledTriggerProps(batch.clearing ? 'running' : undefined)}
                    >
                      {t('ai.review.batchClear')}
                    </button>
                  </Tooltip>
                </>
              )}
            </span>
          )}
          {batch.running && (
            <button type="button" className="btn sm" onClick={() => void runBatch()}>
              <Square size={12} /> {t('ai.cancel')}
            </button>
          )}
          <IconButton icon={X} label={t('ai.close')} onPress={closeDrawer} data-ai-batch-close="" />
        </div>
        <div className="ai-overlay-body" {...selectScope}>
          {batch.running && (
            <div className="muted small">{t('ai.review.batchProgress', { done: batch.doneFiles, total: batch.totalFiles })}</div>
          )}
          {batch.error && <ErrorState onRetry={batch.running ? undefined : () => void runBatch()}>{batch.error}</ErrorState>}
          {!batch.running && !batch.error && batch.items.length === 0 && (
            <div className="muted small">{t(batch.cancelled ? 'ai.cancelled' : 'ai.review.batchEmpty')}</div>
          )}
          {batch.items.map((it, idx) => {
            const m = batch.meta[itemMetaKey(it.path, it.hunkId, it.contentHash)];
            const reasonMsg =
              it.status === 'unavailable' && it.reason === 'binary'
                ? t('ai.review.unavailableBinary')
                : it.status === 'unavailable' && it.reason === 'too_large'
                  ? t('ai.review.unavailableLarge')
                  : it.reason
                    ? reviewItemText(it.reason, it.detail)
                    : '';
            const badgeStatus: Status =
              it.status === 'ok' || it.status === 'cached' || it.status === 'joined'
                ? 'ready'
                : it.status === 'error'
                  ? 'error'
                  : 'unavailable';
            const badge = statusBadge(it);
            return (
              <div key={`${it.path}-${it.hunkId}-${idx}`} className="ai-review-card">
                <div className="ai-review-card-head small">
                  <button
                    type="button"
                    className="link ellipsis"
                    onClick={() => {
                      serviceRegistry.get(GitAiHooksService)?.requestDiffJump({
                        machine: props.machine,
                        repo: props.repo,
                        path: it.path,
                        mode,
                        rev: props.rev,
                        rev2: props.rev2,
                        startLine: m?.startLine ?? 1,
                        hunkId: it.hunkId,
                        contentHash: it.contentHash,
                      });
                      const diffView = {
                        repo: props.repo,
                        path: it.path,
                        mode,
                        rev: props.rev,
                        rev2: props.rev2,
                        parent: props.parent,
                        orig: m?.orig,
                        untracked: m?.untracked,
                      };
                      const git = serviceRegistry.get(GitRepoService);
                      if (git) void git.openDiff(props.machine, diffView, undefined, { beside: true });
                      else
                        void resolveService(GitRepoService).then((g) => g?.openDiff(props.machine, diffView, undefined, { beside: true }));
                    }}
                  >
                    {it.hunkId !== 'file' && m?.startLine ? `${it.path}:${m.startLine}` : it.path}
                  </button>
                  <span className="spacer" />
                  <ReviewSource item={it} />
                  <StatusBadge status={badgeStatus} title={badge.title}>
                    {badge.label}
                  </StatusBadge>
                </div>
                {it.summary && (
                  <div className="ai-review-card-body small">
                    <Markdown text={it.summary} variant="compact" />
                  </div>
                )}
                {!it.summary && reasonMsg && (
                  <div className={`small ${it.status === 'error' ? 'ai-overlay-error' : 'muted'}`}>{reasonMsg}</div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </>
  );

  return (
    <>
      <IconButton
        icon={batch.running ? Square : Sparkles}
        label={title}
        disabledReason={why}
        onPress={(e) => {
          e.stopPropagation();
          void runBatch();
        }}
        data-ai-batch-review=""
      />
      <Presence value={batch.open}>{() => <BatchDrawer onClose={closeDrawer}>{drawer}</BatchDrawer>}</Presence>
    </>
  );
}

/** The drawer over the page: a portal whose React parent is the Git panel,
 * its clicks and right clicks kept here (the panel's rows have menus of
 * their own). */
function BatchDrawer({ onClose, children }: { onClose(): void; children: ReactNode }) {
  const float = useAiFloat<HTMLDivElement>(true, onClose);
  if (typeof document === 'undefined') return null;
  return createPortal(
    <div
      ref={float.ref}
      className="ai-overlay-backdrop"
      {...float.props}
      role="dialog"
      aria-modal="false"
      aria-label={t('ai.review.batchTitle')}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
    >
      {children}
    </div>,
    document.body,
  );
}

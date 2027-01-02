import { useWindow } from '@workspace/ui/window';
// Read the Git pane's revisions and probe the cache before paying for any
// model calls. A jump or a cache confirmation stays bound to that batch. A
// batch belongs to its comparison (repoTasks.ts), not to the button: hiding
// the Git panel leaves it running.
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Database, Sparkles, Square, X } from 'lucide-react';
import { confirmDialog } from '@workspace/ui/dialogState';
import { locale, t } from '@host/i18n';
import { captureServiceTarget } from '@host/actionContext';
import { captureWrite } from '@host/writeContext';
import { AI_PLUGIN } from './resultView';
import { Markdown } from '@workspace/session-views/markdown/Markdown';
import { selectScope } from '@workspace/session-views/selectionScope';
import { useStore } from '@host/windowState';
import { MAX_DIFF_BYTES } from '@workspace/text/diff';
import {
  GitAiHooksService,
  GitRepoService,
  serviceRegistry,
  type GitBatchReviewProps,
  type GitBatchTarget,
  type GitBlob,
  type GitRepoApi,
} from '@host/services';
import {
  aiApi,
  aiErrorText,
  fixedInSettings,
  notReadyTitle,
  openTaskSettings,
  reviewItemText,
  sourceLabel,
  type ReviewItemResult,
} from './api';
import { isKnownBinaryPath, type ReviewFileInput } from '../shared/contract.ts';
import { cachedBadge, ReviewSource } from './DiffReview';
import { chunkReviewFiles, classifyReviewTexts, extractReviewHunks, hunkKey } from './hunks';
import { useAiFloat } from './escape';
import { repoTasks, taskKey } from './repoTasks';
import { useAi } from './state';
import { disabledTriggerProps, IconButton, Presence, Tooltip } from '@workspace/ui';
import { StatusBadge } from '@workspace/ui/Badge';
import { ErrorState } from '@workspace/ui/States';
import type { Status } from '@workspace/ui/status';

export { chunkReviewFiles } from './hunks';

const MAX_BATCH_FILES = 20;
const MAX_BLOB_CONCURRENCY = 4;
const MAX_CLEAR_CONCURRENCY = 4;

type ReviewPair = { kind: 'ok'; left: string; right: string } | { kind: 'binary' | 'tooLarge' };

function classifyBlobPair(l: GitBlob, r: GitBlob): ReviewPair {
  if (l.binary || r.binary) return { kind: 'binary' };
  if (l.tooLarge || r.tooLarge || l.size > MAX_DIFF_BYTES || r.size > MAX_DIFF_BYTES) return { kind: 'tooLarge' };
  const left = l.exists ? l.text : '';
  const right = r.exists ? r.text : '';
  const kind = classifyReviewTexts(left, right);
  return kind === 'ok' ? { kind, left, right } : { kind };
}

interface BatchItemMeta {
  orig?: string;
  untracked?: boolean;
  startLine: number;
}

interface BatchResult {
  session: { signal: AbortSignal; current: () => boolean; git: GitRepoApi };
  paths: string[];
  items: ReviewItemResult[];
  meta: Record<string, BatchItemMeta>;
  /** The count includes older explanations for these files. */
  cached?: number;
  source?: { provider: string; model: string; fallback?: boolean };
}

type BatchState =
  | { kind: 'running'; done: number; total: number }
  | { kind: 'cancelled' }
  | { kind: 'failed'; error: string }
  | { kind: 'ready'; result: BatchResult; error?: string }
  | { kind: 'confirming' | 'clearing'; result: BatchResult };

type BatchEvent =
  | { type: 'ready'; result: BatchResult }
  | { type: 'failed'; error: string }
  | { type: 'progress' | 'cancel' | 'confirm' | 'clear' | 'keep' };

function transition(state: BatchState, event: BatchEvent): BatchState {
  switch (event.type) {
    case 'progress':
      return state.kind === 'running' ? { ...state, done: state.done + 1 } : state;
    case 'cancel':
      return state.kind === 'running' ? { kind: 'cancelled' } : state;
    case 'confirm':
      return state.kind === 'ready' ? { kind: 'confirming', result: state.result } : state;
    case 'keep':
    case 'clear':
      return state.kind === 'confirming' ? { kind: event.type === 'keep' ? 'ready' : 'clearing', result: state.result } : state;
    case 'ready':
      return state.kind === 'running' || state.kind === 'clearing' ? { kind: 'ready', result: event.result } : state;
    case 'failed':
      if (state.kind === 'running') return { kind: 'failed', error: event.error };
      return state.kind === 'clearing' || state.kind === 'confirming' ? { kind: 'ready', result: state.result, error: event.error } : state;
  }
}

type BatchFileEntry = GitBatchReviewProps['files'][number];

export async function loadBatchBlobPair(
  props: GitBatchTarget,
  f: Pick<BatchFileEntry, 'path' | 'orig' | 'untracked' | 'binary'>,
  signal: AbortSignal,
  git: GitRepoApi,
): Promise<ReviewPair> {
  if (f.binary || isKnownBinaryPath(f.path, f.orig)) return { kind: 'binary' };
  signal.throwIfAborted();
  const { machine, repo, mode, rev, rev2, parent } = props;
  const { left, right } = await git.readDiff(
    machine,
    { repo, mode, rev, rev2, parent, path: f.path, orig: f.orig, untracked: f.untracked },
    signal,
    MAX_DIFF_BYTES,
  );
  return classifyBlobPair(left, right);
}

async function runPool<T, R>(items: readonly T[], limit: number, fn: (item: T, idx: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i]!, i);
      } catch (error) {
        // Other workers may already be in flight. Don't start additional
        // reads or deletions once the caller has received a failure.
        next = items.length;
        throw error;
      }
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

const batches = repoTasks<BatchState>((s) => s.kind === 'running' || s.kind === 'confirming' || s.kind === 'clearing');

export function BatchReviewButton(props: GitBatchReviewProps) {
  // The changes and the untracked files, shown apart, are both of the working tree.
  const untracked = props.files.length > 0 && props.files.every((f) => f.untracked);
  const key = taskKey(
    props.machine,
    props.repo,
    props.mode,
    props.rev ?? '',
    props.rev2 ?? '',
    String(props.parent ?? ''),
    untracked ? 'untracked' : '',
  );
  const dispatch = (event: BatchEvent) => batches.update(key, (s) => transition(s, event));
  const reviewTask = useAi((s) => s.status?.tasks.review);
  const batch = batches.use(key);
  const running = batch?.kind === 'running';
  const clearing = batch?.kind === 'confirming' || batch?.kind === 'clearing';
  const closeDrawer = () => batches.end(key);
  // A question is the view's: it goes when its comparison is no longer shown.
  const asking = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => () => asking.current?.abort(), [key]);

  const reviewableFiles = props.files.filter((f) => !f.submodule && !f.path.endsWith('/'));
  const ready = reviewTask?.ready ?? false;
  const setup = !running && !ready && fixedInSettings(reviewTask?.reason ?? 'not_configured');
  const disabled = clearing || (!setup && (reviewableFiles.length === 0 || (!running && !ready)));
  const title = running ? t('ai.cancel') : setup ? notReadyTitle('review', reviewTask?.reason) : t('ai.review.batchHint');
  // Why it cannot start now: no model for reviews, or nothing to review.
  const why = clearing
    ? ('running' as const)
    : disabled && !running
      ? { text: !ready ? notReadyTitle('review', reviewTask?.reason) : t('ai.review.batchNone') }
      : undefined;
  const { mode } = props;

  const runBatch = async () => {
    if (running) {
      batches.stop(key);
      dispatch({ type: 'cancel' });
      return;
    }
    if (clearing) return;
    if (setup) return openTaskSettings('review');
    if (disabled) return;
    const target = captureServiceTarget(props.machine, AI_PLUGIN, GitRepoService);
    const permitted = captureWrite();
    if (!target || !permitted()) return;
    const targets = reviewableFiles.slice(0, MAX_BATCH_FILES);
    const signal = batches.start(key, { kind: 'running', done: 0, total: targets.length });
    const current = () => {
      if (signal.aborted) return false;
      if (target.current() && permitted()) return true;
      batches.end(key);
      return false;
    };
    const paths = [...new Set(targets.map((f) => f.path))];
    const lang = locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
    try {
      const git = target.peek() ?? (await target.resolve(signal));
      if (!current()) return;
      if (!git) {
        dispatch({ type: 'failed', error: t('error.plugin_disabled') });
        return;
      }
      const session = { signal, current, git };
      const meta: Record<string, BatchItemMeta> = {};
      const prepared = await runPool(targets, MAX_BLOB_CONCURRENCY, async (f): Promise<ReviewFileInput | undefined> => {
        if (!current()) return undefined;
        const pair = await loadBatchBlobPair(props, f, signal, git);
        if (!current()) return undefined;
        const file = { path: f.path, mode, rev: props.rev, rev2: props.rev2 };
        const item = { orig: f.orig, untracked: f.untracked };
        let out: ReviewFileInput | undefined;
        if (pair.kind !== 'ok') {
          out = { ...file, [pair.kind]: true, hunks: [] };
          meta[itemMetaKey(f.path, 'file', '')] = { ...item, startLine: 1 };
        } else {
          const hunks = await extractReviewHunks({ path: f.path, leftText: pair.left, rightText: pair.right });
          for (const h of hunks) meta[itemMetaKey(f.path, h.hunkId, h.contentHash)] = { ...item, startLine: h.startLine };
          if (hunks.length > 0) out = { ...file, hunks };
        }
        if (current()) dispatch({ type: 'progress' });
        return out;
      });
      const preparedFiles = prepared.filter((x): x is ReviewFileInput => Boolean(x));
      if (!current()) return;
      // Probe cache first in bounded chunks so the live batch sends ONLY cache-missed hunks.
      const probeItems: ReviewItemResult[] = [];
      let source: BatchResult['source'];
      for (const chunk of chunkReviewFiles(preparedFiles)) {
        if (!current()) return;
        const probe = await aiApi.runReview(
          { machine: props.machine, repo: props.repo, language: lang, scope: 'batch', cacheOnly: true, files: chunk },
          signal,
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
        if (!current()) return;
        const res = await aiApi.runReview(
          { machine: props.machine, repo: props.repo, language: lang, scope: 'batch', files: chunk },
          signal,
        );
        liveItems.push(...res.items);
        source = { provider: res.provider, model: res.model, fallback: !!res.fallbackFrom };
      }

      if (!current()) return;
      const cached = await cachedOf(props.machine, props.repo, paths, signal);
      if (!current()) return;
      dispatch({ type: 'ready', result: { session, paths, items: [...cachedItems, ...liveItems], meta, cached, source } });
    } catch (e) {
      if (!current()) return;
      batches.stop(key);
      dispatch({ type: 'failed', error: aiErrorText(e) });
    }
  };

  /** Clears the cached explanations of the batch's files; the results stay shown. */
  const clearCached = async () => {
    if (batch?.kind !== 'ready' || !batch.result.cached) return;
    const { result } = batch;
    const { current, signal } = result.session;
    if (!current()) return;
    const { paths } = result;
    dispatch({ type: 'confirm' });
    const question = new AbortController();
    asking.current = question;
    try {
      // The explanations cost model calls to get back: asked first.
      const ok = await confirmDialog(
        {
          title: t('ai.review.clearBatchTitle'),
          message: t('ai.review.clearBatchBody', { n: result.cached!, files: paths.length }),
          confirm: t('ai.review.clearConfirm'),
          danger: true,
        },
        AbortSignal.any([signal, question.signal]),
      );
      if (!current()) return;
      if (!ok) return dispatch({ type: 'keep' });
      dispatch({ type: 'clear' });
      const removed = await runPool(paths, MAX_CLEAR_CONCURRENCY, async (path) => {
        if (!current()) return 0;
        return (await aiApi.clearCache({ scope: 'file', machine: props.machine, repo: props.repo, path }, signal)).removed;
      });
      if (!current()) return;
      const cached = await cachedOf(props.machine, props.repo, paths, signal);
      if (!current()) return;
      // The cached explanations remain visible as ordinary reviews.
      dispatch({
        type: 'ready',
        result: {
          ...result,
          cached,
          items: result.items.map((it) => (it.status === 'cached' ? { ...it, status: 'ok', createdAt: undefined } : it)),
        },
      });
      useStore.getState().toast(t('ai.review.cacheCleared', { n: removed.reduce((a, b) => a + b, 0) }));
    } catch (e) {
      if (current()) dispatch({ type: 'failed', error: aiErrorText(e) });
    }
  };

  const drawer = (state: BatchState) => {
    const result = 'result' in state ? state.result : undefined;
    const error = 'error' in state ? state.error : undefined;
    // What the batch runs on: its answer's, else the purpose's while it runs.
    const runsOn =
      result?.source ??
      (reviewTask?.provider ? { provider: reviewTask.provider, model: reviewTask.model, fallback: !!reviewTask.fallbackFrom } : undefined);
    const runsOnLabel = runsOn ? sourceLabel(runsOn.provider, runsOn.model, runsOn.fallback) : '';

    return (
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
            {result?.cached !== undefined && (
              <span className="ai-batch-cache small">
                <Tooltip content={t('ai.review.batchCachedHint')}>
                  <span className="ai-batch-cache-count">
                    <Database size={12} />
                    <span>{t('ai.review.batchCached', { n: result.cached })}</span>
                  </span>
                </Tooltip>
                {result.cached > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <Tooltip content={t('ai.review.batchClearHint')} disabledReason={clearing ? 'running' : undefined}>
                      <button
                        type="button"
                        className="link"
                        aria-label={t('ai.review.batchClearHint')}
                        onClick={() => void clearCached()}
                        {...disabledTriggerProps(clearing ? 'running' : undefined)}
                      >
                        {t('ai.review.batchClear')}
                      </button>
                    </Tooltip>
                  </>
                )}
              </span>
            )}
            {state.kind === 'running' && (
              <button type="button" className="btn sm" onClick={() => void runBatch()}>
                <Square size={12} /> {t('ai.cancel')}
              </button>
            )}
            <IconButton icon={X} label={t('ai.close')} onPress={closeDrawer} data-ai-batch-close="" />
          </div>
          <div className="ai-overlay-body" {...selectScope}>
            {state.kind === 'running' && (
              <div className="muted small">{t('ai.review.batchProgress', { done: state.done, total: state.total })}</div>
            )}
            {error && <ErrorState onRetry={() => void runBatch()}>{error}</ErrorState>}
            {state.kind === 'cancelled' && <div className="muted small">{t('ai.cancelled')}</div>}
            {result && !error && result.items.length === 0 && <div className="muted small">{t('ai.review.batchEmpty')}</div>}
            {result?.items.map((it, idx) => {
              const m = result.meta[itemMetaKey(it.path, it.hunkId, it.contentHash)];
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
                        const { current, git } = result.session;
                        if (!current()) return;
                        serviceRegistry.peek(GitAiHooksService)?.requestDiffJump({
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
                        if (current()) void git.openDiff(props.machine, diffView, undefined, { beside: true });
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
  };

  return (
    <>
      <IconButton
        icon={running ? Square : Sparkles}
        label={title}
        disabledReason={why}
        onPress={(e) => {
          e.stopPropagation();
          void runBatch();
        }}
        data-ai-batch-review=""
      />
      <Presence value={batch}>{(state) => <BatchDrawer onClose={closeDrawer}>{drawer(state)}</BatchDrawer>}</Presence>
    </>
  );
}

/** The drawer over the page: a portal whose React parent is the Git panel,
 * its clicks and right clicks kept here (the panel's rows have menus of
 * their own). */
function BatchDrawer({ onClose, children }: { onClose(): void; children: ReactNode }) {
  const document = useWindow()?.document;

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

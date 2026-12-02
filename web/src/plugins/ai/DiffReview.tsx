// Git DiffPane hunk-by-hunk AI review integration:
// - Hydrates cached hunk explanations on open/update (cacheOnly: true, 0 LLM calls).
// - Renders per-hunk gutter glyphs, clickable Explain/Show/Hide chips, and
//   inline expandable Markdown review cards in Monaco view zones (works in
//   side-by-side and inline diff modes and across hideUnchangedRegions toggles).
// - Hunks come from the editor's two models through the same algorithm as
//   batch review (hunks.ts) and are matched strictly by (hunkId, contentHash)
//   against the active snapshot, dropping stale annotations on diff update/edit.
// - Shows the file's cached explanations: the toolbar's "Cached n" (the hub's
//   entries for the file, which it clears) and each card's "Cached · age"
//   badge; every card names the provider and model that wrote it. "Review
//   File" sends ONLY cache misses.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, Database, RefreshCw, Sparkles, Square, X } from 'lucide-react';
import type * as MonacoNs from 'monaco-editor';
import { locale, t } from '../../i18n';
import { Markdown } from '../../markdown/Markdown';
import { selectScope } from '../../selectionScope';
import { useStore } from '../../state/store';
import { consumeDiffJump, useGitAiHooks, type GitDiffReviewContext } from '../git/aiHooks';
import { AiError, aiApi, aiErrorText, fixedInSettings, notReadyTitle, openTaskSettings, sourceLabel, type ReviewItemResult } from './api';
import { chunkReviewFiles, extractReviewHunks, hunkKey, type ReviewHunk } from './hunks';
import { useAi } from './state';

interface FileReviewStore {
  /** Keyed strictly by hunkKey(hunkId, contentHash). */
  items: Record<string, ReviewItemResult>;
  loadingKeys: Set<string>;
  fileBusy: boolean;
  error?: string;
}

const emptyStore = (): FileReviewStore => ({
  items: {},
  loadingKeys: new Set(),
  fileBusy: false,
  error: undefined,
});

const fileKey = (c: GitDiffReviewContext) =>
  `${c.machine}\0${c.pane ?? ''}\0${c.repo}\0${c.path}\0${c.mode}\0${c.rev ?? ''}\0${c.rev2 ?? ''}\0${c.parent ?? ''}`;

/** Shared controller map per mounted DiffPane key so toolbar and overlay stay in sync. */
interface ReviewBus {
  reviewFile: () => void;
  clearFile: () => void;
  cancel: () => void;
  fileBusy: boolean;
  /** The file's cached explanations on the hub (what clearFile removes). */
  cacheCount: number;
  hunkCount: number;
}

const buses = new Map<string, ReviewBus>();
const listeners = new Set<() => void>();
const notifyBuses = () => {
  for (const fn of listeners) fn();
};

function useBus(key: string): ReviewBus | undefined {
  const [, bump] = useState(0);
  useEffect(() => {
    const fn = () => bump((n) => n + 1);
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, []);
  return buses.get(key);
}

const AGE_UNITS: Array<[Intl.RelativeTimeFormatUnit, number]> = [
  ['week', 7 * 86_400_000],
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
  ['second', 1000],
];

/** How long ago a time (ms since the epoch) was, in the locale's words ("3 hours ago"). */
export function relativeAge(at: number, now = Date.now(), loc = locale): string {
  const ms = Math.min(0, at - now);
  const [unit, size] = AGE_UNITS.find(([, s]) => -ms >= s) ?? AGE_UNITS[AGE_UNITS.length - 1]!;
  try {
    return new Intl.RelativeTimeFormat(loc, { numeric: 'auto' }).format(Math.round(ms / size), unit);
  } catch {
    return new Date(at).toLocaleString();
  }
}

/** A cached item's badge ("Cached · 3 hours ago"); undefined for others. */
export function cachedBadge(item: ReviewItemResult, now = Date.now()): { label: string; title?: string } | undefined {
  if (item.status !== 'cached') return undefined;
  if (!item.createdAt) return { label: t('ai.review.cached') };
  return {
    label: t('ai.review.cachedAge', { age: relativeAge(item.createdAt, now) }),
    title: t('ai.review.cachedAt', { date: new Date(item.createdAt).toLocaleString(locale) }),
  };
}

/** Which provider and model wrote an explanation ("OpenAI · gpt-4.1-mini"),
 * for every item with one (computed, joined or cached); undefined for others. */
export function reviewSource(item: ReviewItemResult): string | undefined {
  if (!item.summary) return undefined;
  return sourceLabel(item.provider, item.model) || undefined;
}

/** The provider and model of an explanation, beside its badge. */
export function ReviewSource({ item }: { item: ReviewItemResult }) {
  const source = reviewSource(item);
  if (!source) return null;
  return (
    <span className="ai-review-source muted ellipsis" title={t('ai.generatedBy', { source })}>
      {source}
    </span>
  );
}

/** Toolbar buttons mounted inside DiffPane's `.git-diff-bar`. */
export function DiffToolbarReview({ ctx }: { ctx: GitDiffReviewContext }) {
  const viewOnly = useStore((s) => s.viewOnly);
  const reviewTask = useAi((s) => s.status?.tasks.review);
  const bus = useBus(fileKey(ctx));

  if (ctx.binary || ctx.tooLarge) {
    return (
      <span className="muted small ai-diff-unavail" title={t(ctx.binary ? 'ai.review.unavailableBinary' : 'ai.review.unavailableLarge')}>
        {t('ai.review.unavailable')}
      </span>
    );
  }
  if (!ctx.ready) return null;

  const ready = reviewTask?.ready ?? false;
  const busy = bus?.fileBusy ?? false;
  const setup = !busy && !ready && fixedInSettings(reviewTask?.reason ?? 'not_configured');
  const disabled = !setup && (!bus || bus.hunkCount === 0 || (!busy && !ready));
  const title = busy ? t('ai.cancel') : !ready ? notReadyTitle('review', reviewTask?.reason) : t('ai.review.fileHint');
  const cached = bus?.cacheCount ?? 0;
  const cacheTitle =
    cached === 0 ? t('ai.review.cacheNone') : t(viewOnly ? 'ai.review.cacheCountViewHint' : 'ai.review.cacheCountHint', { n: cached });

  return (
    <>
      <button
        type="button"
        className={`btn sm ai-diff-review-btn${busy ? ' is-loading' : ''}`}
        disabled={disabled && !busy}
        title={title}
        aria-label={title}
        onClick={() => (setup ? openTaskSettings('review') : busy ? bus?.cancel() : bus?.reviewFile())}
      >
        {busy ? <Square size={11} /> : <Sparkles size={12} />}
        <span>{t(busy ? 'ai.cancel' : 'ai.review.file')}</span>
      </button>
      {bus && (
        <button
          type="button"
          className={`btn sm ai-review-cache-btn${cached > 0 ? ' has-cache' : ''}`}
          disabled={cached === 0 || viewOnly}
          title={cacheTitle}
          aria-label={cacheTitle}
          onClick={() => bus.clearFile()}
        >
          <Database size={12} />
          <span>{t('ai.review.cacheCount', { n: cached })}</span>
          {cached > 0 && !viewOnly && <X size={11} className="ai-review-cache-x" />}
        </button>
      )}
    </>
  );
}

interface ReviewCardProps {
  hunk: ReviewHunk;
  item: ReviewItemResult;
  viewOnly: boolean;
  copied: boolean;
  inline: boolean;
  cardRef?: (el: HTMLDivElement | null) => void;
  onJump: () => void;
  onCopy: () => void;
  onRegenerate: () => void;
  onClose: () => void;
}

function ReviewCard({ hunk, item, viewOnly, copied, inline, cardRef, onJump, onCopy, onRegenerate, onClose }: ReviewCardProps) {
  const badge = cachedBadge(item);
  return (
    <div
      ref={cardRef}
      className={inline ? 'ai-viewzone-card' : 'ai-review-card'}
      data-hunk-key={hunkKey(hunk.hunkId, hunk.contentHash)}
      {...selectScope}
    >
      <div className="ai-review-card-head small">
        <button type="button" className="link" onClick={onJump}>
          @@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@
        </button>
        {badge && (
          <span className="ai-badge ok ai-review-cached" title={badge.title}>
            {badge.label}
          </span>
        )}
        <ReviewSource item={item} />
        <span className="spacer" />
        <button type="button" className="icon" title={t(copied ? 'ai.copied' : 'ai.copy')} aria-label={t('ai.copy')} onClick={onCopy}>
          {copied ? <Check size={12} /> : <Copy size={12} />}
        </button>
        {!viewOnly && (
          <button
            type="button"
            className="icon"
            title={t('ai.review.regenerateHunk')}
            aria-label={t('ai.review.regenerateHunk')}
            onClick={onRegenerate}
          >
            <RefreshCw size={12} />
          </button>
        )}
        <button type="button" className="icon" title={t('ai.close')} aria-label={t('ai.close')} onClick={onClose}>
          <X size={12} />
        </button>
      </div>
      {item.summary && (
        <div className="ai-review-card-body small">
          <Markdown text={item.summary} variant="compact" className="ai-review-md" />
        </div>
      )}
    </div>
  );
}

/** A view zone's bounds: the card scrolls inside beyond the maximum. */
export const ZONE_MIN_PX = 72;
export const ZONE_MAX_PX = 320;
/** `.ai-viewzone-host`'s vertical and horizontal padding around its card (ai.css). */
const ZONE_PAD_PX = 10;
const ZONE_HPAD_PX = 20;

const clampZone = (px: number) => Math.min(ZONE_MAX_PX, Math.max(ZONE_MIN_PX, Math.round(px)));

/** A first guess of a card's zone height from its text, until the card is measured. */
export function estimateZoneHeight(summary: string | undefined): number {
  const lines = Math.ceil((summary?.length ?? 80) / 72) + 1;
  return clampZone(lines * 19 + 44);
}

/** Whether a wheel over `target` scrolls an element between it and `root`
 * (the card, a code block): then the editor must not take it. */
export function canScrollWithin(target: Element | null, root: Element, dx: number, dy: number): boolean {
  for (let el: Element | null = target; el; el = el.parentElement) {
    if (el instanceof HTMLElement) {
      const st = getComputedStyle(el);
      if (dy !== 0 && /auto|scroll/.test(st.overflowY) && el.scrollHeight > el.clientHeight + 1) {
        if (dy > 0 ? el.scrollTop + el.clientHeight < el.scrollHeight - 1 : el.scrollTop > 0) return true;
      }
      if (dx !== 0 && /auto|scroll/.test(st.overflowX) && el.scrollWidth > el.clientWidth + 1) {
        if (dx > 0 ? el.scrollLeft + el.clientWidth < el.scrollWidth - 1 : el.scrollLeft > 0) return true;
      }
    }
    if (el === root) break;
  }
  return false;
}

/** What ReviewZones needs of the modified editor. */
export interface ZoneEditor {
  changeViewZones(cb: (acc: MonacoNs.editor.IViewZoneChangeAccessor) => void): void;
}

export interface ZoneEntry {
  key: string;
  /** The modified editor's line the card follows. */
  afterLine: number;
  /** Height until the card is measured (px). */
  estimate: number;
}

interface Zone {
  id: string;
  spec: MonacoNs.editor.IViewZone;
  domNode: HTMLDivElement;
  card?: HTMLElement;
  offWheel?: () => void;
}

/** The review cards' view zones in one editor, keyed by hunk key: sync adds,
 * moves and removes only what changed, so open cards neither jump nor
 * flicker when another opens or the diff updates. A zone is as high as its
 * card (observed: Markdown that renders late, a narrower editor), within
 * ZONE_MIN_PX..ZONE_MAX_PX, and `heights` keeps what was measured for a
 * zone shown again. */
export class ReviewZones {
  private readonly zones = new Map<string, Zone>();
  private readonly refs = new Map<string, (el: HTMLElement | null) => void>();
  private readonly observer?: ResizeObserver;
  private cardMax?: string;
  private disposed = false;

  constructor(
    private readonly editor: ZoneEditor,
    private readonly heights: Map<string, number> = new Map(),
  ) {
    if (typeof ResizeObserver !== 'undefined') this.observer = new ResizeObserver((entries) => this.measured(entries));
  }

  /** Gives exactly `entries` a zone; whether zones were added or removed. */
  sync(entries: readonly ZoneEntry[]): boolean {
    if (this.disposed) return false;
    const want = new Map(entries.map((e) => [e.key, e]));
    const removed = [...this.zones.keys()].filter((k) => !want.has(k));
    const added = entries.filter((e) => !this.zones.has(e.key));
    const moved = entries.filter((e) => {
      const z = this.zones.get(e.key);
      return z && z.spec.afterLineNumber !== e.afterLine;
    });
    if (removed.length === 0 && added.length === 0 && moved.length === 0) return false;
    this.editor.changeViewZones((acc) => {
      for (const k of removed) {
        const z = this.zones.get(k)!;
        acc.removeZone(z.id);
        this.release(z);
        this.zones.delete(k);
        this.refs.delete(k);
      }
      for (const e of moved) {
        const z = this.zones.get(e.key)!;
        z.spec.afterLineNumber = e.afterLine;
        acc.layoutZone(z.id);
      }
      for (const e of added) {
        const domNode = document.createElement('div');
        domNode.className = 'ai-viewzone-host';
        domNode.dataset.hunkKey = e.key;
        if (this.cardMax) domNode.style.setProperty('--ai-zone-card-max', this.cardMax);
        const spec: MonacoNs.editor.IViewZone = {
          afterLineNumber: e.afterLine,
          heightInPx: this.heights.get(e.key) ?? clampZone(e.estimate),
          domNode,
          // The editor leaves the card's clicks and text selection to the page.
          suppressMouseDown: false,
        };
        this.zones.set(e.key, { id: acc.addZone(spec), spec, domNode });
      }
    });
    return removed.length > 0 || added.length > 0;
  }

  /** The zones' nodes the cards render into, in the order they were added. */
  nodes(): Array<{ key: string; domNode: HTMLDivElement }> {
    return [...this.zones].map(([key, z]) => ({ key, domNode: z.domNode }));
  }

  /** The zone's height (px), as last laid out. */
  height(key: string): number | undefined {
    return this.zones.get(key)?.spec.heightInPx;
  }

  /** A stable ref callback for the card rendered in a zone. */
  cardRef(key: string): (el: HTMLElement | null) => void {
    let ref = this.refs.get(key);
    if (!ref) {
      ref = (el) => this.attach(key, el);
      this.refs.set(key, ref);
    }
    return ref;
  }

  /** The editor's visible content width (px): Monaco makes zones as wide as
   * its longest line, the cards wrap within what is seen. */
  setWidth(px: number): void {
    const max = `${Math.max(160, Math.floor(px) - ZONE_HPAD_PX)}px`;
    if (this.disposed || max === this.cardMax) return;
    this.cardMax = max;
    for (const z of this.zones.values()) z.domNode.style.setProperty('--ai-zone-card-max', max);
  }

  /** Lays every zone out again (the diff's inline/fold options changed). */
  relayout(): void {
    if (this.disposed || this.zones.size === 0) return;
    this.editor.changeViewZones((acc) => {
      for (const z of this.zones.values()) acc.layoutZone(z.id);
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.observer?.disconnect();
    const all = [...this.zones.values()];
    this.zones.clear();
    this.refs.clear();
    for (const z of all) this.release(z);
    if (all.length > 0) {
      this.editor.changeViewZones((acc) => {
        for (const z of all) acc.removeZone(z.id);
      });
    }
  }

  private attach(key: string, el: HTMLElement | null): void {
    const z = this.zones.get(key);
    if (!z || z.card === el) return;
    if (z.card) this.release(z);
    if (!el || this.disposed) return;
    z.card = el;
    this.observer?.observe(el);
    const onWheel = (e: WheelEvent) => {
      if (canScrollWithin(e.target as Element | null, el, e.deltaX, e.deltaY)) e.stopPropagation();
    };
    el.addEventListener('wheel', onWheel, { passive: true });
    z.offWheel = () => el.removeEventListener('wheel', onWheel);
    this.layout([z]);
  }

  private release(z: Zone): void {
    if (z.card) this.observer?.unobserve(z.card);
    z.offWheel?.();
    z.card = undefined;
    z.offWheel = undefined;
  }

  private measured(entries: readonly ResizeObserverEntry[]): void {
    const targets = new Set(entries.map((e) => e.target));
    this.layout([...this.zones.values()].filter((z) => z.card && targets.has(z.card)));
  }

  /** Fits the zones to their cards' heights. */
  private layout(list: readonly Zone[]): void {
    if (this.disposed) return;
    const changed: Zone[] = [];
    for (const z of list) {
      const h = z.card?.offsetHeight ?? 0;
      // Not laid out (a folded region, not yet shown): keep the height.
      if (h <= 0) continue;
      const px = clampZone(h + ZONE_PAD_PX);
      const key = z.domNode.dataset.hunkKey!;
      this.heights.set(key, px);
      if (z.spec.heightInPx === px) continue;
      z.spec.heightInPx = px;
      changed.push(z);
    }
    if (changed.length === 0) return;
    this.editor.changeViewZones((acc) => {
      for (const z of changed) acc.layoutZone(z.id);
    });
  }
}

/** Overlay + Monaco inline hunk controls/zones mounted beside DiffPane's editor. */
export function DiffHunkOverlay({ ctx }: { ctx: GitDiffReviewContext }) {
  const viewOnly = useStore((s) => s.viewOnly);
  const reviewTask = useAi((s) => s.status?.tasks.review);
  const pendingJump = useGitAiHooks((s) => s.pendingJump);
  const key = fileKey(ctx);
  const lang = locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';

  const [hunks, setHunks] = useState<ReviewHunk[]>([]);
  const [state, setState] = useState<FileReviewStore>(emptyStore);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [copiedKey, setCopiedKey] = useState<string>();
  // The hub's cached explanations of this file (undefined: not known), read
  // again after each review and clear (cacheTick).
  const [cacheCount, setCacheCount] = useState<number>();
  const [cacheTick, setCacheTick] = useState(0);
  const refreshCacheCount = useCallback(() => setCacheTick((n) => n + 1), []);

  const abortsRef = useRef<Set<AbortController>>(new Set());
  const keyRef = useRef(key);
  keyRef.current = key;
  const hunksRef = useRef<ReviewHunk[]>([]);
  hunksRef.current = hunks;
  const stateRef = useRef<FileReviewStore>(state);
  stateRef.current = state;
  // Measured zone heights by hunk key, kept across re-renders and zone re-creation.
  const zoneHeights = useRef(new Map<string, number>());

  const abortAll = useCallback(() => {
    for (const ac of abortsRef.current) ac.abort();
    abortsRef.current.clear();
  }, []);

  // Reset per-file state & abort in-flight reviews whenever the reused DiffPane switches files/modes.
  useEffect(() => {
    abortAll();
    setHunks([]);
    setState(emptyStore());
    setExpanded(new Set());
    setCopiedKey(undefined);
    setCacheCount(undefined);
    zoneHeights.current.clear();
    return () => {
      abortAll();
    };
  }, [key, abortAll]);

  // Extract hunks from the editor's two models (what it shows, unsaved edits
  // included) whenever the diff updates: the same algorithm as batch review.
  useEffect(() => {
    if (!ctx.ready || ctx.binary || ctx.tooLarge || !ctx.editor) {
      setHunks([]);
      return;
    }
    let cancelled = false;
    const origVal = ctx.editor.getOriginalEditor().getModel()?.getValue() ?? ctx.leftText;
    const modVal = ctx.editor.getModifiedEditor().getModel()?.getValue() ?? ctx.rightText;
    void extractReviewHunks({ path: ctx.path, leftText: origVal, rightText: modVal }).then((list) => {
      if (cancelled) return;
      setHunks(list);
      // Drop any cached/expanded entries whose (hunkId, contentHash) no longer matches current snapshot.
      const valid = new Set(list.map((h) => hunkKey(h.hunkId, h.contentHash)));
      setState((prev) => {
        const nextItems: Record<string, ReviewItemResult> = {};
        let dropped = false;
        for (const [k, item] of Object.entries(prev.items)) {
          if (valid.has(k)) nextItems[k] = item;
          else dropped = true;
        }
        return dropped ? { ...prev, items: nextItems } : prev;
      });
      setExpanded((prev) => {
        let changed = false;
        const next = new Set<string>();
        for (const k of prev) {
          if (valid.has(k)) next.add(k);
          else changed = true;
        }
        return changed ? next : prev;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [ctx.ready, ctx.binary, ctx.tooLarge, ctx.editor, ctx.path, ctx.leftText, ctx.rightText, ctx.diffVersion]);

  // The hunk set's identity: a diff update that keeps every hunk asks nothing again.
  const hunkSig = useMemo(() => hunks.map((h) => hunkKey(h.hunkId, h.contentHash)).join('\n'), [hunks]);

  // Auto-hydrate cached explanations for current hunks (cacheOnly: true -> 0 LLM calls),
  // chunked within Hub protocol limits so large files (>64 hunks or >384 KiB) restore cleanly.
  useEffect(() => {
    if (!ctx.ready || !hunkSig || reviewTask?.reason === 'not_configured') return;
    const eligible = hunksRef.current.filter((h) => !h.tooLarge);
    if (eligible.length === 0) return;
    const reqKey = key;
    const ac = new AbortController();
    const chunks = chunkReviewFiles([{ path: ctx.path, mode: ctx.mode, rev: ctx.rev, rev2: ctx.rev2, hunks: eligible }]);
    void (async () => {
      try {
        const allItems: ReviewItemResult[] = [];
        for (const chunk of chunks) {
          if (ac.signal.aborted || keyRef.current !== reqKey) return;
          const res = await aiApi.runReview(
            {
              machine: ctx.machine,
              repo: ctx.repo,
              language: lang,
              scope: 'file',
              cacheOnly: true,
              files: chunk,
            },
            ac.signal,
          );
          allItems.push(...res.items);
        }
        if (ac.signal.aborted || keyRef.current !== reqKey) return;
        const valid = new Set(hunksRef.current.map((h) => hunkKey(h.hunkId, h.contentHash)));
        const hits: Record<string, ReviewItemResult> = {};
        const openKeys: string[] = [];
        for (const it of allItems) {
          const hk = hunkKey(it.hunkId, it.contentHash);
          if (it.status === 'cached' && it.summary && valid.has(hk) && !stateRef.current.items[hk]?.summary) {
            hits[hk] = it;
            openKeys.push(hk);
          }
        }
        if (openKeys.length > 0) {
          setState((prev) => ({ ...prev, items: { ...prev.items, ...hits } }));
          setExpanded((prev) => {
            const next = new Set(prev);
            for (const k of openKeys) next.add(k);
            return next;
          });
        }
      } catch (e) {
        if (ac.signal.aborted || keyRef.current !== reqKey) return;
        if (e instanceof AiError && (e.code === 'not_configured' || e.code === 'not_implemented' || e.code === 'plugin_disabled')) return;
        setState((prev) => ({ ...prev, error: aiErrorText(e) }));
      }
    })();
    return () => ac.abort();
  }, [
    key,
    ctx.ready,
    ctx.machine,
    ctx.repo,
    ctx.path,
    ctx.mode,
    ctx.rev,
    ctx.rev2,
    hunkSig,
    lang,
    reviewTask?.provider,
    reviewTask?.model,
    reviewTask?.reason,
  ]);

  // The hub's count of this file's cached explanations (every language, model and earlier version).
  useEffect(() => {
    if (!ctx.ready || ctx.binary || ctx.tooLarge) return;
    const reqKey = key;
    const ac = new AbortController();
    aiApi
      .cacheFiles(ctx.machine, ctx.repo, [ctx.path], ac.signal)
      .then((res) => {
        if (ac.signal.aborted || keyRef.current !== reqKey) return;
        setCacheCount(res.files.find((f) => f.path === ctx.path)?.entries ?? 0);
      })
      .catch(() => {
        if (!ac.signal.aborted && keyRef.current === reqKey) setCacheCount(undefined);
      });
    return () => ac.abort();
  }, [key, ctx.ready, ctx.binary, ctx.tooLarge, ctx.machine, ctx.repo, ctx.path, cacheTick]);

  // Jump to a clicked hunk opened from BatchReview and expand it if cached.
  useEffect(() => {
    if (!ctx.ready || !ctx.editor || hunks.length === 0) return;
    const jump = consumeDiffJump({
      machine: ctx.machine,
      repo: ctx.repo,
      path: ctx.path,
      mode: ctx.mode,
      rev: ctx.rev,
      rev2: ctx.rev2,
    });
    if (!jump) return;
    const mod = ctx.editor.getModifiedEditor();
    mod?.revealLineInCenter?.(jump.startLine);
    const targetHunk =
      (jump.hunkId && jump.contentHash ? hunks.find((h) => h.hunkId === jump.hunkId && h.contentHash === jump.contentHash) : undefined) ??
      hunks.find((h) => h.startLine === jump.startLine);
    if (targetHunk) {
      const hk = hunkKey(targetHunk.hunkId, targetHunk.contentHash);
      setExpanded((prev) => new Set([...prev, hk]));
    }
  }, [ctx.ready, ctx.editor, ctx.machine, ctx.repo, ctx.path, ctx.mode, ctx.rev, ctx.rev2, hunks, pendingJump]);

  const runForHunks = useCallback(
    async (targets: ReviewHunk[], scope: 'hunk' | 'file') => {
      if (targets.length === 0) return;
      const reqKey = keyRef.current;
      const ac = new AbortController();
      abortsRef.current.add(ac);
      const keys = targets.map((h) => hunkKey(h.hunkId, h.contentHash));
      setState((prev) => ({
        ...prev,
        fileBusy: prev.fileBusy || scope === 'file',
        error: undefined,
        loadingKeys: new Set([...prev.loadingKeys, ...keys]),
      }));
      try {
        const chunks = chunkReviewFiles([{ path: ctx.path, mode: ctx.mode, rev: ctx.rev, rev2: ctx.rev2, hunks: targets }]);
        let wroteFresh = false;
        for (const chunk of chunks) {
          if (ac.signal.aborted || keyRef.current !== reqKey) return;
          const res = await aiApi.runReview(
            {
              machine: ctx.machine,
              repo: ctx.repo,
              language: lang,
              scope,
              files: chunk,
            },
            ac.signal,
          );
          if (ac.signal.aborted || keyRef.current !== reqKey) return;
          const currentValid = new Set(hunksRef.current.map((h) => hunkKey(h.hunkId, h.contentHash)));
          const updates: Record<string, ReviewItemResult> = {};
          const openNow: string[] = [];
          for (const it of res.items) {
            const hk = hunkKey(it.hunkId, it.contentHash);
            // Attach strictly to hunks whose (hunkId, contentHash) still matches the active snapshot.
            if (!currentValid.has(hk)) continue;
            updates[hk] = it;
            if (it.summary) openNow.push(hk);
          }
          if (Object.keys(updates).length > 0) {
            setState((prev) => ({ ...prev, items: { ...prev.items, ...updates } }));
          }
          if (openNow.length > 0) {
            setExpanded((prev) => {
              const next = new Set(prev);
              for (const k of openNow) next.add(k);
              return next;
            });
          }
          // A fresh explanation was written to the hub's cache (not a viewer's).
          if (res.items.some((it) => it.status === 'ok')) wroteFresh = true;
        }
        if (wroteFresh) refreshCacheCount();
      } catch (e) {
        if (ac.signal.aborted || keyRef.current !== reqKey) return;
        setState((prev) => ({ ...prev, error: aiErrorText(e) }));
      } finally {
        abortsRef.current.delete(ac);
        if (keyRef.current === reqKey) {
          setState((prev) => {
            const nextLoad = new Set(prev.loadingKeys);
            for (const k of keys) nextLoad.delete(k);
            return {
              ...prev,
              fileBusy: scope === 'file' ? false : prev.fileBusy,
              loadingKeys: nextLoad,
            };
          });
        }
      }
    },
    [ctx.machine, ctx.repo, ctx.path, ctx.mode, ctx.rev, ctx.rev2, lang, refreshCacheCount],
  );

  const clearHunk = useCallback(
    async (hunk: ReviewHunk, regenerate: boolean) => {
      const hk = hunkKey(hunk.hunkId, hunk.contentHash);
      const reqKey = keyRef.current;
      if (!viewOnly) {
        try {
          await aiApi.clearCache({ scope: 'hunk', machine: ctx.machine, repo: ctx.repo, path: ctx.path, hunkDigest: hunk.contentHash });
          refreshCacheCount();
        } catch (e) {
          if (keyRef.current === reqKey) setState((prev) => ({ ...prev, error: aiErrorText(e) }));
          return;
        }
      }
      setState((prev) => {
        const nextItems = { ...prev.items };
        delete nextItems[hk];
        return { ...prev, items: nextItems };
      });
      if (regenerate) void runForHunks([hunk], 'hunk');
    },
    [ctx.machine, ctx.repo, ctx.path, viewOnly, runForHunks, refreshCacheCount],
  );

  const reviewFile = useCallback(() => {
    const eligible = hunksRef.current.filter((h) => !h.tooLarge);
    if (eligible.length === 0) return;
    // Batch-review sends ONLY cache-missed eligible hunks.
    const missed = eligible.filter((h) => !stateRef.current.items[hunkKey(h.hunkId, h.contentHash)]?.summary);
    if (missed.length === 0) {
      // All hunks are already cached: expand them so the action gives immediate feedback.
      setExpanded((prev) => {
        const next = new Set(prev);
        for (const h of eligible) next.add(hunkKey(h.hunkId, h.contentHash));
        return next;
      });
      return;
    }
    void runForHunks(missed, 'file');
  }, [runForHunks]);

  const clearFile = useCallback(() => {
    if (viewOnly) return;
    const reqKey = keyRef.current;
    void aiApi
      .clearCache({ scope: 'file', machine: ctx.machine, repo: ctx.repo, path: ctx.path })
      .then((res) => {
        if (keyRef.current !== reqKey) return;
        setState((prev) => ({ ...prev, items: {}, error: undefined }));
        setExpanded(new Set());
        setCacheCount(0);
        refreshCacheCount();
        useStore.getState().toast(t('ai.review.cacheCleared', { n: res.removed }));
      })
      .catch((e) => setState((prev) => ({ ...prev, error: aiErrorText(e) })));
  }, [ctx.machine, ctx.repo, ctx.path, viewOnly, refreshCacheCount]);

  const cancel = useCallback(() => {
    abortAll();
    setState((prev) => ({ ...prev, fileBusy: false, loadingKeys: new Set() }));
  }, [abortAll]);

  // The file's cached explanations: the hub's count, at least those shown
  // here as stored (until the count is read again after a review).
  const storedHere = useMemo(
    () => Object.values(state.items).filter((it) => it.summary && (it.status === 'cached' || (!viewOnly && it.status === 'ok'))).length,
    [state.items, viewOnly],
  );
  const shownCacheCount = Math.max(cacheCount ?? 0, storedHere);

  // Publish bus handle for toolbar button.
  useEffect(() => {
    buses.set(key, {
      reviewFile,
      clearFile,
      cancel,
      fileBusy: state.fileBusy,
      cacheCount: shownCacheCount,
      hunkCount: hunks.filter((h) => !h.tooLarge).length,
    });
    notifyBuses();
    return () => {
      buses.delete(key);
      notifyBuses();
    };
  }, [key, reviewFile, clearFile, cancel, state.fileBusy, shownCacheCount, hunks]);

  const triggerHunkAction = useCallback(
    (h: ReviewHunk) => {
      const hk = hunkKey(h.hunkId, h.contentHash);
      if (h.tooLarge || stateRef.current.loadingKeys.has(hk)) return;
      const item = stateRef.current.items[hk];
      if (item?.summary) {
        setExpanded((prev) => {
          const next = new Set(prev);
          if (next.has(hk)) next.delete(hk);
          else next.add(hk);
          return next;
        });
      } else if (reviewTask?.ready) {
        void runForHunks([h], 'hunk');
      }
    },
    [reviewTask?.ready, runForHunks],
  );

  // Attach per-hunk gutter glyphs (createDecorationsCollection) and content widget chips.
  // Re-runs when inline/fold diff options toggle so placements stay accurate.
  useEffect(() => {
    const mod = ctx.editor?.getModifiedEditor();
    const monaco = ctx.monaco;
    if (!mod || !monaco || !ctx.ready || hunks.length === 0) return;

    const glyphs =
      typeof mod.createDecorationsCollection === 'function'
        ? mod.createDecorationsCollection(
            hunks.map((h) => {
              const hk = hunkKey(h.hunkId, h.contentHash);
              const item = state.items[hk];
              const cls = h.tooLarge ? 'ai-hunk-glyph is-unavail' : item?.summary ? 'ai-hunk-glyph has-summary' : 'ai-hunk-glyph';
              return {
                range: new monaco.Range(h.startLine, 1, h.startLine, 1),
                options: {
                  isWholeLine: false,
                  glyphMarginClassName: cls,
                  glyphMarginHoverMessage: {
                    value: h.tooLarge
                      ? t('ai.review.unavailableLarge')
                      : item?.summary
                        ? t(expanded.has(hk) ? 'ai.review.hideHunk' : 'ai.review.showHunk')
                        : t('ai.review.explainHunk'),
                  },
                },
              };
            }),
          )
        : undefined;

    const mouseSub =
      typeof mod.onMouseDown === 'function'
        ? mod.onMouseDown((e) => {
            if (e.target.type !== monaco.editor.MouseTargetType?.GUTTER_GLYPH_MARGIN) return;
            const line = e.target.position?.lineNumber;
            if (!line) return;
            const found = hunks.find((h) => h.startLine === line);
            if (found) triggerHunkAction(found);
          })
        : undefined;

    const widgets: MonacoNs.editor.IContentWidget[] = [];
    if (typeof mod.addContentWidget === 'function') {
      for (const h of hunks) {
        const hk = hunkKey(h.hunkId, h.contentHash);
        const item = state.items[hk];
        const loading = state.loadingKeys.has(hk);
        const isOpen = expanded.has(hk);
        const node = document.createElement('button');
        node.type = 'button';
        node.className = `ai-hunk-chip${item?.summary ? ' has-summary' : ''}${loading ? ' is-loading' : ''}${h.tooLarge ? ' is-unavail' : ''}`;
        node.textContent = h.tooLarge
          ? t('ai.review.unavailable')
          : loading
            ? t('ai.running')
            : item?.summary
              ? isOpen
                ? t('ai.review.hideHunk')
                : t('ai.review.showHunk')
              : t('ai.review.explainHunk');
        node.disabled = h.tooLarge || (!item?.summary && !loading && !(reviewTask?.ready ?? false));
        node.onclick = (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          triggerHunkAction(h);
        };

        const widget: MonacoNs.editor.IContentWidget = {
          getId: () => `ai.hunk.${h.hunkId}`,
          getDomNode: () => node,
          getPosition: () => ({
            position: { lineNumber: h.startLine, column: 1 },
            preference: [monaco.editor.ContentWidgetPositionPreference.ABOVE, monaco.editor.ContentWidgetPositionPreference.EXACT],
          }),
        };
        mod.addContentWidget(widget);
        widgets.push(widget);
      }
    }

    return () => {
      glyphs?.clear();
      mouseSub?.dispose();
      for (const w of widgets) mod.removeContentWidget(w);
    };
  }, [
    ctx.editor,
    ctx.monaco,
    ctx.ready,
    ctx.inline,
    ctx.fold,
    hunks,
    state.items,
    state.loadingKeys,
    expanded,
    reviewTask?.ready,
    triggerHunkAction,
  ]);

  const openItems = useMemo(
    () =>
      hunks
        .filter((h) => {
          const hk = hunkKey(h.hunkId, h.contentHash);
          return expanded.has(hk) && Boolean(state.items[hk]?.summary);
        })
        .map((h) => {
          const hk = hunkKey(h.hunkId, h.contentHash);
          return { key: hk, hunk: h, item: state.items[hk]! };
        }),
    [hunks, expanded, state.items],
  );

  const modEditor = ctx.editor?.getModifiedEditor?.();
  const supportsViewZones = typeof modEditor?.changeViewZones === 'function';

  // The cards' view zones, one manager per modified editor and file.
  const [zones, setZones] = useState<ReviewZones>();
  const [zoneNodes, setZoneNodes] = useState<Array<{ key: string; domNode: HTMLDivElement }>>([]);
  useEffect(() => {
    if (!modEditor || !supportsViewZones || !ctx.ready) return;
    const z = new ReviewZones(modEditor, zoneHeights.current);
    setZones(z);
    return () => {
      z.dispose();
      setZones(undefined);
      setZoneNodes([]);
    };
  }, [modEditor, supportsViewZones, ctx.ready, key]);

  // Only what changed: opened cards get a zone, closed ones lose theirs, moved ones follow their hunk.
  useEffect(() => {
    if (!zones) return;
    const entries = openItems.map((o) => ({ key: o.key, afterLine: o.hunk.anchorLine, estimate: estimateZoneHeight(o.item.summary) }));
    if (zones.sync(entries)) setZoneNodes(zones.nodes());
  }, [zones, openItems]);

  // The diff's inline/fold options move lines: the zones are laid out again (kept, not re-created).
  useEffect(() => {
    zones?.relayout();
  }, [zones, ctx.inline, ctx.fold]);

  // Cards wrap within the editor's visible width, followed as the editor resizes.
  useEffect(() => {
    if (!zones || !modEditor || typeof modEditor.getLayoutInfo !== 'function') return;
    const fit = () => {
      const info = modEditor.getLayoutInfo();
      zones.setWidth(info.contentWidth - info.verticalScrollbarWidth);
    };
    fit();
    const sub = typeof modEditor.onDidLayoutChange === 'function' ? modEditor.onDidLayoutChange(fit) : undefined;
    return () => sub?.dispose();
  }, [zones, modEditor]);

  const renderCard = (hk: string, hunk: ReviewHunk, item: ReviewItemResult, inlineCard: boolean) => (
    <ReviewCard
      key={hk}
      hunk={hunk}
      item={item}
      viewOnly={viewOnly}
      copied={copiedKey === hk}
      inline={inlineCard}
      cardRef={inlineCard ? zones?.cardRef(hk) : undefined}
      onJump={() => ctx.editor?.getModifiedEditor().revealLineInCenter(hunk.startLine)}
      onCopy={() => {
        if (!item.summary) return;
        void navigator.clipboard?.writeText(item.summary).then(() => {
          setCopiedKey(hk);
          setTimeout(() => setCopiedKey(undefined), 1500);
        });
      }}
      onRegenerate={() => void clearHunk(hunk, true)}
      onClose={() =>
        setExpanded((prev) => {
          const next = new Set(prev);
          next.delete(hk);
          return next;
        })
      }
    />
  );

  const openByKey = new Map(openItems.map((o) => [o.key, o]));
  const showFallbackTray = !supportsViewZones && openItems.length > 0;

  return (
    <>
      {zones &&
        zoneNodes.map((z) => {
          const o = openByKey.get(z.key);
          return o ? createPortal(renderCard(z.key, o.hunk, o.item, true), z.domNode, z.key) : null;
        })}
      {(state.error || showFallbackTray) && (
        <div className="ai-diff-review-tray" role="region" aria-label={t('ai.review.trayTitle')}>
          {state.error && (
            <div className="ai-commit-banner is-error small" role="alert">
              <span>{state.error}</span>
              <button
                type="button"
                className="icon"
                aria-label={t('ai.close')}
                onClick={() => setState((p) => ({ ...p, error: undefined }))}
              >
                <X size={12} />
              </button>
            </div>
          )}
          {showFallbackTray && openItems.map(({ key: hk, hunk, item }) => renderCard(hk, hunk, item, false))}
        </div>
      )}
    </>
  );
}

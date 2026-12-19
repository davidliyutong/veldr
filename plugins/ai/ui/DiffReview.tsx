import { isHtmlElement, commandWindow } from '@workspace/ui/window';
// @state assistant-review-pane | Pane and comparison | editor change or unmount | derive hunks from both editor buffers | release zones, probes, toolbar and unanswered confirmations | Mounted diff viewer
// @state-input assistant-diff-reviews | All panes of one comparison share cards and cache invalidation
// @state-input assistant-status | Recheck available review actions and probe after hub cache changes
// @state-input write-context | Retire unanswered cache confirmations on access changes
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import { createPortal } from 'react-dom';
import { Database, RefreshCw, Sparkles, Square, X } from 'lucide-react';
import type { MonacoNs } from '@host/editor';
import { confirmDialog } from '@workspace/ui/dialogState';
import { locale, t } from '@host/i18n';
import { Markdown } from '@workspace/session-views/markdown/Markdown';
import { selectScope } from '@workspace/session-views/selectionScope';
import { captureWrite } from '@host/writeContext';
import { useStore } from '@host/windowState';
import { MAX_DIFF_BYTES } from '@workspace/text/diff';
import { GitAiHooksService, useService, useServiceValue, type GitDiffReviewContext } from '@host/services';
import { AiError, aiApi, aiErrorText, fixedInSettings, notReadyTitle, openTaskSettings, sourceLabel, type ReviewItemResult } from './api';
import { chunkReviewFiles, classifyReviewTexts, extractReviewHunks, hunkKey, type ReviewHunk } from './hunks';
import { useAi } from './state';
import { Badge } from '@workspace/ui/Badge';
import { CopyButton } from '@workspace/ui/CopyButton';
import { IconButton } from '@workspace/ui/IconButton';
import { Tooltip } from '@workspace/ui/Tooltip';
import { disabledTriggerProps, type DisabledReason } from '@workspace/ui/disabled';
import {
  cancelDiffReview,
  clearDiffCache,
  diffReview,
  reviewKey,
  startReview,
  updateDiffReview,
  useDiffReview,
  watchDiffReview,
} from './diffReviews';

/** A pane's toolbar and overlay: one bus per pane and diff. */
const fileKey = (c: GitDiffReviewContext) => `${c.pane ?? ''}\0${reviewKey(c)}`;

/** Shared controller map per mounted DiffPane key so toolbar and overlay stay in sync. */
interface ReviewBus {
  signal: AbortSignal;
  reviewFile: () => void;
  clearFile: () => void;
  /** The file's cached explanations on the hub (what clearFile removes). */
  cacheCount: number;
  hunkCount: number;
  unavailable?: 'binary' | 'tooLarge';
}

const useToolbars = create<Record<string, ReviewBus>>(() => ({}));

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
  return sourceLabel(item.provider, item.model, item.fallback) || undefined;
}

/** The provider and model of an explanation, beside its badge. */
export function ReviewSource({ item }: { item: ReviewItemResult }) {
  const source = reviewSource(item);
  if (!source) return null;
  return (
    <Tooltip content={t('ai.generatedBy', { source })}>
      <span className="ai-review-source muted ellipsis">{source}</span>
    </Tooltip>
  );
}

/** Toolbar buttons mounted inside DiffPane's `.git-diff-bar`. */
export function DiffToolbarReview({ ctx }: { ctx: GitDiffReviewContext }) {
  const reviewTask = useAi((s) => s.status?.tasks.review);
  const key = fileKey(ctx);
  const bus = useToolbars((rows) => rows[key]);
  const { fileBusy: busy, clearing } = useDiffReview(reviewKey(ctx));

  const unavailable = ctx.binary ? 'binary' : ctx.tooLarge ? 'tooLarge' : bus?.unavailable;
  if (unavailable) {
    return (
      <Tooltip content={t(unavailable === 'binary' ? 'ai.review.unavailableBinary' : 'ai.review.unavailableLarge')}>
        <span className="muted small ai-diff-unavail">{t('ai.review.unavailable')}</span>
      </Tooltip>
    );
  }
  if (!ctx.ready) return null;

  const ready = reviewTask?.ready ?? false;
  const setup = !busy && !ready && fixedInSettings(reviewTask?.reason ?? 'not_configured');
  const title = busy ? t('ai.cancel') : !ready ? notReadyTitle('review', reviewTask?.reason) : t('ai.review.fileHint');
  // Why it cannot act now (a running review can always be cancelled; a
  // purpose not set up opens its settings): the purpose cannot run, the
  // diff is not read yet, or it has no change to explain.
  const why: DisabledReason | undefined = clearing
    ? 'running'
    : setup || busy
      ? undefined
      : !ready
        ? { text: title }
        : !bus
          ? { text: t('ui.loading') }
          : bus.hunkCount === 0
            ? { text: t('ai.review.noChanges') }
            : undefined;
  const cached = bus?.cacheCount ?? 0;
  const cacheTitle = cached === 0 ? t('ai.review.cacheNone') : t('ai.review.cacheCountHint', { n: cached });
  const cacheWhy: DisabledReason | undefined = clearing ? 'running' : cached === 0 ? { text: cacheTitle } : undefined;

  return (
    <>
      <Tooltip content={why ? undefined : title} disabledReason={why}>
        <button
          type="button"
          className={`btn sm ai-diff-review-btn${busy ? ' is-loading' : ''}`}
          aria-label={title}
          onClick={() => (setup ? openTaskSettings('review') : busy ? cancelDiffReview(reviewKey(ctx)) : bus?.reviewFile())}
          {...disabledTriggerProps(why)}
        >
          {busy ? <Square size={11} /> : <Sparkles size={12} />}
          <span>{t(busy ? 'ai.cancel' : 'ai.review.file')}</span>
        </button>
      </Tooltip>
      {bus && (
        <Tooltip content={cached === 0 ? undefined : cacheTitle} disabledReason={cacheWhy}>
          <button
            type="button"
            className={`btn sm ai-review-cache-btn${cached > 0 ? ' has-cache' : ''}`}
            aria-label={cacheTitle}
            {...disabledTriggerProps(cacheWhy)}
            onClick={() => {
              const permitted = captureWrite();
              if (!permitted() || !cached || bus.signal.aborted) return;
              void confirmDialog(
                {
                  title: t('ai.review.clearFileTitle'),
                  message: t('ai.review.clearFileBody', { n: cached }),
                  confirm: t('ai.review.clearConfirm'),
                  danger: true,
                },
                bus.signal,
              ).then((ok) => {
                const latest = useToolbars.getState()[key];
                if (ok && permitted() && !bus.signal.aborted && latest?.signal === bus.signal && latest.cacheCount === cached)
                  latest.clearFile();
              });
            }}
          >
            <Database size={12} />
            <span>{t('ai.review.cacheCount', { n: cached })}</span>
            {cached > 0 && <X size={11} className="ai-review-cache-x" />}
          </button>
        </Tooltip>
      )}
    </>
  );
}

interface ReviewCardProps {
  hunk: ReviewHunk;
  item: ReviewItemResult;
  inline: boolean;
  cardRef?: (el: HTMLDivElement | null) => void;
  onJump: () => void;
  onRegenerate: () => void;
  onClose: () => void;
}

function ReviewCard({ hunk, item, inline, cardRef, onJump, onRegenerate, onClose }: ReviewCardProps) {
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
          <Badge tone="success" className="ai-review-cached" title={badge.title}>
            {badge.label}
          </Badge>
        )}
        <ReviewSource item={item} />
        <span className="spacer" />
        <CopyButton text={item.summary ?? ''} />
        <IconButton icon={RefreshCw} label={t('ai.review.regenerateHunk')} onPress={onRegenerate} />
        <IconButton icon={X} label={t('ai.close')} onPress={onClose} />
      </div>
      {item.summary && (
        <div className="ai-review-card-body small">
          <Markdown text={item.summary} variant="compact" />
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
    if (isHtmlElement(el)) {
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

/** Zones at one line go in ordinal order: a hunk's header above the diff
 * editor's own (the inline diff's deleted lines, the side-by-side spacer of
 * a deletion, ordinal 10000), its card below them. */
export const HEADER_ORDINAL = 0;
export const CARD_ORDINAL = 20_000;

/** The line a hunk's header follows: the one above its first added line,
 * or the line its deletion follows (0: the top of the file). */
export function headerAfterLine(h: Pick<ReviewHunk, 'newStart' | 'newLines'>): number {
  return Math.max(0, h.newLines > 0 ? h.newStart - 1 : h.newStart);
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
        const domNode = commandWindow()?.document.createElement('div');
        domNode.className = 'ai-viewzone-host';
        domNode.dataset.hunkKey = e.key;
        if (this.cardMax) domNode.style.setProperty('--ai-zone-card-max', this.cardMax);
        const spec: MonacoNs.editor.IViewZone = {
          afterLineNumber: e.afterLine,
          // Below the diff editor's own zones at the line (a deletion's lines).
          ordinal: CARD_ORDINAL,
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

export interface HeaderEntry {
  key: string;
  /** The modified editor's line the header follows (headerAfterLine). */
  afterLine: number;
}

/** What a hunk's chip shows. */
export interface ChipState {
  text: string;
  className: string;
  disabled: boolean;
}

/** The hunks' header rows in one editor, keyed by hunk key: a view zone of
 * one row above each hunk holding its chip, so the chip has a row of its
 * own and never covers code (a content widget floats over the text). sync
 * adds, moves and removes only what changed, and update changes the chips
 * in place, so reviews that run neither re-create nor flicker them. */
export class HunkHeaders {
  private readonly zones = new Map<string, { id: string; spec: MonacoNs.editor.IViewZone; chip: HTMLButtonElement }>();
  private height = 0;
  private disposed = false;

  constructor(
    private readonly editor: ZoneEditor,
    private readonly onChip: (key: string) => void,
  ) {}

  /** Gives exactly `entries` a header of heightInPx. */
  sync(entries: readonly HeaderEntry[], heightInPx: number): void {
    if (this.disposed) return;
    const want = new Map(entries.map((e) => [e.key, e]));
    const removed = [...this.zones.keys()].filter((k) => !want.has(k));
    const added = entries.filter((e) => !this.zones.has(e.key));
    const resized = heightInPx !== this.height;
    this.height = heightInPx;
    const moved = entries.filter((e) => {
      const z = this.zones.get(e.key);
      return z && (z.spec.afterLineNumber !== e.afterLine || resized);
    });
    if (removed.length === 0 && added.length === 0 && moved.length === 0) return;
    this.editor.changeViewZones((acc) => {
      for (const k of removed) {
        acc.removeZone(this.zones.get(k)!.id);
        this.zones.delete(k);
      }
      for (const e of moved) {
        const z = this.zones.get(e.key)!;
        z.spec.afterLineNumber = e.afterLine;
        z.spec.heightInPx = heightInPx;
        acc.layoutZone(z.id);
      }
      for (const e of added) {
        // Monaco sets the zone's node's display (and size): the row inside lays the chip out.
        const domNode = commandWindow()?.document.createElement('div');
        domNode.className = 'ai-hunk-head';
        domNode.dataset.hunkKey = e.key;
        const row = commandWindow()?.document.createElement('div');
        row.className = 'ai-hunk-row';
        domNode.appendChild(row);
        const chip = commandWindow()?.document.createElement('button');
        chip.type = 'button';
        chip.className = 'ai-hunk-chip';
        chip.onclick = (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          this.onChip(e.key);
        };
        row.appendChild(chip);
        const spec: MonacoNs.editor.IViewZone = {
          afterLineNumber: e.afterLine,
          ordinal: HEADER_ORDINAL,
          heightInPx,
          domNode,
          // The editor leaves the row's clicks to the page (true would have it
          // take the mouse down: focus, place the cursor and capture the
          // pointer, so that the chip never got its click).
          suppressMouseDown: false,
        };
        this.zones.set(e.key, { id: acc.addZone(spec), spec, chip });
      }
    });
  }

  /** Shows state on the chip of key. */
  update(key: string, state: ChipState): void {
    const chip = this.zones.get(key)?.chip;
    if (!chip) return;
    if (chip.textContent !== state.text) chip.textContent = state.text;
    if (chip.className !== state.className) chip.className = state.className;
    chip.disabled = state.disabled;
  }

  /** The chip of key (tests, focus). */
  chip(key: string): HTMLButtonElement | undefined {
    return this.zones.get(key)?.chip;
  }

  /** Lays every header out again (the diff's inline/fold options changed). */
  relayout(): void {
    if (this.disposed || this.zones.size === 0) return;
    this.editor.changeViewZones((acc) => {
      for (const z of this.zones.values()) acc.layoutZone(z.id);
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const all = [...this.zones.values()];
    this.zones.clear();
    if (all.length > 0) {
      this.editor.changeViewZones((acc) => {
        for (const z of all) acc.removeZone(z.id);
      });
    }
  }
}

/** The height of a hunk's header row: a line of the editor's, a little more
 * for the chip's border. */
export const headerHeight = (lineHeight: number | undefined) => Math.max(22, Math.round((lineHeight || 18) + 4));

/** Overlay + Monaco inline hunk controls/zones mounted beside DiffPane's editor. */
export function DiffHunkOverlay({ ctx }: { ctx: GitDiffReviewContext }) {
  const [revision, refresh] = useState(0);
  const key = fileKey(ctx);
  const rkey = reviewKey(ctx);
  const [pane, setPane] = useState<{ key: string; signal: AbortSignal }>();
  useLayoutEffect(() => {
    const controller = new AbortController();
    const leave = watchDiffReview(rkey, () => {
      controller.abort();
      refresh((n) => n + 1);
    });
    setPane({ key, signal: controller.signal });
    return () => {
      leave();
      controller.abort();
    };
  }, [key, rkey, revision]);
  return pane?.key === key && !pane.signal.aborted ? <ReviewOverlay key={key} ctx={ctx} lifetime={pane.signal} /> : null;
}

function ReviewOverlay({ ctx, lifetime }: { ctx: GitDiffReviewContext; lifetime: AbortSignal }) {
  const reviewTask = useAi((s) => s.status?.tasks.review);
  const gitAiHooks = useService(GitAiHooksService);
  const pendingJump = useServiceValue(gitAiHooks?.useHooks, (s) => s.pendingJump);
  const key = fileKey(ctx);
  // The diff's reviews (diffReviews.ts): they outlive this component and
  // show in every pane of the diff.
  const rkey = reviewKey(ctx);
  const state = useDiffReview(rkey);
  const cacheRev = useAi((s) => s.cacheRev);
  const prevCacheRevRef = useRef(cacheRev);
  const expanded = state.expanded;
  const lang = locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';

  const [hunks, setHunks] = useState<ReviewHunk[]>([]);
  const [cacheCount, setCacheCount] = useState<number>();

  const hunksRef = useRef<ReviewHunk[]>([]);
  hunksRef.current = hunks;
  // Measured zone heights by hunk key, kept across re-renders and zone re-creation.
  const zoneHeights = useRef(new Map<string, number>());

  const setExpanded = useCallback(
    (fn: (prev: ReadonlySet<string>) => ReadonlySet<string>) => updateDiffReview(rkey, (s) => ({ ...s, expanded: fn(s.expanded) })),
    [rkey],
  );

  // Classify editor texts synchronously before running extractReviewHunks or
  // fetching cache counts so binary/oversized/minified files never touch Myers
  // or trigger wasted requests.
  const textState = useMemo((): { kind: 'ok'; origVal: string; modVal: string } | { kind: 'binary' | 'tooLarge' } | { kind: 'none' } => {
    if (!ctx.ready || !ctx.editor) return { kind: 'none' };
    if (ctx.binary) return { kind: 'binary' };
    if (ctx.tooLarge) return { kind: 'tooLarge' };
    const origModel = ctx.editor.getOriginalEditor().getModel();
    const modModel = ctx.editor.getModifiedEditor().getModel();
    // Fast O(1) length guard before materializing huge Monaco model strings.
    const origLen = origModel?.getValueLength?.() ?? ctx.leftText.length;
    const modLen = modModel?.getValueLength?.() ?? ctx.rightText.length;
    if (origLen > MAX_DIFF_BYTES || modLen > MAX_DIFF_BYTES) return { kind: 'tooLarge' };
    const origVal = origModel?.getValue() ?? ctx.leftText;
    const modVal = modModel?.getValue() ?? ctx.rightText;
    const kind = classifyReviewTexts(origVal, modVal);
    if (kind !== 'ok') return { kind };
    return { kind: 'ok', origVal, modVal };
  }, [ctx.ready, ctx.binary, ctx.tooLarge, ctx.editor, ctx.leftText, ctx.rightText, ctx.diffVersion]);

  const unavailable = textState.kind === 'binary' || textState.kind === 'tooLarge' ? textState.kind : undefined;

  // Extract hunks from the editor's two models (what it shows, unsaved edits
  // included) whenever the diff updates: the same algorithm as batch review.
  useEffect(() => {
    if (textState.kind !== 'ok') {
      setHunks([]);
      return;
    }
    let cancelled = false;
    void extractReviewHunks({ path: ctx.path, leftText: textState.origVal, rightText: textState.modVal }).then((list) => {
      if (cancelled || lifetime.aborted) return;
      setHunks(list);
      // Drop any cached/expanded entries whose (hunkId, contentHash) no longer matches current snapshot.
      const valid = new Set(list.map((h) => hunkKey(h.hunkId, h.contentHash)));
      const s = diffReview(rkey);
      const stale = Object.keys(s.items).some((k) => !valid.has(k)) || [...s.expanded].some((k) => !valid.has(k));
      if (!stale) return;
      updateDiffReview(rkey, (prev) => ({
        ...prev,
        items: Object.fromEntries(Object.entries(prev.items).filter(([k]) => valid.has(k))),
        expanded: new Set([...prev.expanded].filter((k) => valid.has(k))),
      }));
    });
    return () => {
      cancelled = true;
    };
  }, [rkey, ctx.path, textState]);

  // The hunk set's identity: a diff update that keeps every hunk asks nothing again.
  const hunkSig = useMemo(() => hunks.map((h) => hunkKey(h.hunkId, h.contentHash)).join('\n'), [hunks]);

  // Auto-hydrate cached explanations for current hunks (cacheOnly: true -> 0 LLM calls),
  // chunked within Hub protocol limits so large files (>64 hunks or >384 KiB) restore cleanly.
  useEffect(() => {
    if (state.clearing || !ctx.ready || !hunkSig || reviewTask?.reason === 'not_configured') return;
    const eligible = hunksRef.current.filter((h) => !h.tooLarge);
    if (eligible.length === 0) return;
    const ac = new AbortController();
    const signal = AbortSignal.any([lifetime, ac.signal]);
    const cleared = state.cleared;
    const chunks = chunkReviewFiles([{ path: ctx.path, mode: ctx.mode, rev: ctx.rev, rev2: ctx.rev2, hunks: eligible }]);
    void (async () => {
      try {
        const allItems: ReviewItemResult[] = [];
        for (const chunk of chunks) {
          if (signal.aborted) return;
          const res = await aiApi.runReview(
            {
              machine: ctx.machine,
              repo: ctx.repo,
              language: lang,
              scope: 'file',
              cacheOnly: true,
              files: chunk,
            },
            signal,
          );
          allItems.push(...res.items);
        }
        if (signal.aborted || diffReview(rkey).cleared !== cleared) return;
        const cacheChanged = prevCacheRevRef.current !== cacheRev;
        prevCacheRevRef.current = cacheRev;
        const valid = new Set(hunksRef.current.map((h) => hunkKey(h.hunkId, h.contentHash)));
        const have = diffReview(rkey).items;
        const hits: Record<string, ReviewItemResult> = {};
        const stillCached = new Set<string>();
        for (const it of allItems) {
          const hk = hunkKey(it.hunkId, it.contentHash);
          if (it.status === 'cached' && it.summary && valid.has(hk)) {
            stillCached.add(hk);
            if (!have[hk]?.summary) hits[hk] = it;
          }
        }
        const evicted = cacheChanged
          ? Object.entries(have)
              .filter(([hk, it]) => it.status === 'cached' && !stillCached.has(hk))
              .map(([hk]) => hk)
          : [];
        if (Object.keys(hits).length > 0 || evicted.length > 0) {
          const evictedSet = new Set(evicted);
          updateDiffReview(rkey, (prev) => {
            const nextItems = { ...prev.items, ...hits };
            for (const hk of evictedSet) {
              if (nextItems[hk]?.status === 'cached') delete nextItems[hk];
            }
            const nextExpanded = new Set([...prev.expanded, ...Object.keys(hits)]);
            for (const hk of evictedSet) {
              if (!nextItems[hk]) nextExpanded.delete(hk);
            }
            return { ...prev, items: nextItems, expanded: nextExpanded };
          });
        }
      } catch (e) {
        if (signal.aborted) return;
        if (e instanceof AiError && (e.code === 'not_configured' || e.code === 'not_implemented' || e.code === 'plugin_disabled')) return;
        updateDiffReview(rkey, (prev) => ({ ...prev, error: aiErrorText(e) }));
      }
    })();
    return () => ac.abort();
  }, [
    key,
    rkey,
    ctx.ready,
    ctx.machine,
    ctx.repo,
    ctx.path,
    ctx.mode,
    ctx.rev,
    ctx.rev2,
    hunkSig,
    state.cleared,
    state.clearing,
    lang,
    reviewTask?.provider,
    reviewTask?.model,
    reviewTask?.reason,
    cacheRev,
  ]);

  // The hub's count of this file's cached explanations (every language, model
  // and earlier version), read again when a review wrote some (also one that
  // ended while the pane was not shown).
  useEffect(() => {
    if (state.clearing || !ctx.ready || ctx.binary || ctx.tooLarge || unavailable) return;
    const ac = new AbortController();
    const signal = AbortSignal.any([lifetime, ac.signal]);
    aiApi
      .cacheFiles(ctx.machine, ctx.repo, [ctx.path], signal)
      .then((res) => {
        if (signal.aborted) return;
        setCacheCount(res.files.find((f) => f.path === ctx.path)?.entries ?? 0);
      })
      .catch(() => {
        if (!signal.aborted) setCacheCount(undefined);
      });
    return () => ac.abort();
  }, [
    key,
    ctx.ready,
    ctx.binary,
    ctx.tooLarge,
    unavailable,
    ctx.machine,
    ctx.repo,
    ctx.path,
    state.clearing,
    cacheRev,
    state.wrote,
    state.cleared,
  ]);

  // Jump to a clicked hunk opened from BatchReview and expand it if cached.
  useEffect(() => {
    if (!ctx.ready || !ctx.editor || hunks.length === 0) return;
    const jump = gitAiHooks?.consumeDiffJump({
      machine: ctx.machine,
      repo: ctx.repo,
      path: ctx.path,
      mode: ctx.mode,
      rev: ctx.rev,
      rev2: ctx.rev2,
    });
    if (!jump) return;
    const targetHunk =
      (jump.hunkId && jump.contentHash ? hunks.find((h) => h.hunkId === jump.hunkId && h.contentHash === jump.contentHash) : undefined) ??
      hunks.find((h) => h.startLine === jump.startLine);
    // The hunk's line as this diff has it (unsaved edits move it from where
    // the batch read it).
    ctx.editor.getModifiedEditor()?.revealLineInCenter?.(targetHunk?.startLine ?? jump.startLine);
    if (targetHunk) {
      const hk = hunkKey(targetHunk.hunkId, targetHunk.contentHash);
      setExpanded((prev) => new Set([...prev, hk]));
    }
  }, [ctx.ready, ctx.editor, ctx.machine, ctx.repo, ctx.path, ctx.mode, ctx.rev, ctx.rev2, hunks, gitAiHooks, pendingJump, setExpanded]);

  /** Explains hunks of this diff (diffReviews.ts: it goes on while the pane is away). */
  const runForHunks = useCallback(
    (targets: ReviewHunk[], scope: 'hunk' | 'file') => {
      if (lifetime.aborted) return;
      return startReview(rkey, {
        machine: ctx.machine,
        repo: ctx.repo,
        path: ctx.path,
        mode: ctx.mode,
        rev: ctx.rev,
        rev2: ctx.rev2,
        language: lang,
        scope,
        hunks: targets,
      });
    },
    [lifetime, rkey, ctx.machine, ctx.repo, ctx.path, ctx.mode, ctx.rev, ctx.rev2, lang],
  );

  const clear = useCallback(
    async (hunk?: ReviewHunk) => {
      if (lifetime.aborted) return;
      const permitted = captureWrite();
      const removed = await clearDiffCache(ctx, hunk ? { scope: 'hunk', hunkDigest: hunk.contentHash } : { scope: 'file' });
      if (removed === undefined || lifetime.aborted || !permitted()) return;
      if (hunk) {
        const current = hunksRef.current.find((h) => h.hunkId === hunk.hunkId && h.contentHash === hunk.contentHash);
        if (current) void runForHunks([current], 'hunk');
      } else {
        setCacheCount(0);
        useStore.getState().toast(t('ai.review.cacheCleared', { n: removed }));
      }
    },
    [ctx, lifetime, runForHunks],
  );

  const reviewFile = useCallback(() => {
    if (lifetime.aborted) return;
    const eligible = hunksRef.current.filter((h) => !h.tooLarge);
    if (eligible.length === 0) return;
    // Batch-review sends ONLY cache-missed eligible hunks.
    const have = diffReview(rkey).items;
    const missed = eligible.filter((h) => !have[hunkKey(h.hunkId, h.contentHash)]?.summary);
    if (missed.length === 0) {
      // All hunks are already cached: expand them so the action gives immediate feedback.
      setExpanded((prev) => new Set([...prev, ...eligible.map((h) => hunkKey(h.hunkId, h.contentHash))]));
      return;
    }
    void runForHunks(missed, 'file');
  }, [lifetime, rkey, runForHunks, setExpanded]);

  // The file's cached explanations: the hub's count, at least those shown
  // here as stored (until the count is read again after a review).
  const storedHere = useMemo(
    () => Object.values(state.items).filter((it) => it.summary && (it.status === 'cached' || it.status === 'ok')).length,
    [state.items],
  );
  const shownCacheCount = Math.max(cacheCount ?? 0, storedHere);

  // Publish bus handle for toolbar button.
  useEffect(() => {
    const bus: ReviewBus = {
      signal: lifetime,
      reviewFile,
      clearFile: () => void clear(),
      cacheCount: shownCacheCount,
      hunkCount: hunks.filter((h) => !h.tooLarge).length,
      unavailable,
    };
    useToolbars.setState({ [key]: bus });
    return () =>
      useToolbars.setState((rows) => {
        if (rows[key] !== bus) return rows;
        const next = { ...rows };
        delete next[key];
        return next;
      }, true);
  }, [key, lifetime, reviewFile, clear, shownCacheCount, hunks, unavailable]);

  const triggerHunkAction = useCallback(
    (h: ReviewHunk) => {
      const hk = hunkKey(h.hunkId, h.contentHash);
      const s = diffReview(rkey);
      if (lifetime.aborted || h.tooLarge || s.clearing || s.loadingKeys.has(hk)) return;
      if (s.items[hk]?.summary) {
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
    [lifetime, rkey, reviewTask?.ready, runForHunks, setExpanded],
  );
  const triggerRef = useRef(triggerHunkAction);
  triggerRef.current = triggerHunkAction;

  const modEditor = ctx.editor?.getModifiedEditor?.();
  const supportsViewZones = typeof modEditor?.changeViewZones === 'function';

  // The hunks' header rows (their chips), one manager per modified editor
  // and file.
  const [headers, setHeaders] = useState<HunkHeaders>();
  useEffect(() => {
    if (!modEditor || !supportsViewZones || !ctx.ready) return;
    const hh = new HunkHeaders(modEditor, (hk) => {
      const h = hunksRef.current.find((x) => hunkKey(x.hunkId, x.contentHash) === hk);
      if (h) triggerRef.current(h);
    });
    setHeaders(hh);
    return () => {
      hh.dispose();
      setHeaders(undefined);
    };
  }, [modEditor, supportsViewZones, ctx.ready, key]);

  // A hunk has a header while the review can run or it has something to
  // show: where the purpose is not set up, a row of disabled chips over
  // every hunk would only take room (Review File offers to set it up).
  const reviewReady = reviewTask?.ready ?? false;
  const lineHeight =
    ctx.monaco && typeof modEditor?.getOption === 'function' ? modEditor.getOption(ctx.monaco.editor.EditorOption.lineHeight) : undefined;
  useEffect(() => {
    if (!headers) return;
    const shown = hunks.filter((h) => {
      const hk = hunkKey(h.hunkId, h.contentHash);
      return reviewReady || Boolean(state.items[hk]?.summary) || state.loadingKeys.has(hk);
    });
    headers.sync(
      shown.map((h) => ({ key: hunkKey(h.hunkId, h.contentHash), afterLine: headerAfterLine(h) })),
      headerHeight(lineHeight),
    );
    for (const h of shown) {
      const hk = hunkKey(h.hunkId, h.contentHash);
      const item = state.items[hk];
      const loading = state.loadingKeys.has(hk);
      headers.update(hk, {
        text: h.tooLarge
          ? t('ai.review.unavailable')
          : loading
            ? t('ai.running')
            : item?.summary
              ? t(expanded.has(hk) ? 'ai.review.hideHunk' : 'ai.review.showHunk')
              : t('ai.review.explainHunk'),
        className: `ai-hunk-chip${item?.summary ? ' has-summary' : ''}${loading ? ' is-loading' : ''}${h.tooLarge ? ' is-unavail' : ''}`,
        disabled: !!state.clearing || h.tooLarge || (!item?.summary && !loading && !reviewReady),
      });
    }
  }, [headers, hunks, state.items, state.loadingKeys, state.clearing, expanded, reviewReady, lineHeight]);

  // The diff's inline/fold options move lines: the headers are laid out again.
  useEffect(() => {
    headers?.relayout();
  }, [headers, ctx.inline, ctx.fold]);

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
      inline={inlineCard}
      cardRef={inlineCard ? zones?.cardRef(hk) : undefined}
      onJump={() => ctx.editor?.getModifiedEditor().revealLineInCenter(hunk.startLine)}
      onRegenerate={() => void clear(hunk)}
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
              <IconButton icon={X} label={t('ai.close')} onPress={() => updateDiffReview(rkey, (p) => ({ ...p, error: undefined }))} />
            </div>
          )}
          {showFallbackTray && openItems.map(({ key: hk, hunk, item }) => renderCard(hk, hunk, item, false))}
        </div>
      )}
    </>
  );
}

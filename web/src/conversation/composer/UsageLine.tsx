// Circular SVG context-window usage ring with corridor-protected hover/click popover and manual compaction.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { LoaderCircle } from 'lucide-react';
import { useDismiss } from '../../components/useDismiss';
import { HOVER_CLOSE_MS } from '../../components/useHoverOpen';
import { locale, t } from '../../i18n';
import { contextPercent, formatCost, formatTokens } from '../format';
import type { Usage } from '../model';
import { placeConfigMenu, type ConfigMenuPlace } from './ModeControls';

export interface UsageLineProps {
  usage: Usage;
  /** Whether the agent supports manual compaction. */
  canCompact?: boolean;
  /** Whether manual compaction can run right now. */
  compactReady?: boolean;
  /** Tooltip explanation when compaction is currently unavailable. */
  compactDisabledReason?: string;
  /** True while compaction is running. */
  compacting?: boolean;
  /** Show focus-instructions input and confirmation before compacting
   * (chat.compactOptions; off by default so clicking compacts immediately). */
  compactOptions?: boolean;
  /** Runs manual compaction, optionally with user focus instructions. */
  onCompact?(instructions?: string): Promise<void> | void;
}

const RING_RADIUS = 6.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
/** Close grace delay when leaving the popover itself or moving away outside the corridor. */
const POPOVER_LEAVE_CLOSE_MS = 200;

export interface HoverPoint {
  x: number;
  y: number;
}

export interface HoverRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

function pointInTriangle(p: HoverPoint, a: HoverPoint, b: HoverPoint, c: HoverPoint): boolean {
  const sign = (p1: HoverPoint, p2: HoverPoint, p3: HoverPoint) => (p1.x - p3.x) * (p2.y - p3.y) - (p2.x - p3.x) * (p1.y - p3.y);
  const d1 = sign(p, a, b);
  const d2 = sign(p, b, c);
  const d3 = sign(p, c, a);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}

function distToRect(pt: HoverPoint, r: HoverRect): number {
  const dx = pt.x < r.left ? r.left - pt.x : pt.x > r.right ? pt.x - r.right : 0;
  const dy = pt.y < r.top ? r.top - pt.y : pt.y > r.bottom ? pt.y - r.bottom : 0;
  return Math.hypot(dx, dy);
}

/** Returns true while `pt` is inside the padded popover area or inside the
 * aiming triangle from `origin` (last pointer position on the trigger) toward
 * the facing edge of `popover`. Protects diagonal mouse travel from the small
 * context ring at the bottom-right toward the compact button at the bottom-left
 * of the popover. */
export function inPopoverCorridor(pt: HoverPoint, origin: HoverPoint, popover: HoverRect, pad = 12): boolean {
  if (popover.right <= popover.left || popover.bottom <= popover.top) return false;
  if (pt.x >= popover.left - pad && pt.x <= popover.right + pad && pt.y >= popover.top - pad && pt.y <= popover.bottom + pad) {
    return true;
  }
  const apexPad = 8;
  let apex: HoverPoint;
  let a: HoverPoint;
  let b: HoverPoint;
  if (origin.y >= popover.bottom) {
    // Popover placed above the trigger.
    apex = { x: origin.x, y: origin.y + apexPad };
    a = { x: popover.left - pad, y: popover.bottom };
    b = { x: popover.right + pad, y: popover.bottom };
  } else if (origin.y <= popover.top) {
    // Popover placed below the trigger.
    apex = { x: origin.x, y: origin.y - apexPad };
    a = { x: popover.left - pad, y: popover.top };
    b = { x: popover.right + pad, y: popover.top };
  } else if (origin.x <= popover.left) {
    apex = { x: origin.x - apexPad, y: origin.y };
    a = { x: popover.left, y: popover.top - pad };
    b = { x: popover.left, y: popover.bottom + pad };
  } else if (origin.x >= popover.right) {
    apex = { x: origin.x + apexPad, y: origin.y };
    a = { x: popover.right, y: popover.top - pad };
    b = { x: popover.right, y: popover.bottom + pad };
  } else {
    return false;
  }
  return pointInTriangle(pt, apex, a, b);
}

const isMousePointer = (e: { pointerType?: string }): boolean => !e.pointerType || e.pointerType === 'mouse';

function triggerPoint(e: { clientX: number; clientY: number }, el: HTMLElement | null): HoverPoint | null {
  if (e.clientX !== 0 || e.clientY !== 0) return { x: e.clientX, y: e.clientY };
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return r.width > 0 || r.height > 0 ? { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 } : null;
}

/** Current-session context usage ring indicator: circular progress ring that
 * shows session context details (percentage, tokens, session cost) on hover or
 * click and triggers manual compaction when supported (immediately by default,
 * or after expanding focus instructions and confirmation when compactOptions is
 * enabled). Protects mouse travel from the ring into the popover with an
 * invisible gap bridge, an aiming-triangle corridor and close grace timers.
 * Quota/rate-limit windows belong to the AI Usage plugin's status bar item
 * rather than here. */
export function UsageLine({
  usage,
  canCompact,
  compactReady,
  compactDisabledReason,
  compacting,
  compactOptions = false,
  onCompact,
}: UsageLineProps) {
  const pct = contextPercent(usage);
  const level = (p: number) => (p >= 90 ? 'high' : p >= 75 ? 'mid' : undefined);
  const [hoverOpen, setHoverOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [instructions, setInstructions] = useState('');
  const [place, setPlace] = useState<ConfigMenuPlace>();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const instrRef = useRef<HTMLInputElement>(null);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const originRef = useRef<HoverPoint | null>(null);
  const lastPtRef = useRef<HoverPoint | null>(null);

  const open = hoverOpen || pinned;
  const interactive = !!(canCompact && onCompact);
  const stale = usage.stale === true;
  const hasAny = pct !== undefined || usage.used > 0 || !!usage.cost || stale || (interactive && !!compacting);

  const clearHoverTimer = useCallback(() => {
    if (hoverTimer.current !== undefined) {
      clearTimeout(hoverTimer.current);
      hoverTimer.current = undefined;
    }
  }, []);

  const scheduleHoverClose = useCallback(
    (ms: number) => {
      clearHoverTimer();
      hoverTimer.current = setTimeout(() => {
        hoverTimer.current = undefined;
        originRef.current = null;
        lastPtRef.current = null;
        setHoverOpen(false);
      }, ms);
    },
    [clearHoverTimer],
  );

  const closeAll = useCallback(
    (returnFocus = false) => {
      clearHoverTimer();
      originRef.current = null;
      lastPtRef.current = null;
      setHoverOpen(false);
      setPinned(false);
      setInstructions('');
      if (returnFocus) triggerRef.current?.focus({ preventScroll: true });
    },
    [clearHoverTimer],
  );

  useDismiss(open, popRef, () => closeAll(false), triggerRef);

  useEffect(() => clearHoverTimer, [clearHoverTimer]);

  // While open by hover alone, protect diagonal pointer movement from the ring
  // toward the popover (aiming triangle + grace timer) and close cleanly once
  // the pointer moves away or the window loses focus.
  useEffect(() => {
    if (!hoverOpen || pinned) return;
    const onPointerMove = (e: globalThis.PointerEvent) => {
      if (!isMousePointer(e)) return;
      const prevPt = lastPtRef.current;
      const curPt: HoverPoint = { x: e.clientX, y: e.clientY };
      lastPtRef.current = curPt;

      const target = e.target instanceof Node ? e.target : null;
      if (target && triggerRef.current?.contains(target)) {
        originRef.current = curPt;
        clearHoverTimer();
        return;
      }
      if (target && popRef.current?.contains(target)) {
        originRef.current = null;
        clearHoverTimer();
        return;
      }

      const pop = popRef.current;
      const origin = originRef.current;
      if (pop && origin) {
        const rect = pop.getBoundingClientRect();
        if (inPopoverCorridor(curPt, origin, rect)) {
          const approaching = !prevPt || distToRect(curPt, rect) <= distToRect(prevPt, rect) + 2;
          if (approaching) {
            scheduleHoverClose(HOVER_CLOSE_MS);
            return;
          }
        }
      }
      if (hoverTimer.current === undefined) {
        scheduleHoverClose(POPOVER_LEAVE_CLOSE_MS);
      }
    };
    const onBlur = () => closeAll(false);
    document.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('blur', onBlur);
    };
  }, [hoverOpen, pinned, clearHoverTimer, scheduleHoverClose, closeAll]);

  useEffect(() => {
    if ((!compactOptions || !compactReady || compacting) && pinned && interactive) {
      setInstructions('');
    }
  }, [compactOptions, compactReady, compacting, pinned, interactive]);

  const updatePlace = useCallback(() => {
    const btn = triggerRef.current;
    if (!btn) return;
    const estimated = compactOptions && pinned && interactive && compactReady ? 190 : 120;
    setPlace(
      placeConfigMenu(btn.getBoundingClientRect(), estimated, { width: window.innerWidth, height: window.innerHeight }, 290, 240, 'right'),
    );
  }, [compactOptions, pinned, interactive, compactReady]);

  useLayoutEffect(() => {
    if (!open) {
      setPlace(undefined);
      return;
    }
    updatePlace();
    if (compactOptions && pinned && interactive && compactReady && !compacting) instrRef.current?.focus({ preventScroll: true });
    window.addEventListener('resize', updatePlace);
    window.addEventListener('scroll', updatePlace, true);
    return () => {
      window.removeEventListener('resize', updatePlace);
      window.removeEventListener('scroll', updatePlace, true);
    };
  }, [open, compactOptions, pinned, interactive, compactReady, compacting, updatePlace]);

  if (!hasAny) return null;

  const n = stale ? 0 : pct !== undefined ? Math.round(pct) : undefined;
  const ratio = n !== undefined ? Math.max(0, Math.min(100, n)) / 100 : 0;
  const offset = RING_CIRCUMFERENCE * (1 - ratio);
  const lvl = !stale && pct !== undefined ? level(pct) : undefined;

  const baseCtxTitle = stale
    ? t('conversation.usage.stale')
    : usage.size > 0
      ? t('conversation.context', { used: formatTokens(usage.used), size: formatTokens(usage.size) })
      : n !== undefined
        ? t('conversation.usage.context', { pct: n })
        : usage.used > 0
          ? t('conversation.usage.tokens', { n: formatTokens(usage.used) })
          : t('conversation.usage.sessionTitle');
  const ctxTitle = interactive
    ? `${baseCtxTitle}\n${
        compacting ? t('conversation.compact.running') : compactReady ? t('conversation.compact.clickHint') : (compactDisabledReason ?? '')
      }`.trim()
    : baseCtxTitle;

  const runCompact = () => {
    const note = compactOptions ? instructions.trim() || undefined : undefined;
    closeAll(false);
    void onCompact?.(note);
  };

  const onTriggerEnter = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (!isMousePointer(e)) return;
    clearHoverTimer();
    const pt = triggerPoint(e, triggerRef.current);
    originRef.current = pt;
    lastPtRef.current = pt;
    setHoverOpen(true);
  };
  const onTriggerMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (!isMousePointer(e)) return;
    const pt = triggerPoint(e, triggerRef.current);
    originRef.current = pt;
    lastPtRef.current = pt;
  };
  const onTriggerLeave = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (!isMousePointer(e)) return;
    if (e.relatedTarget instanceof Node && popRef.current?.contains(e.relatedTarget)) return;
    if (!originRef.current) originRef.current = triggerPoint(e, triggerRef.current);
    if (!pinned) scheduleHoverClose(HOVER_CLOSE_MS);
  };
  const onPopEnter = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!isMousePointer(e)) return;
    clearHoverTimer();
    originRef.current = null;
  };
  const onPopLeave = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!isMousePointer(e)) return;
    if (e.relatedTarget instanceof Node && triggerRef.current?.contains(e.relatedTarget)) return;
    if (!pinned) scheduleHoverClose(POPOVER_LEAVE_CLOSE_MS);
  };

  return (
    <div className="conv-usage" aria-label={t('conversation.usage.label')}>
      <button
        ref={triggerRef}
        type="button"
        className={interactive ? 'conv-ctx-ring-btn conv-compact-btn' : 'conv-ctx-ring-btn'}
        role={n !== undefined ? 'meter' : undefined}
        aria-label={t('conversation.contextUsed')}
        aria-valuemin={n !== undefined ? 0 : undefined}
        aria-valuemax={n !== undefined ? 100 : undefined}
        aria-valuenow={n}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-busy={compacting || undefined}
        data-level={lvl}
        data-stale={stale ? 'true' : undefined}
        title={ctxTitle}
        onPointerEnter={onTriggerEnter}
        onPointerMove={onTriggerMove}
        onPointerLeave={onTriggerLeave}
        onClick={() => {
          clearHoverTimer();
          originRef.current = null;
          if (pinned) {
            setPinned(false);
            setHoverOpen(false);
          } else {
            setPinned(true);
          }
        }}
      >
        {compacting ? (
          <LoaderCircle className="conv-spin conv-ring-spin" aria-hidden />
        ) : (
          <svg className="conv-ring-svg" viewBox="0 0 18 18" aria-hidden="true">
            <circle className="conv-ring-track" cx="9" cy="9" r={RING_RADIUS} />
            <circle
              className="conv-ring-fill"
              cx="9"
              cy="9"
              r={RING_RADIUS}
              strokeDasharray={RING_CIRCUMFERENCE}
              strokeDashoffset={offset}
            />
          </svg>
        )}
      </button>
      {open &&
        createPortal(
          <div
            ref={popRef}
            className="conv-compact-popover conv-ctx-popover"
            data-float=""
            role="dialog"
            data-placement={place?.placement}
            aria-label={t('conversation.usage.sessionTitle')}
            style={
              place
                ? {
                    left: place.left,
                    ...(place.top !== undefined ? { top: place.top } : { bottom: place.bottom }),
                  }
                : { visibility: 'hidden' }
            }
            onPointerEnter={onPopEnter}
            onPointerLeave={onPopLeave}
            onMouseDown={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                closeAll(true);
              }
            }}
          >
            <div className="conv-ctx-head">
              <span className="conv-ctx-head-title">{t('conversation.usage.sessionTitle')}</span>
              {n !== undefined && <span className="conv-ctx-pct">{n}%</span>}
            </div>
            {n !== undefined && (
              <div className="conv-ctx-bar" data-level={lvl}>
                <span style={{ width: `${Math.min(100, Math.max(0, n))}%` }} />
              </div>
            )}
            <div className="conv-ctx-details">
              {stale ? (
                <div className="conv-ctx-row conv-ctx-stale">
                  <span>{t('conversation.usage.stale')}</span>
                </div>
              ) : usage.size > 0 ? (
                <div className="conv-ctx-row">
                  <span>{t('conversation.context', { used: formatTokens(usage.used), size: formatTokens(usage.size) })}</span>
                </div>
              ) : usage.used > 0 ? (
                <div className="conv-ctx-row">
                  <span className="conv-usage-tokens">{t('conversation.usage.tokens', { n: formatTokens(usage.used) })}</span>
                </div>
              ) : null}
              {stale && usage.size > 0 && (
                <div className="conv-ctx-row">
                  <span>{t('conversation.context', { used: formatTokens(0), size: formatTokens(usage.size) })}</span>
                </div>
              )}
              {usage.cost && (
                <div className="conv-ctx-row">
                  <span>{t('conversation.usage.costLabel')}</span>
                  <span className="conv-usage-cost" title={t('conversation.usage.costTitle')}>
                    {formatCost(usage.cost, locale)}
                  </span>
                </div>
              )}
            </div>
            {interactive && (
              <div className="conv-ctx-compact">
                {compacting ? (
                  <div className="conv-ctx-note">
                    <LoaderCircle className="conv-spin" aria-hidden />
                    <span>{t('conversation.compact.running')}</span>
                  </div>
                ) : !compactReady ? (
                  compactDisabledReason ? (
                    <div className="conv-ctx-note">{compactDisabledReason}</div>
                  ) : null
                ) : compactOptions && pinned ? (
                  <>
                    <div className="conv-compact-desc">{t('conversation.compact.desc')}</div>
                    <input
                      ref={instrRef}
                      type="text"
                      className="conv-compact-input"
                      value={instructions}
                      placeholder={t('conversation.compact.instructions')}
                      aria-label={t('conversation.compact.instructions')}
                      onChange={(e) => setInstructions(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          runCompact();
                        }
                      }}
                    />
                    <div className="conv-compact-actions">
                      <button type="button" className="ghost sm" onClick={() => closeAll(true)}>
                        {t('conversation.compact.cancel')}
                      </button>
                      <button type="button" className="primary sm" onClick={runCompact}>
                        {t('conversation.compact.confirm')}
                      </button>
                    </div>
                  </>
                ) : (
                  <button type="button" className="conv-ctx-compact-link" onClick={() => (compactOptions ? setPinned(true) : runCompact())}>
                    {t('conversation.compact.clickHint')}
                  </button>
                )}
              </div>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}

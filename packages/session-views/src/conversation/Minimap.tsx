import { isDomElement } from '@workspace/ui/window';
// The conversation's minimap (the setting chat.minimap): a narrow rail at
// the left of the list with a mark for each of the user's messages (in the
// accent's color) and for each reply of the agent (its last message before
// the user's next one, muted), placed by the list's virtual layout
// (virtual.ts) as a share of the conversation loaded, with the part in view
// drawn over them and, while earlier messages are not loaded, a mark at its
// top that loads them. A mark's tooltip says its message's first line and
// when it was written; a click or Enter shows the message. The rail is one
// stop of the Tab key, a vertical toolbar whose arrows, Home and End move
// between its marks. It hides while the whole conversation is in view, and
// in narrow panes (minimap.css).

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
} from 'react';
import { ChevronsUp } from 'lucide-react';
import { locale, t } from '@workspace/session-i18n';
import { disabledTriggerProps } from '@workspace/ui/disabled';
import { Tooltip } from '@workspace/ui/Tooltip';
import { itemsChangeIndex, type Item, type MessageItem } from '@workspace/conversation/model';
import type { VirtualLayout } from './virtual';
import './minimap.css';

/** A mark of the minimap: a message, where it begins as a share (0..1) of
 * the conversation loaded, and what its tooltip says. */
export interface MinimapMark {
  id: string;
  role: 'user' | 'agent';
  pos: number;
  /** The message's first line of text ('' for images only). */
  text: string;
  at?: string;
}

/** The longest first line a mark tells. */
export const MARK_TEXT_MAX = 120;
/** The steps a mark's place is rounded to: the rail is drawn again when a
 * mark moves by one, not with each pixel the conversation grows. */
const POS_STEPS = 1000;
/** The rail item that loads earlier messages (its roving focus id). */
const EARLIER = 'earlier';
/** Marks this close to the rail's top or bottom (a share) keep their
 * tooltip inside it. */
const TIP_EDGE = 0.08;

const firstLines = new WeakMap<MessageItem, string>();

/** A message's first line of text, cut to MARK_TEXT_MAX (kept per item:
 * an item is replaced, not changed, when its message does). */
export function firstLine(item: MessageItem): string {
  let line = firstLines.get(item);
  if (line !== undefined) return line;
  line = '';
  for (const b of item.content) {
    if (typeof b !== 'object' || b === null || b.type !== 'text' || typeof b.text !== 'string') continue;
    const m = /\S[^\n]*/.exec(b.text);
    if (m) {
      line = m[0].trimEnd();
      break;
    }
  }
  if (line.length > MARK_TEXT_MAX) line = `${line.slice(0, MARK_TEXT_MAX - 1)}…`;
  firstLines.set(item, line);
  return line;
}

/** The marks of items laid out so: each of the user's messages, and the
 * agent's last message before each of them and at the end (its reply). */
export function minimapMarks(items: readonly Item[], layout: VirtualLayout): MinimapMark[] {
  const total = layout.totalHeight;
  const out: MinimapMark[] = [];
  if (!(total > 0)) return out;
  const mark = (i: number) => {
    const it = items[i] as MessageItem;
    const pos = Math.round((layout.offsets[i] / total) * POS_STEPS) / POS_STEPS;
    out.push({ id: it.id, role: it.role, pos, text: firstLine(it), ...(it.at ? { at: it.at } : {}) });
  };
  let reply: number | undefined;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.kind !== 'message') continue;
    if (it.role === 'agent') {
      reply = i;
      continue;
    }
    if (reply !== undefined) mark(reply);
    reply = undefined;
    mark(i);
  }
  if (reply !== undefined) mark(reply);
  return out;
}

/** When a message was written, shortly: the time today, else the day too. */
export function markTime(at: string | undefined, now = new Date()): string | undefined {
  if (!at) return undefined;
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return undefined;
  const today = d.toDateString() === now.toDateString();
  const opts: Intl.DateTimeFormatOptions = today
    ? { hour: '2-digit', minute: '2-digit' }
    : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' };
  try {
    return d.toLocaleString(locale, opts);
  } catch {
    return d.toLocaleString();
  }
}

function markLabel(m: MinimapMark, agent: string): string {
  const text = m.text || t('conversation.image');
  const time = markTime(m.at);
  if (m.role === 'user') return time ? t('conversation.minimap.userAt', { time, text }) : t('conversation.minimap.user', { text });
  return time ? t('conversation.minimap.agentAt', { agent, time, text }) : t('conversation.minimap.agent', { agent, text });
}

export interface MinimapProps {
  items: readonly Item[];
  layout: VirtualLayout;
  /** The list's scrolling element, whose part in view the rail shows. */
  scrollRef: RefObject<HTMLElement | null>;
  /** The agent's name, which its marks say. */
  agent: string;
  /** Earlier messages not loaded yet: whether they are loading; undefined
   * when there are none. */
  earlier?: 'idle' | 'loading';
  onLoadEarlier(): void;
  /** Shows the message of that item id. */
  onJump(id: string): void;
}

/** Minimum layout height change (px or 2% of total height) before the minimap
 * recomputes mark positions during live tail streaming. */
const STREAM_HEIGHT_THRESHOLD_PX = 80;
const STREAM_HEIGHT_THRESHOLD_RATIO = 0.02;

function sameMinimapProps(a: MinimapProps, b: MinimapProps): boolean {
  if (
    a.scrollRef !== b.scrollRef ||
    a.agent !== b.agent ||
    a.earlier !== b.earlier ||
    a.onLoadEarlier !== b.onLoadEarlier ||
    a.onJump !== b.onJump
  ) {
    return false;
  }
  if (a.items === b.items && a.layout === b.layout) return true;
  const n = b.items.length;
  if (n === 0 || a.items.length !== n) return false;
  if (a.layout.totalHeight <= 0 || b.layout.totalHeight <= 0) return false;
  if (a.layout.prefixVersion !== b.layout.prefixVersion) return false;
  if (itemsChangeIndex(a.items, b.items) < n - 1) return false;
  const aLast = a.items[n - 1];
  const bLast = b.items[n - 1];
  if (aLast.id !== bLast.id || aLast.kind !== bLast.kind) return false;
  const liveTail =
    (aLast.kind === 'message' || aLast.kind === 'thought') &&
    (bLast.kind === 'message' || bLast.kind === 'thought') &&
    aLast.live === true &&
    bLast.live === true;
  const runningToolTail =
    aLast.kind === 'tool' && bLast.kind === 'tool' && aLast.status === 'in_progress' && bLast.status === 'in_progress';
  if (!liveTail && !runningToolTail) return false;
  if (aLast.kind === 'message' && bLast.kind === 'message') {
    if (aLast.role !== bLast.role || aLast.at !== bLast.at || firstLine(aLast) !== firstLine(bLast)) return false;
  }
  const threshold = Math.max(STREAM_HEIGHT_THRESHOLD_PX, a.layout.totalHeight * STREAM_HEIGHT_THRESHOLD_RATIO);
  return Math.abs(b.layout.totalHeight - a.layout.totalHeight) < threshold;
}

export const Minimap = memo(function Minimap({ items, layout, scrollRef, agent, earlier, onLoadEarlier, onJump }: MinimapProps) {
  const marks = useMemo(() => minimapMarks(items, layout), [items, layout]);
  const rootRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  /** The rail item the Tab key reaches (roving focus): a mark's id or EARLIER. */
  const [current, setCurrent] = useState<string | undefined>(undefined);
  /** The mark whose tooltip shows. */
  const [tip, setTip] = useState<string | undefined>(undefined);

  const hasEarlier = earlier !== undefined;
  const hasEarlierRef = useRef(hasEarlier);
  useLayoutEffect(() => {
    hasEarlierRef.current = hasEarlier;
  });

  // The part in view, and whether there is more than it (data-fits, which
  // the rail is drawn with until it is known): written straight to the rail
  // as the list scrolls or changes size, never drawn by React, and after a
  // change of the conversation once it is painted, so that its reads find
  // the layout done.
  const update = useCallback(() => {
    const el = scrollRef.current;
    const root = rootRef.current;
    const view = viewRef.current;
    if (!el || !root || !view) return;
    const sh = el.scrollHeight;
    const ch = el.clientHeight;
    root.toggleAttribute('data-fits', sh <= ch + 1 && !hasEarlierRef.current);
    if (sh <= 0) return;
    view.style.top = `${(el.scrollTop / sh) * 100}%`;
    view.style.height = `${Math.min(1, ch / sh) * 100}%`;
  }, [scrollRef]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.addEventListener('scroll', update, { passive: true });
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(update);
      ro.observe(el);
      if (el.firstElementChild) ro.observe(el.firstElementChild);
    }
    return () => {
      el.removeEventListener('scroll', update);
      ro?.disconnect();
    };
  }, [scrollRef, update]);
  // Each change of the conversation may change what is in view.
  useEffect(update, [update, items, layout, hasEarlier]);

  const roving = current === EARLIER ? (hasEarlier ? EARLIER : undefined) : marks.some((m) => m.id === current) ? current : undefined;
  const tabStop = roving ?? marks.at(-1)?.id ?? (hasEarlier ? EARLIER : undefined);

  const markButtons = useMemo(
    () =>
      marks.map((m) => (
        <button
          key={m.id}
          type="button"
          className="conv-minimap-mark"
          data-mark={m.id}
          data-role={m.role}
          style={{ top: `${m.pos * 100}%` }}
          tabIndex={m.id === tabStop ? 0 : -1}
          aria-label={markLabel(m, agent)}
        />
      )),
    [marks, tabStop, agent],
  );

  const markOf = (target: EventTarget | null): string | undefined =>
    isDomElement(target) ? (target.closest('[data-mark]')?.getAttribute('data-mark') ?? undefined) : undefined;

  const onClick = (e: MouseEvent) => {
    const id = markOf(e.target);
    if (id) onJump(id);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button'));
    const at = buttons.indexOf(e.target as HTMLButtonElement);
    if (at < 0) return;
    let to: number;
    if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') to = Math.max(0, at - 1);
    else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') to = Math.min(buttons.length - 1, at + 1);
    else if (e.key === 'Home') to = 0;
    else if (e.key === 'End') to = buttons.length - 1;
    else return;
    e.preventDefault();
    buttons[to].focus();
  };
  const onFocus = (e: FocusEvent) => {
    const target = e.target as Element;
    const id = markOf(target);
    setCurrent(id ?? (target.hasAttribute('data-earlier') ? EARLIER : undefined));
    setTip(id);
  };
  const onBlur = (e: FocusEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setTip(undefined);
  };

  // No message loaded (yet): nothing to mark; the list has its own button
  // for earlier messages.
  if (marks.length === 0) return null;

  const tipMark = tip === undefined ? undefined : marks.find((m) => m.id === tip);
  const tipTime = markTime(tipMark?.at);

  return (
    <div ref={rootRef} className="conv-minimap" data-fits="">
      <div
        className="conv-minimap-bar"
        role="toolbar"
        aria-orientation="vertical"
        aria-label={t('conversation.minimap.label')}
        onClick={onClick}
        onKeyDown={onKeyDown}
        onFocus={onFocus}
        onBlur={onBlur}
        onPointerOver={(e) => setTip(markOf(e.target))}
        onPointerLeave={() => setTip(undefined)}
      >
        {hasEarlier && (
          <Tooltip
            content={earlier === 'loading' ? undefined : t('conversation.loadEarlier')}
            disabledReason={earlier === 'loading' ? { text: t('conversation.loadingEarlier') } : undefined}
            placement="left"
          >
            <button
              type="button"
              className="conv-minimap-earlier"
              data-earlier=""
              tabIndex={tabStop === EARLIER ? 0 : -1}
              aria-label={earlier === 'loading' ? t('conversation.loadingEarlier') : t('conversation.loadEarlier')}
              aria-busy={earlier === 'loading' || undefined}
              onClick={onLoadEarlier}
              {...disabledTriggerProps(earlier === 'loading' && { text: t('conversation.loadingEarlier') })}
            >
              <ChevronsUp aria-hidden />
            </button>
          </Tooltip>
        )}
        <div className="conv-minimap-track">
          <div ref={viewRef} className="conv-minimap-view" aria-hidden="true" />
          {markButtons}
          {tipMark && (
            <div
              className="conv-minimap-tip"
              aria-hidden="true"
              data-edge={tipMark.pos < TIP_EDGE ? 'top' : tipMark.pos > 1 - TIP_EDGE ? 'bottom' : undefined}
              style={{ top: `${tipMark.pos * 100}%` }}
            >
              <span className="conv-minimap-tip-head">
                {tipMark.role === 'user' ? t('conversation.you') : agent}
                {tipTime && <span className="conv-minimap-tip-time">{tipTime}</span>}
              </span>
              <span className="conv-minimap-tip-text">{tipMark.text || t('conversation.image')}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}, sameMinimapProps);

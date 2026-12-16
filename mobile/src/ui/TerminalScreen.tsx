// A terminal's page body: the desktop app's terminal emulator (packages/terminal/src/vt:
// Ghostty's libghostty-vt as WebAssembly, drawn with WebGL2, else Canvas 2D)
// on the phone's stream of the terminal (terminal/link.ts), edge to edge in
// the terminal palette, over the key bar (KeyBar.tsx). It is a chunk of its
// own, loaded with the first terminal shown; its bar is the session page's
// (SessionPages.tsx).
//
// A terminal another client sizes is shown at its own size, which the phone
// leaves as it is, across the screen's width but in text no smaller than a
// readable size (terminal/fit.ts): wider than the screen, the view follows
// its cursor, also when the keyboard takes half the screen, until a finger
// moves the view (and again once the user types). Fingers move through it,
// zoom it and select its text (terminal/gestures.ts). "Fit to phone" (the
// page's bar while the terminal is larger than the screen, and the session's
// menu, terminal/view.ts) sizes it to the phone until the user restores it
// or leaves the page, which gives back the size it had. The emulator draws
// its output itself: nothing of the app is drawn again for it. A view laid
// over it (the coding agent's preview, ui/terminalPreview.tsx) may take the
// whole screen, and the key bar with it.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { hasMessage, t as webT } from '@workspace/session-i18n';
import { registerPane } from '@workspace/terminal/panes';
import { whenTermFont } from '@workspace/terminal/fonts';
import { ErrorState } from '@workspace/ui/States';
import { loadVt } from '@workspace/terminal/vt/module';
import { TermPane } from '@workspace/terminal/vt/pane';
import { resetSharedWebGLHost } from '@workspace/terminal/vt/sharedCanvas';
import type { ThemeKind } from '@workspace/terminal/vt/appearance';
import { useConnectionId } from '../app/context.ts';
import { resolveTheme, useAppearance } from '../app/appearance.ts';
import { t } from '../i18n/index.ts';
import type { MobileOpsClient } from '../ops/index.ts';
import { clientScopeSignal } from '@workspace/client-core/clientScope';
import { useMobileStore } from '../state/mobileStore.ts';
import { phoneAppearance, SCROLLBACK_LINES, TERMINAL_FONT_PX } from '../terminal/appearance.ts';
import { attachHistoryLines, clampFont, fitWidthFont, MAX_ZOOM, maxZoomFont, moreHistory, READABLE_FONT_PX } from '../terminal/fit.ts';
import { installGestures } from '../terminal/gestures.ts';
import type { BarSendKey } from '../terminal/keybar.ts';
import { barKeyInput, StickyModifiers } from '../terminal/keys.ts';
import { PhoneTermLink } from '../terminal/link.ts';
import { installSoftKeyboard } from '../terminal/softKeyboard.ts';
import { getRememberedTerminalFont, setFitted, terminalViewKey, setRememberedTerminalFont, useTerminalView } from '../terminal/view.ts';
import { errorText } from './errorText.ts';
import { KeyBar } from './KeyBar.tsx';
import { GestureHint, hintSeen } from './GestureHint.tsx';
import './terminal.css';

/** A size asked of the core is taken as the terminal's until it tells it,
 * at most this long. */
const EXPECT_MS = 3000;
/** The phone's own size is measured again once the space stops changing
 * (a keyboard opening, the phone turning) for this long. */
const FIT_SETTLE_MS = 150;
/** After a key, the view follows the cursor for this long. */
const FOLLOW_MS = 1500;
/** The DEC private mode of the cursor's visibility (DECTCEM). */
const CURSOR_VISIBLE = 25;

const links = new WeakMap<MobileOpsClient, PhoneTermLink>();

/** The phone's terminal stream over ops (one for the app). */
function linkFor(ops: MobileOpsClient): PhoneTermLink {
  let l = links.get(ops);
  if (!l) links.set(ops, (l = new PhoneTermLink(ops)));
  return l;
}

interface Size {
  readonly cols: number;
  readonly rows: number;
}

interface PhoneTerminalOptions {
  readonly ops: MobileOpsClient;
  readonly m: string;
  readonly terminal: string;
  readonly view: HTMLElement;
  readonly host: HTMLElement;
  readonly textarea: HTMLTextAreaElement;
  readonly mods: StickyModifiers;
  theme: ThemeKind;
  fontPx: number;
  readonly onClosed: (closed: { reason: string; code?: number } | undefined) => void;
  readonly onSelected: () => void;
  readonly onError: (message: string) => void;
  readonly onFailed: () => void;
  /** Told whether the terminal is larger than the screen (not sized by the
   * phone): what Fit to phone would change. */
  readonly onOverflow: (overflow: boolean) => void;
  /** Told that the user typed into the terminal (a key, the key bar, a paste). */
  readonly onTyped: () => void;
}

/** One terminal on the phone's screen: its pane, its size and text size,
 * the fingers and the keyboard on it. */
class PhoneTerminal {
  readonly pane: TermPane;
  private readonly o: PhoneTerminalOptions;
  private readonly link: PhoneTermLink;
  private readonly off: Array<() => void> = [];
  /** The phone sizes the terminal ("Fit to phone"). */
  private sizing = false;
  /** The text size the user zoomed to; null: the one that fits the width. */
  private userFont: number | null = null;
  private font = 0;
  /** The cell in CSS pixels. */
  private cell = { cw: 0, ch: 0 };
  private dpr = 1;
  /** The terminal's size before the phone sized it. */
  private prev?: Size;
  /** A size asked for that the core has not told yet. */
  private expected?: Size & { until: number };
  /** The history the next first paint asks for, and whether the core has no more. */
  private history = attachHistoryLines();
  private awaiting?: number;
  private exhausted = false;
  private followUntil = 0;
  /** The view follows the cursor: until a finger moves it, and again once
   * the user types. */
  private following = true;
  private overflow = false;
  private zoomFrom?: { font: number; fx: number; fy: number };
  private zoomFrame?: number;
  private zoomNext?: { scale: number; x: number; y: number };
  private settleTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(o: PhoneTerminalOptions) {
    this.o = o;
    this.userFont = getRememberedTerminalFont(o.m, o.terminal);
    this.link = linkFor(o.ops);
    this.link.onInputError = (err) => o.onError(errorText(err));
    const { m, terminal } = o;
    this.pane = new TermPane(
      o.host,
      null,
      o.textarea,
      {
        m,
        address: terminal,
        connection: this.link,
        onConnection: (fn) => this.link.onConnection(m, fn),
        onProgram: (fn) => {
          const pidOf = () => {
            const r = useMobileStore.getState().terminalRecords[m]?.[terminal];
            return r && r.state === 'live' && typeof r.pid === 'number' ? r.pid : undefined;
          };
          let pid = pidOf();
          fn(pid);
          return useMobileStore.subscribe(() => {
            const now = pidOf();
            if (now === pid) return;
            pid = now;
            fn(now);
          });
        },
        appKey: () => false,
        activate: () => {},
        linkContext: () => ({ m, pane: terminal }),
        mathHover: () => false,
        copyOnSelect: () => false,
        scrollback: () => SCROLLBACK_LINES,
        history: () => this.history,
        sizing: () => this.sizing,
        setTitle: () => {},
        onFind: () => {},
        onClosed: (reason, code) => o.onClosed({ reason, code }),
        onReopen: () => o.onClosed(undefined),
        onBell: () => {},
        onScroll: (bar) => this.scrolled(bar),
        onCell: (cw, ch) => {
          this.cell = { cw, ch };
          const dpr = window.devicePixelRatio || 1;
          if (dpr !== this.dpr) {
            // The pixel ratio changed (a zoom of the page): the text size
            // that fits is another.
            this.dpr = dpr;
            queueMicrotask(() => this.apply());
          }
          this.layout();
        },
        onRenderer: (kind) => {
          o.host.dataset.renderer = kind;
        },
        onAttached: () => {
          useMobileStore.getState().markInboxSeenLocal(`term:${m}:${terminal}`);
        },
        remoteSize: () => this.remote(),
      },
      phoneAppearance(o.theme, o.fontPx),
    );
    this.dpr = window.devicePixelRatio || 1;
    loadVt().catch(() => o.onFailed());
    // The terminal's size and program as the core tells them.
    let size = this.remote();
    this.off.push(
      useMobileStore.subscribe(() => {
        const now = this.remote();
        if (now?.cols === size?.cols && now?.rows === size?.rows) return;
        size = now;
        this.apply();
      }),
    );
    this.off.push(
      installSoftKeyboard(o.textarea, {
        pane: () => (this.disposed ? undefined : this.pane),
        mods: o.mods,
        onKey: () => this.typed(),
      }),
    );
    this.off.push(
      installGestures({
        viewport: o.view,
        rowHeight: () => this.cell.ch,
        wheel: (lines, x, y) => this.pane.wheel(lines, x, y),
        select: (phase, x, y) => this.pane.select(phase, x, y),
        hasSelection: () => !!this.pane.term?.hasSelection,
        clearSelection: () => this.pane.clearSelection(),
        tap: () => this.pane.focus(),
        zoom: (phase, scale, x, y) => this.zoom(phase, scale, x, y),
        selected: () => o.onSelected(),
        moved: () => {
          this.following = false;
        },
      }),
    );
    // The space the terminal has: a keyboard, the phone turned.
    const ro = new ResizeObserver(() => this.viewResized());
    ro.observe(o.view);
    this.off.push(() => ro.disconnect());
    // A key of a desktop keyboard (the pane's own) follows the cursor too.
    const onKeydown = () => this.typed();
    o.textarea.addEventListener('keydown', onKeydown);
    this.off.push(() => o.textarea.removeEventListener('keydown', onKeydown));
    // Where the cursor goes (the pane keeps the textarea on it), the view
    // follows while the user types.
    const mo = new MutationObserver(() => this.followCursor());
    mo.observe(o.textarea, { attributes: true, attributeFilter: ['style'] });
    this.off.push(() => mo.disconnect());
    const offFont = whenTermFont(phoneAppearance(o.theme, o.fontPx).fontWeight, () => this.apply(true));
    this.off.push(offFont);
    this.apply();
  }

  /** The terminal's size: the one asked for until the core tells it, else
   * the core's. */
  private remote(): Size | undefined {
    const r = useMobileStore.getState().terminalRecords[this.o.m]?.[this.o.terminal];
    const told =
      r && typeof r.cols === 'number' && typeof r.rows === 'number' && r.cols > 0 && r.rows > 0
        ? { cols: r.cols, rows: r.rows }
        : undefined;
    const e = this.expected;
    if (e) {
      if ((told && told.cols === e.cols && told.rows === e.rows) || Date.now() > e.until) this.expected = undefined;
      else return { cols: e.cols, rows: e.rows };
    }
    return told;
  }

  /** The text size that shows the terminal across the width, no smaller
   * than a readable one; the user's zoom, and the bounds of that zoom (down
   * to the whole width). */
  private viewFont(): number {
    const r = this.remote();
    const a = phoneAppearance(this.o.theme, this.o.fontPx);
    const width = this.o.view.clientWidth;
    const fit = r && width > 0 ? fitWidthFont(a, r.cols, width, this.dpr, this.o.fontPx) : this.o.fontPx;
    if (this.userFont === null) return Math.max(fit, Math.min(READABLE_FONT_PX, this.o.fontPx));
    const hi = r ? maxZoomFont(a, r.cols, r.rows, this.dpr, this.o.fontPx) : this.o.fontPx * MAX_ZOOM;
    return clampFont(this.userFont, Math.min(fit, this.o.fontPx), hi);
  }

  /** Draws at the text size and size the mode asks for. */
  apply(forceMetrics = false): void {
    if (this.disposed) return;
    this.font = this.sizing ? this.o.fontPx : this.viewFont();
    this.pane.setAppearance(phoneAppearance(this.o.theme, this.font), forceMetrics ? { forceMetrics } : undefined);
    this.layout();
    this.pane.remeasure();
  }

  /** The host's size: the terminal's grid in cells (shown whole), or the
   * space the phone has (sizing it). */
  private layout(): void {
    const s = this.o.host.style;
    if (this.sizing) {
      s.width = `${this.o.view.clientWidth}px`;
      s.height = `${this.o.view.clientHeight}px`;
      this.overflowed(false);
      return;
    }
    const r = this.remote();
    if (!r || !this.cell.cw) return;
    const w = r.cols * this.cell.cw;
    const h = r.rows * this.cell.ch;
    s.width = `${w}px`;
    s.height = `${h}px`;
    const view = this.o.view;
    this.overflowed(w > view.clientWidth + this.cell.cw || h > view.clientHeight + this.cell.ch);
    this.followCursor();
  }

  private overflowed(now: boolean): void {
    if (now === this.overflow) return;
    this.overflow = now;
    this.o.onOverflow(now);
  }

  setTheme(theme: ThemeKind): void {
    if (theme === this.o.theme) return;
    this.o.theme = theme;
    this.apply();
  }

  setFontPx(px: number): void {
    if (px === this.o.fontPx) return;
    this.o.fontPx = px;
    this.apply();
  }

  /** Sizes the terminal to the phone, or gives it back the size it had. */
  setSizing(on: boolean): void {
    if (on === this.sizing || this.disposed) return;
    if (on) {
      this.prev = this.remote();
      this.sizing = true;
    } else {
      this.giveBack(true);
      this.sizing = false;
    }
    this.apply();
  }

  /** Asks the core for the size the terminal had before the phone sized it. */
  private giveBack(interactive = false): void {
    const prev = this.prev;
    this.prev = undefined;
    if (!prev || !this.o.ops.connected) return;
    this.expected = { ...prev, until: Date.now() + EXPECT_MS };
    try {
      void this.o.ops
        .call('terminal.resize', { machineId: this.o.m, terminal: this.o.terminal, cols: prev.cols, rows: prev.rows })
        .promise.then(
          (r) => {
            if (interactive && !this.disposed && !r.ok) this.o.onError(errorText(r.error));
          },
          (err: unknown) => {
            if (interactive && !this.disposed) this.o.onError(errorText(err));
          },
        );
    } catch (err) {
      if (interactive && !this.disposed) this.o.onError(errorText(err));
    }
  }

  private viewResized(): void {
    if (this.sizing) {
      // Once the space settles: one size for the program, not one a frame.
      clearTimeout(this.settleTimer);
      this.settleTimer = setTimeout(() => {
        this.layout();
        this.followCursor(true);
      }, FIT_SETTLE_MS);
    } else this.apply();
    this.followCursor(true);
  }

  private typed(): void {
    this.o.onTyped();
    this.following = true;
    this.followUntil = performance.now() + FOLLOW_MS;
  }

  /** Brings the cursor into view: while the view follows it, while the user
   * types, and when the space changed (a keyboard opening, the phone
   * turning). A cursor the program hid (DECTCEM, a full-screen program's
   * list) is not followed: the view stays where it is. */
  private followCursor(always = false): void {
    if (!always && !this.following && performance.now() > this.followUntil) return;
    if (this.pane.term && !this.pane.term.mode(CURSOR_VISIBLE)) return;
    const view = this.o.view;
    const ta = this.o.textarea;
    const top = ta.offsetTop;
    const bottom = top + Math.max(ta.offsetHeight, this.cell.ch);
    const left = ta.offsetLeft;
    if (top < view.scrollTop) view.scrollTop = top;
    else if (bottom > view.scrollTop + view.clientHeight) view.scrollTop = bottom - view.clientHeight;
    if (left < view.scrollLeft) view.scrollLeft = Math.max(0, left - view.clientWidth / 4);
    else if (left + this.cell.cw > view.scrollLeft + view.clientWidth) view.scrollLeft = left - (view.clientWidth * 3) / 4;
  }

  /** At the top of the history that came, more is asked for: the pane
   * attaches again with it, keeping its view where it was. */
  private scrolled(bar: { total: number; offset: number; len: number }): void {
    const above = bar.total - bar.len;
    if (this.awaiting !== undefined) {
      if (above < this.awaiting) this.exhausted = true;
      this.awaiting = undefined;
    }
    if (bar.offset > 0 || above <= 0 || this.exhausted || this.pane.term?.altScreen) return;
    const next = moreHistory(this.history);
    if (next === undefined) return;
    const was = this.history;
    this.history = next;
    this.awaiting = next;
    setTimeout(() => {
      if (this.disposed || this.pane.reattach()) return;
      this.history = was;
      this.awaiting = undefined;
    }, 0);
  }

  /** Two fingers: the text grows or shrinks with their distance, keeping
   * what is between them there. */
  private zoom(phase: 'start' | 'move' | 'end', scale: number, x: number, y: number): void {
    if (this.sizing) return;
    const view = this.o.view;
    const host = this.o.host;
    if (phase === 'start') {
      const r = view.getBoundingClientRect();
      this.zoomFrom = {
        font: this.font,
        fx: (view.scrollLeft + x - r.left) / Math.max(1, host.offsetWidth),
        fy: (view.scrollTop + y - r.top) / Math.max(1, host.offsetHeight),
      };
      return;
    }
    if (phase === 'end') {
      this.zoomFrom = undefined;
      if (this.userFont !== null) setRememberedTerminalFont(this.o.m, this.o.terminal, this.font || this.userFont);
      return;
    }
    this.zoomNext = { scale, x, y };
    this.zoomFrame ??= requestAnimationFrame(() => {
      this.zoomFrame = undefined;
      const z = this.zoomFrom;
      const next = this.zoomNext;
      if (!z || !next || this.disposed) return;
      this.userFont = z.font * next.scale;
      const before = this.font;
      this.apply();
      setRememberedTerminalFont(this.o.m, this.o.terminal, this.font);
      if (this.font === before && next.scale !== 1) return;
      const r = view.getBoundingClientRect();
      view.scrollLeft = z.fx * host.offsetWidth - (next.x - r.left);
      view.scrollTop = z.fy * host.offsetHeight - (next.y - r.top);
    });
  }

  /** Pastes text as the program asked for pastes. */
  paste(text: string): void {
    this.pane.paste(text);
    this.typed();
  }

  /** Sends a key of the bar with the modifiers it holds. */
  key(k: BarSendKey, repeat: boolean): void {
    const held = this.o.mods.held();
    for (const e of k.events) {
      const input = barKeyInput(e, held, repeat);
      if (input) this.pane.key(input);
    }
    if (!repeat) this.o.mods.consume();
    this.typed();
  }

  dispose(): void {
    if (this.disposed) return;
    if (this.sizing) this.giveBack();
    this.disposed = true;
    clearTimeout(this.settleTimer);
    if (this.zoomFrame !== undefined) cancelAnimationFrame(this.zoomFrame);
    for (const off of this.off.splice(0)) off();
    if (this.link.onInputError) this.link.onInputError = undefined;
    this.pane.dispose();
    // The page's one terminal: its WebGL2 canvas goes with it.
    resetSharedWebGLHost(document);
  }
}

/** How a program's terminal ended, in words (the web UI's). */
function closedText(closed: { reason: string; code?: number }): string {
  if (closed.code !== undefined) return webT('term.exitedCode', { code: closed.code });
  const key = `term.closed.${closed.reason}`;
  return hasMessage(key) ? webT(key) : webT('term.closed.other', { reason: closed.reason });
}

export interface TerminalScreenProps {
  readonly ops: MobileOpsClient;
  readonly machineId: string;
  readonly terminal: string;
  /** The terminal's name, for the screen's label. */
  readonly title: string;
  readonly connected: boolean;
  /** Tells of a failure (an input the Hub refused, a paste that failed). */
  readonly onError: (message: string | null) => void;
  /** A view laid over the terminal (it takes its own touches: [data-term-overlay]). */
  readonly overlay?: ReactNode;
  /** A line over the terminal (the agent waits in it). */
  readonly banner?: ReactNode;
  /** Whether the key bar shows (default: it does; not while the overlay
   * takes the whole screen and the keyboard is its field's). */
  readonly keys?: boolean;
  /** Told whether the terminal is larger than the screen. */
  readonly onOverflow?: (overflow: boolean) => void;
  /** Told that the user typed into the terminal. */
  readonly onTyped?: () => void;
}

export function TerminalScreen({
  ops,
  machineId,
  terminal,
  title,
  connected,
  onError,
  overlay,
  banner,
  keys = true,
  onOverflow,
  onTyped,
}: TerminalScreenProps) {
  const viewRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const ctlRef = useRef<PhoneTerminal | undefined>(undefined);
  const mods = useMemo(() => new StickyModifiers(), []);
  const theme = useAppearance((s) => resolveTheme(s.appearance.theme, s.systemDark));
  const fontPx = useAppearance((s) => TERMINAL_FONT_PX[s.appearance.terminalFont]);
  const visit = useMobileStore(() => clientScopeSignal());
  const key = terminalViewKey(machineId, terminal);
  const fitted = useTerminalView((s) => !!s.fitted[key]);
  const [closed, setClosed] = useState<{ reason: string; code?: number }>();
  const [selection, setSelection] = useState<'shown' | 'copied' | 'failed'>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const live = useRef({ theme, fontPx, onError, onOverflow, onTyped });
  live.current = { theme, fontPx, onError, onOverflow, onTyped };

  useEffect(() => {
    if (visit.aborted) return;
    const ctl = new PhoneTerminal({
      ops,
      m: machineId,
      terminal,
      view: viewRef.current!,
      host: hostRef.current!,
      textarea: taRef.current!,
      mods,
      theme: live.current.theme,
      fontPx: live.current.fontPx,
      onClosed: setClosed,
      onSelected: () => {
        hintSeen('terminal');
        setSelection('shown');
      },
      onError: (msg) => live.current.onError(msg),
      onFailed: () => setFailed(true),
      onOverflow: (o) => live.current.onOverflow?.(o),
      onTyped: () => live.current.onTyped?.(),
    });
    ctlRef.current = ctl;
    const pane = ctl.pane;
    const off = registerPane(machineId, terminal, {
      focus: () => pane.focus(),
      type: (text) => pane.type(text),
      paste: (text) => ctl.paste(text),
      send: (bytes) => pane.send(bytes),
      canSend: () => pane.canSend(),
      openFind: () => {},
      screenText: () => pane.screenText(),
    });
    const close = () => {
      visit.removeEventListener('abort', close);
      off();
      ctl.dispose();
      ctlRef.current = undefined;
      mods.reset();
      setFitted(key, false);
    };
    visit.addEventListener('abort', close, { once: true });
    return close;
  }, [ops, machineId, terminal, mods, attempt, key, visit]);

  // Covered by a view that takes the whole screen (the agent's preview):
  // the terminal gives the keyboard up, so nothing typed goes to it unseen.
  useEffect(() => {
    if (!keys && taRef.current && taRef.current === document.activeElement) taRef.current.blur();
  }, [keys]);
  useEffect(() => ctlRef.current?.setTheme(theme), [theme]);
  useEffect(() => ctlRef.current?.setFontPx(fontPx), [fontPx]);
  useEffect(() => ctlRef.current?.setSizing(fitted), [fitted, attempt]);

  // A held key belongs to the original terminal and connection, even
  // when a replacement link arrives before React paints a disabled bar.
  const connection = useConnectionId(ops);
  const press = useCallback(
    (k: BarSendKey, repeat: boolean) => {
      if (connection && ops.connectionId === connection && !visit.aborted) ctlRef.current?.key(k, repeat);
    },
    [ops, connection, visit, key, attempt],
  );

  const paste = () => {
    if (!navigator.clipboard?.readText) {
      onError(t('terminal.pasteFailed'));
      return;
    }
    const id = ops.connectionId;
    const ctl = ctlRef.current;
    navigator.clipboard.readText().then(
      (text) => {
        if (text && id && id === ops.connectionId && ctl === ctlRef.current) ctl?.paste(text);
      },
      () => onError(t('terminal.pasteFailed')),
    );
  };

  const copySelection = () => {
    const pane = ctlRef.current?.pane;
    const text = pane?.selectionText();
    if (!pane || !text) return setSelection(undefined);
    navigator.clipboard?.writeText(text).then(
      () => {
        setSelection('copied');
        pane.clearSelection();
        setTimeout(() => setSelection((s) => (s === 'copied' ? undefined : s)), 1200);
      },
      () => setSelection('failed'),
    );
  };

  return (
    <div className="m-term">
      {banner}
      {/* What lies over the terminal stays put while the terminal moves under it. */}
      <div className="m-term-stage">
        <div ref={viewRef} className="m-term-view" aria-label={t('terminal.screenLabel', { name: title })}>
          <div ref={hostRef} className="term-host m-term-host" data-sizing={fitted || undefined}>
            <textarea
              ref={taRef}
              className="term-input"
              aria-label={t('terminal.input')}
              autoCapitalize="off"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="enter"
              tabIndex={0}
            />
          </div>
        </div>
        {overlay}
        {!selection && !closed && !failed && (
          <GestureHint id="terminal" className="m-term-hint">
            {t('hint.terminal')}
          </GestureHint>
        )}
        {selection && (
          <div className="m-term-selection" role="status">
            <span>
              {selection === 'copied' ? t('session.copied') : selection === 'failed' ? t('session.copyFailed') : t('terminal.selected')}
            </span>
            {selection !== 'copied' && (
              <>
                <button type="button" className="sm" onClick={copySelection}>
                  {t('terminal.copy')}
                </button>
                <button
                  type="button"
                  className="sm ghost"
                  onClick={() => {
                    ctlRef.current?.pane.clearSelection();
                    setSelection(undefined);
                  }}
                >
                  {t('terminal.clearSelection')}
                </button>
              </>
            )}
          </div>
        )}
        {closed && (
          <div className="m-term-ended" role="status">
            {closedText(closed)}
          </div>
        )}
        {failed && (
          <div className="m-term-failed">
            <ErrorState
              onRetry={() => {
                setFailed(false);
                setAttempt((n) => n + 1);
              }}
            >
              {t('terminal.unavailable')}
            </ErrorState>
          </div>
        )}
      </div>
      {keys && (
        <KeyBar
          mods={mods}
          disabled={!connected || !connection}
          onKey={press}
          onAction={(action) => (action === 'paste' ? paste() : taRef.current?.blur())}
        />
      )}
    </div>
  );
}

// Terminal Advanced Preview Roll-Down Curtain (PLAN.md §11.1).
//
// Mounts inside .term-host as a zero-layout-impact absolute overlay so the
// underlying terminal ALWAYS keeps its original width, height, and PTY cols/rows.
// - 3 states: `cli` (collapsed pull-down pill), `split` (top overlay, terminal
//   keeps keyboard focus), `fullscreen` (full overlay + bottom "Send to terminal"
//   input bar using bracketed paste + 250ms Enter + state recheck, refusing a
//   screen that ends in a selection list or dialog, with the transcript's and
//   the sent prompts on ArrowUp: conversation/inputHistory.ts).
// - Smooth pointer drag + magnetic edge snap + spring release (respects
//   `prefers-reduced-motion`). The curtain's height is a CSS variable of the
//   layer (--tp-f, the fraction of the pane it covers) written each frame
//   without drawing the component again; the pull pill and the curtain's
//   bottom handle ride its edge, so what was pressed stays under the pointer
//   and one of them is always there (the pill while the curtain is, or is
//   about to be, folded; the handle while it is open).
// - Switch Agent Preview Layout (cycle.ts, Cmd+Shift+V in the desktop app on
//   macOS) steps through the forms from the keyboard.
// - Auto-slides up to `cli` (and focuses terminal) whenever the agent enters
//   `blocked` state so confirmation prompts are immediately exposed.
// - Strict ambiguity rule: NEVER guesses or fetches a transcript when the
//   terminal's session is ambiguous; renders an explicit localized hint instead.
import { AlertTriangle, ChevronDown, MessagesSquare, SendHorizontal } from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Conversation } from '../../conversation/Conversation';
import { useInputHistory } from '../../conversation/inputHistory';
import { agentKind } from '../../conversation/kinds';
import { t, type MessageKey } from '../../i18n';
import { isCommandKey } from '../../keymap';
import { agentOf, agentStatus, confirmedAgentSession, isAmbiguousSession } from '../../lib/machine';
import { activeChatTarget, switchActiveCliToChat } from '../../plugins/agents/switchToChat';
import { useSettings } from '../../settings';
import { paneHandle } from '../../state/panes';
import { DragClass } from '../../drag';
import { useStore } from '../../state/store';
import { terms, useTerms } from '../../state/terms';
import { AgentIcon } from '../AgentIcon';
import { cyclePreview, hasCurtain, PREVIEW_CYCLE_COMMAND, takeSendFocus } from './cycle';
import { sendToTerminal, type SendRejectReason } from './sendToTerminal';
import { animateSpring, resolveSnapTarget, SNAP_CLOSE_THRESHOLD } from './spring';
import { CurtainMode, DEFAULT_SPLIT_RATIO, previewKey, useTerminalPreviewState } from './state';
import { createTranscriptSource, TranscriptCode, type TranscriptSource, type TranscriptSourceOptions } from './transcript';
import './terminalPreview.css';

export interface TerminalPreviewCurtainProps {
  m: string;
  terminal: string;
  focused: boolean;
  shown: boolean;
  /** Optional override for tests (custom tail fetcher / poll interval). */
  sourceOptions?: TranscriptSourceOptions;
  /** Optional override for tests (Enter delay ms). */
  enterDelayMs?: number;
}

/** The layer's CSS variable of the fraction of the pane the curtain covers
 * (terminalPreview.css). */
export const FRACTION_VAR = '--tp-f';
/** The labels of the forms' buttons, in the cycle's order (CurtainMode). */
const MODE_LABELS: Readonly<Record<CurtainMode, MessageKey>> = {
  [CurtainMode.Cli]: 'agents.preview.mode.cli',
  [CurtainMode.Split]: 'agents.preview.mode.split',
  [CurtainMode.Fullscreen]: 'agents.preview.mode.fullscreen',
};
/** Below this fraction of the pane the curtain is not drawn (folded). */
const DRAWN_FRACTION = 0.005;
/** How long after the pointer's last move its speed is gone, at a release. */
const RELEASE_IDLE_MS = 80;

function fractionForMode(mode: CurtainMode, splitRatio: number): number {
  if (mode === CurtainMode.Cli) return 0;
  if (mode === CurtainMode.Fullscreen) return 1;
  return splitRatio;
}

function sendErrorText(reason: SendRejectReason, agent: string): string {
  switch (reason) {
    case 'blocked':
      return t('agents.preview.sendBlocked');
    case 'menu':
      return t('agents.preview.sendMenu', { agent });
    case 'view_only':
      return t('agents.preview.sendViewOnly');
    case 'not_live':
    case 'no_handle':
      return t('agents.preview.sendNotLive');
    default:
      return t('agents.preview.sendFailed');
  }
}

export const TerminalPreviewCurtain = memo(function TerminalPreviewCurtain(props: TerminalPreviewCurtainProps) {
  const { m, terminal } = props;
  const agentsOn = useSettings((s) => s.values['plugins.agents.enabled']?.value !== false);
  const record = useTerms((s) => s.machines[m]?.terminals[terminal]);
  const agent = agentOf(record);

  if (!agentsOn || !hasCurtain(record) || !agent) {
    return null;
  }

  return <TerminalPreviewCurtainInner {...props} agent={agent} />;
});

interface InnerProps extends TerminalPreviewCurtainProps {
  agent: string;
}

function TerminalPreviewCurtainInner({ m, terminal, shown, agent, sourceOptions, enterDelayMs }: InnerProps) {
  const layerRef = useRef<HTMLDivElement>(null);
  const cancelSpringRef = useRef<(() => void) | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startY: number;
    startFrac: number;
    lastY: number;
    lastTime: number;
    velFracPerSec: number;
    moved: boolean;
    /** The mode a press without a drag selects (the pill's split). */
    click?: CurtainMode;
    /** Removes the drag's window listeners. */
    off: () => void;
  } | null>(null);

  const key = previewKey(m, terminal);
  const paneState = useTerminalPreviewState((s) => s.panes[key]);
  const setMode = useTerminalPreviewState((s) => s.setMode);
  const setSplitRatio = useTerminalPreviewState((s) => s.setSplitRatio);

  const mode: CurtainMode = paneState?.mode ?? CurtainMode.Cli;
  const splitRatio = paneState?.splitRatio ?? DEFAULT_SPLIT_RATIO;

  const record = useTerms((s) => s.machines[m]?.terminals[terminal]);
  const viewOnly = useStore((s) => s.viewOnly);
  const chatOn = useSettings((s) => s.values['plugins.chat.enabled']?.value !== false);

  const status = agentStatus(record);
  const ambiguous = isAmbiguousSession(record);
  const confirmed = confirmedAgentSession(record);
  const switchTarget = activeChatTarget(record);

  // The fraction (0..1) of the pane the curtain covers, and how fast it
  // moves, while dragged or settling: written to the layer's --tp-f each
  // frame (applyFraction), not drawn by React. React draws again only when
  // the curtain starts or stops being drawn (drawn).
  const targetFraction = fractionForMode(mode, splitRatio);
  const fracRef = useRef(targetFraction);
  const velRef = useRef(0);
  const [initialFraction] = useState(targetFraction);
  const [drawn, setDrawn] = useState(targetFraction > DRAWN_FRACTION);
  const drawnRef = useRef(drawn);
  const [dragging, setDragging] = useState(false);
  // While dragged: whether a release here folds the curtain (the pill shows).
  const [dragFolds, setDragFolds] = useState(false);
  const [blockedAutoHidden, setBlockedAutoHidden] = useState(false);

  // Fullscreen "Send to terminal" composer state.
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<{ text: string; inTerminal: boolean } | undefined>(undefined);
  const [switchingChat, setSwitchingChat] = useState(false);
  const sendAbortRef = useRef<AbortController | null>(null);
  const sendInputRef = useRef<HTMLTextAreaElement>(null);
  const caretRef = useRef<number | undefined>(undefined);
  // ArrowUp / ArrowDown recall the user's prompts of the transcript and
  // those sent from here (conversation/inputHistory.ts), by terminal.
  const inputs = useInputHistory(`terminal:${m}\n${terminal}`);
  const promptsRef = useRef<readonly string[]>([]);
  const onUserPrompts = useCallback((prompts: readonly string[]) => {
    promptsRef.current = prompts;
  }, []);
  useLayoutEffect(() => {
    const el = sendInputRef.current;
    const at = caretRef.current;
    if (!el || at === undefined) return;
    caretRef.current = undefined;
    el.setSelectionRange(at, at);
  }, [draft]);

  const applyFraction = useCallback((v: number, velocity: number) => {
    fracRef.current = v;
    velRef.current = velocity;
    layerRef.current?.style.setProperty(FRACTION_VAR, String(v));
    const now = v > DRAWN_FRACTION;
    if (now !== drawnRef.current) {
      drawnRef.current = now;
      setDrawn(now);
    }
  }, []);

  /** Where the running spring goes; undefined while none runs. */
  const springToRef = useRef<number | undefined>(undefined);
  /** Springs the curtain to `to`: from where it is, at the speed it has (a
   * running spring's, so one interrupted bends into the next) unless a
   * release gives one. A spring already going there goes on. */
  const animateTo = useCallback(
    (to: number, velocity?: number) => {
      if (velocity === undefined && springToRef.current === to) return;
      cancelSpringRef.current?.();
      springToRef.current = to;
      cancelSpringRef.current = animateSpring({
        from: fracRef.current,
        to,
        // 0 once a spring settled or a drag holds it.
        velocity: velocity ?? velRef.current,
        onUpdate: applyFraction,
        onComplete: () => {
          cancelSpringRef.current = null;
          springToRef.current = undefined;
        },
      });
    },
    [applyFraction],
  );
  const stopSpring = useCallback(() => {
    cancelSpringRef.current?.();
    cancelSpringRef.current = null;
    springToRef.current = undefined;
    velRef.current = 0;
  }, []);

  // Synchronize external mode/ratio changes (e.g. header toggle or store updates).
  useEffect(() => {
    if (dragging) return;
    animateTo(targetFraction);
  }, [targetFraction, dragging, animateTo]);

  // Cancel animations / pending sends / a drag under way on unmount.
  useEffect(
    () => () => {
      cancelSpringRef.current?.();
      sendAbortRef.current?.abort();
      dragRef.current?.off();
      dragRef.current = null;
    },
    [],
  );

  // Split mode keeps keyboard focus in the underlying terminal.
  useEffect(() => {
    if (mode === CurtainMode.Split && shown) {
      paneHandle(m, terminal)?.focus();
    }
  }, [mode, shown, m, terminal]);

  // Auto-slide-up when the detected agent transitions into `blocked` state so
  // the user immediately sees the CLI's confirmation prompt (without stealing
  // focus from an active tab when this terminal lives in a background tab).
  const prevStatusRef = useRef(status);
  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = status;
    if (status === 'blocked' && prev !== 'blocked' && mode !== CurtainMode.Cli) {
      setBlockedAutoHidden(true);
      setMode(m, terminal, CurtainMode.Cli);
      animateTo(0);
      if (shown) paneHandle(m, terminal)?.focus();
    } else if (status !== 'blocked' && blockedAutoHidden) {
      setBlockedAutoHidden(false);
    }
  }, [status, mode, shown, m, terminal, setMode, animateTo, blockedAutoHidden]);

  // Create transcript source ONLY when the curtain is open AND session is
  // unambiguously confirmed (NEVER on ambiguous/guess or collapsed `cli`).
  const isOpen = mode !== CurtainMode.Cli || drawn;
  const confirmedKind = confirmed?.kind;
  const confirmedSession = confirmed?.session;
  const shouldStream = isOpen && shown && !ambiguous && Boolean(confirmedKind && confirmedSession);

  const sourceOptsRef = useRef(sourceOptions);
  sourceOptsRef.current = sourceOptions;

  const source = useMemo<TranscriptSource | null>(() => {
    if (!shouldStream || !confirmedKind || !confirmedSession) return null;
    return createTranscriptSource(m, confirmedKind, confirmedSession, sourceOptsRef.current);
  }, [shouldStream, m, confirmedKind, confirmedSession]);

  const [sourceErr, setSourceErr] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (!source) {
      setSourceErr(undefined);
      return;
    }
    const off = source.subscribeError(setSourceErr);
    return () => {
      off();
      source.dispose();
    };
  }, [source]);

  const selectMode = useCallback(
    (nextMode: CurtainMode) => {
      setBlockedAutoHidden(false);
      setMode(m, terminal, nextMode);
      animateTo(fractionForMode(nextMode, splitRatio));
      if (nextMode === CurtainMode.Split || nextMode === CurtainMode.Cli) {
        paneHandle(m, terminal)?.focus();
      }
    },
    [m, terminal, setMode, animateTo, splitRatio],
  );

  const moveDrag = useCallback(
    (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      const hostH = layerRef.current?.getBoundingClientRect().height ?? 0;
      if (hostH <= 0) return;
      const dy = e.clientY - drag.startY;
      if (!drag.moved && Math.abs(dy) >= 4) {
        drag.moved = true;
        // The resize cursor wherever the pointer goes, and no text selected
        // on the way, as a split's bar has it (styles/base.css).
        layerRef.current?.ownerDocument.body.classList.add(DragClass.ResizingRow);
      }
      const nextFrac = Math.min(Math.max(drag.startFrac + dy / hostH, 0), 1);
      const now = performance.now();
      const dt = (now - drag.lastTime) / 1000;
      if (dt > 0.001) {
        const instVel = (e.clientY - drag.lastY) / hostH / dt;
        drag.velFracPerSec = drag.velFracPerSec * 0.4 + instVel * 0.6;
      }
      drag.lastY = e.clientY;
      drag.lastTime = now;
      // Written at once: a release may come before the next frame, and snaps
      // from here.
      applyFraction(nextFrac, 0);
      setDragFolds(nextFrac <= SNAP_CLOSE_THRESHOLD);
    },
    [applyFraction],
  );

  /** Ends the drag: a press without a drag selects its click mode, a drag
   * (or a cancelled press) snaps to the nearest mode. */
  const endDrag = useCallback(
    (e: PointerEvent, cancelled: boolean) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      drag.off();
      dragRef.current = null;
      setDragging(false);

      if (!drag.moved && drag.click && !cancelled) {
        selectMode(drag.click);
        return;
      }

      // A pointer held still before its release flicks nothing: the speed
      // it had fades within RELEASE_IDLE_MS, so the curtain does not leap.
      const idle = performance.now() - drag.lastTime;
      const velocity = drag.velFracPerSec * Math.max(0, 1 - idle / RELEASE_IDLE_MS);
      const snap = resolveSnapTarget(fracRef.current, velocity);
      if (snap.splitRatio !== undefined) {
        setSplitRatio(m, terminal, snap.splitRatio);
      }
      setMode(m, terminal, snap.mode);
      animateTo(snap.targetFraction, velocity);
      if (snap.mode === CurtainMode.Split || snap.mode === CurtainMode.Cli) {
        paneHandle(m, terminal)?.focus();
      }
    },
    [m, terminal, setMode, setSplitRatio, animateTo, selectMode],
  );
  const moveDragRef = useRef(moveDrag);
  moveDragRef.current = moveDrag;
  const endDragRef = useRef(endDrag);
  endDragRef.current = endDrag;

  // A drag from the pull pill or the curtain's bottom handle, which ride
  // the curtain's edge and stay under the pointer. It follows the pointer on
  // the window rather than on the element pressed, so a pointer that slips
  // off it (or out of the window) neither ends nor sticks the drag.
  const startDrag = useCallback(
    (e: React.PointerEvent<HTMLElement>, click?: CurtainMode) => {
      if (e.button !== 0 || dragRef.current) return;
      const hostH = layerRef.current?.getBoundingClientRect().height ?? 0;
      if (hostH <= 0) return;
      e.preventDefault();
      e.stopPropagation();
      // Caught where it is: the drag takes over from a spring under way.
      stopSpring();
      const win = e.currentTarget.ownerDocument.defaultView ?? window;
      const onMove = (ev: PointerEvent) => moveDragRef.current(ev);
      const onUp = (ev: PointerEvent) => endDragRef.current(ev, false);
      const onCancel = (ev: PointerEvent) => endDragRef.current(ev, true);
      win.addEventListener('pointermove', onMove);
      win.addEventListener('pointerup', onUp);
      win.addEventListener('pointercancel', onCancel);
      const now = performance.now();
      dragRef.current = {
        pointerId: e.pointerId,
        startY: e.clientY,
        startFrac: fracRef.current,
        lastY: e.clientY,
        lastTime: now,
        velFracPerSec: 0,
        moved: false,
        click,
        off: () => {
          win.removeEventListener('pointermove', onMove);
          win.removeEventListener('pointerup', onUp);
          win.removeEventListener('pointercancel', onCancel);
          win.document.body.classList.remove(DragClass.ResizingRow);
        },
      };
      setDragFolds(fracRef.current <= SNAP_CLOSE_THRESHOLD);
      setDragging(true);
    },
    [stopSpring],
  );

  const handleSend = useCallback(async () => {
    if (sending || !draft.trim()) return;
    setSending(true);
    setSendError(undefined);
    const ac = new AbortController();
    sendAbortRef.current = ac;
    try {
      const res = await sendToTerminal(m, terminal, draft, { signal: ac.signal, enterDelayMs });
      if (res.ok) {
        inputs.record(draft, promptsRef.current);
        setDraft('');
      } else if (res.reason && res.reason !== 'empty' && res.reason !== 'aborted') {
        setSendError({
          text: sendErrorText(res.reason, agentKind(agent)?.title ?? agent),
          inTerminal: res.reason === 'blocked' || res.reason === 'menu',
        });
      }
    } finally {
      if (sendAbortRef.current === ac) sendAbortRef.current = null;
      setSending(false);
    }
  }, [sending, draft, m, terminal, enterDelayMs, inputs, agent]);

  const handleSwitchToChat = useCallback(() => {
    if (!switchTarget || switchingChat || viewOnly) return;
    setSwitchingChat(true);
    void switchActiveCliToChat(m, terminal, switchTarget).finally(() => setSwitchingChat(false));
  }, [switchTarget, switchingChat, viewOnly, m, terminal]);

  const agentTitle = agentKind(agent)?.title ?? agent;
  const cwd = terms.directory(m, terminal);
  const base = useMemo(() => (cwd ? { m, dir: cwd } : undefined), [m, cwd]);

  // Full by Switch Agent Preview Layout: the keyboard goes to the Send to
  // Terminal bar, the terminal being out of sight (cycle.ts).
  useLayoutEffect(() => {
    if (mode === CurtainMode.Fullscreen && takeSendFocus(key)) sendInputRef.current?.focus({ preventScroll: true });
  }, [mode, key]);

  // The curtain is drawn while it is open or on its way (a spring, a drag).
  const curtainDrawn = mode !== CurtainMode.Cli || drawn;
  // The pill shows while the curtain is folded, or a drag would fold it: it
  // rides the curtain's edge, under the pointer that drags it, and slips
  // under the edge into the curtain's handle as the curtain opens.
  const pillShown = dragging ? dragFolds : mode === CurtainMode.Cli;

  return (
    <div
      ref={layerRef}
      className="tp-layer"
      data-curtain-mode={mode}
      data-dragging={dragging ? 'true' : 'false'}
      // Where the curtain starts; then applyFraction writes it each frame.
      style={{ [FRACTION_VAR]: initialFraction } as CSSProperties}
    >
      <button
        type="button"
        className="tp-pull-pill"
        data-term-overlay=""
        data-shown={pillShown ? 'true' : 'false'}
        aria-hidden={pillShown ? undefined : true}
        aria-label={t('agents.preview.open', { agent: agentTitle })}
        title={pillShown ? t('agents.preview.pullHint', { agent: agentTitle }) : undefined}
        tabIndex={-1}
        onPointerDown={(e) => pillShown && startDrag(e, CurtainMode.Split)}
      >
        <AgentIcon kind={agent} />
        <span>{agentTitle}</span>
        <ChevronDown aria-hidden />
      </button>

      {!curtainDrawn && blockedAutoHidden && (
        <div className="tp-blocked-toast" role="status" data-blocked-notice="true">
          <AlertTriangle size={12} aria-hidden />
          <span>{t('agents.preview.blockedHidden', { agent: agentTitle })}</span>
        </div>
      )}

      {curtainDrawn && (
        <section
          className="tp-curtain"
          // Its wheel, clicks and menu are its own, not the terminal's (vt/pane.ts).
          data-term-overlay=""
          data-curtain-mode={mode}
          aria-label={t('agents.preview.region', { agent: agentTitle })}
          onMouseDown={(e) => {
            // In split mode, clicking passive curtain chrome never steals focus from the CLI.
            if (mode === CurtainMode.Split && !(e.target as HTMLElement).closest('button, a, input, textarea, [tabindex]')) {
              e.preventDefault();
              paneHandle(m, terminal)?.focus();
            }
          }}
        >
          <header className="tp-bar">
            <div className="tp-bar-left">
              <AgentIcon kind={agent} />
              <span className="tp-bar-title">{agentTitle}</span>
              <span className="tp-bar-badge">{t('agents.preview.badge')}</span>
            </div>
            <div className="tp-bar-actions">
              {chatOn && !viewOnly && switchTarget && (
                <button
                  type="button"
                  className="tp-action-btn"
                  disabled={switchingChat}
                  tabIndex={-1}
                  title={t('agents.switchToChat.title', { agent: agentTitle })}
                  onClick={handleSwitchToChat}
                >
                  <MessagesSquare aria-hidden />
                  <span>{t('agents.switchToChat.label')}</span>
                </button>
              )}
              <div className="tp-seg" role="group" aria-label={t('agents.preview.modes')}>
                {Object.values(CurtainMode).map((form) => (
                  <button
                    key={form}
                    type="button"
                    className="tp-seg-btn"
                    tabIndex={-1}
                    aria-pressed={mode === form}
                    onClick={() => selectMode(form)}
                  >
                    {t(MODE_LABELS[form])}
                  </button>
                ))}
              </div>
            </div>
          </header>

          <div className="tp-body">
            {ambiguous ? (
              <div className="tp-notice" role="status" data-preview-state="ambiguous">
                <AlertTriangle aria-hidden />
                <div className="tp-notice-title">{t('agents.preview.ambiguousTitle')}</div>
                <div className="tp-notice-body">{t('agents.preview.ambiguousBody', { agent: agentTitle })}</div>
              </div>
            ) : !confirmed || !source ? (
              <div className="tp-notice" role="status" data-preview-state="waiting">
                <AgentIcon kind={agent} className="lg" />
                <div className="tp-notice-title">{t('agents.preview.waitingTitle', { agent: agentTitle })}</div>
                <div className="tp-notice-body">{t('agents.preview.waitingBody')}</div>
              </div>
            ) : sourceErr && sourceErr !== TranscriptCode.NotFound ? (
              <div className="tp-notice" role="status" data-preview-state="error">
                <AlertTriangle aria-hidden />
                <div className="tp-notice-title">{t('agents.preview.errorTitle')}</div>
                <div className="tp-notice-body">
                  {sourceErr === TranscriptCode.Compressed ? t('agents.preview.errorCompressed') : t('agents.preview.errorGeneric')}
                </div>
              </div>
            ) : (
              <Conversation
                source={source}
                kind={confirmed.kind}
                shown={shown && mode !== CurtainMode.Cli}
                base={base}
                viewOnly
                hideComposer
                imagePlaceholderOnly
                onUserPrompts={onUserPrompts}
              />
            )}
          </div>

          {mode === CurtainMode.Fullscreen && (
            <div className="tp-send-bar" data-send-bar="true">
              <div className="tp-send-row">
                <textarea
                  ref={sendInputRef}
                  className="tp-send-input"
                  rows={1}
                  value={draft}
                  disabled={viewOnly || sending}
                  placeholder={t('agents.preview.sendPlaceholder', { agent: agentTitle })}
                  aria-label={t('agents.preview.sendLabel')}
                  onChange={(e) => {
                    setDraft(e.target.value);
                    if (sendError) setSendError(undefined);
                  }}
                  onKeyDown={(e) => {
                    // The page's keys are not a field's: Switch Agent Preview
                    // Layout's key is taken here too, to leave the full form.
                    if (isCommandKey(e.nativeEvent, PREVIEW_CYCLE_COMMAND)) {
                      e.preventDefault();
                      cyclePreview(m, terminal);
                      return;
                    }
                    const el = e.currentTarget;
                    const recalled = inputs.step(
                      {
                        key: e.key,
                        shiftKey: e.shiftKey,
                        altKey: e.altKey,
                        ctrlKey: e.ctrlKey,
                        metaKey: e.metaKey,
                        isComposing: e.nativeEvent.isComposing,
                        keyCode: e.keyCode,
                      },
                      { value: el.value, start: el.selectionStart, end: el.selectionEnd },
                      promptsRef.current,
                    );
                    if (recalled) {
                      e.preventDefault();
                      caretRef.current = recalled.caret;
                      setDraft(recalled.text);
                      if (sendError) setSendError(undefined);
                      return;
                    }
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void handleSend();
                    }
                  }}
                />
                <button
                  type="button"
                  className="tp-send-btn"
                  disabled={viewOnly || sending || !draft.trim()}
                  onClick={() => void handleSend()}
                >
                  <SendHorizontal aria-hidden />
                  <span>{t('agents.preview.sendButton')}</span>
                </button>
              </div>
              {sendError && (
                <div className="tp-send-error" role="alert">
                  <span>{sendError.text}</span>
                  {sendError.inTerminal && (
                    <button type="button" className="tp-send-error-action" tabIndex={-1} onClick={() => selectMode(CurtainMode.Cli)}>
                      {t('agents.preview.showTerminal')}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          <div
            className="tp-handle"
            role="separator"
            aria-orientation="horizontal"
            aria-label={t('agents.preview.dragHandle')}
            data-dragging={dragging ? 'true' : 'false'}
            onPointerDown={(e) => startDrag(e)}
            onDoubleClick={() => selectMode(mode === CurtainMode.Fullscreen ? CurtainMode.Split : CurtainMode.Fullscreen)}
          >
            <span className="tp-handle-grip" />
          </div>
        </section>
      )}
    </div>
  );
}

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
//   `prefers-reduced-motion`).
// - Auto-slides up to `cli` (and focuses terminal) whenever the agent enters
//   `blocked` state so confirmation prompts are immediately exposed.
// - Strict ambiguity rule: NEVER guesses or fetches a transcript when the
//   terminal's session is ambiguous; renders an explicit localized hint instead.
import { AlertTriangle, ChevronDown, MessagesSquare, SendHorizontal } from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Conversation } from '../../conversation/Conversation';
import { useInputHistory } from '../../conversation/inputHistory';
import { agentKind } from '../../conversation/kinds';
import { t } from '../../i18n';
import { agentOf, agentStatus, confirmedAgentSession, isAmbiguousSession } from '../../lib/machine';
import { activeChatTarget, switchActiveCliToChat } from '../../plugins/agents/switchToChat';
import { useSettings } from '../../settings';
import { paneHandle } from '../../state/panes';
import { useStore } from '../../state/store';
import { terms, useTerms } from '../../state/terms';
import { isLive } from '../../term/protocol';
import { AgentIcon } from '../AgentIcon';
import { sendToTerminal, type SendRejectReason } from './sendToTerminal';
import { animateSpring, resolveSnapTarget } from './spring';
import { DEFAULT_SPLIT_RATIO, previewKey, useTerminalPreviewState, type CurtainMode } from './state';
import { createTranscriptSource, type TranscriptSource, type TranscriptSourceOptions } from './transcript';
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

function fractionForMode(mode: CurtainMode, splitRatio: number): number {
  if (mode === 'cli') return 0;
  if (mode === 'fullscreen') return 1;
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
  const supported = Boolean(agent && agentKind(agent)?.transcript);

  if (!agentsOn || !record || !isLive(record) || !supported || !agent) {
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

  const mode: CurtainMode = paneState?.mode ?? 'cli';
  const splitRatio = paneState?.splitRatio ?? DEFAULT_SPLIT_RATIO;

  const record = useTerms((s) => s.machines[m]?.terminals[terminal]);
  const viewOnly = useStore((s) => s.viewOnly);
  const chatOn = useSettings((s) => s.values['plugins.chat.enabled']?.value !== false);

  const status = agentStatus(record);
  const ambiguous = isAmbiguousSession(record);
  const confirmed = confirmedAgentSession(record);
  const switchTarget = activeChatTarget(record);

  // Live animated height fraction (0..1) while dragging or spring-settling.
  const targetFraction = fractionForMode(mode, splitRatio);
  const [visualFraction, setVisualFraction] = useState<number>(targetFraction);
  const [dragging, setDragging] = useState(false);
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

  const visualRef = useRef(visualFraction);
  visualRef.current = visualFraction;

  const animateTo = useCallback((to: number, velocity = 0, onDone?: () => void) => {
    cancelSpringRef.current?.();
    cancelSpringRef.current = animateSpring({
      from: visualRef.current,
      to,
      velocity,
      onUpdate: (v) => setVisualFraction(v),
      onComplete: () => {
        cancelSpringRef.current = null;
        onDone?.();
      },
    });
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
    if (mode === 'split' && shown) {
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
    if (status === 'blocked' && prev !== 'blocked' && mode !== 'cli') {
      setBlockedAutoHidden(true);
      setMode(m, terminal, 'cli');
      animateTo(0);
      if (shown) paneHandle(m, terminal)?.focus();
    } else if (status !== 'blocked' && blockedAutoHidden) {
      setBlockedAutoHidden(false);
    }
  }, [status, mode, shown, m, terminal, setMode, animateTo, blockedAutoHidden]);

  // Create transcript source ONLY when the curtain is open AND session is
  // unambiguously confirmed (NEVER on ambiguous/guess or collapsed `cli`).
  const isOpen = mode !== 'cli' || visualFraction > 0.01;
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
      if (nextMode === 'split' || nextMode === 'cli') {
        paneHandle(m, terminal)?.focus();
      }
    },
    [m, terminal, setMode, animateTo, splitRatio],
  );

  const moveDrag = useCallback((e: PointerEvent) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const hostH = layerRef.current?.getBoundingClientRect().height ?? 0;
    if (hostH <= 0) return;
    const dy = e.clientY - drag.startY;
    if (Math.abs(dy) >= 4) drag.moved = true;
    const nextFrac = Math.min(Math.max(drag.startFrac + dy / hostH, 0), 1);
    const now = performance.now();
    const dt = (now - drag.lastTime) / 1000;
    if (dt > 0.001) {
      const instVel = (e.clientY - drag.lastY) / hostH / dt;
      drag.velFracPerSec = drag.velFracPerSec * 0.4 + instVel * 0.6;
    }
    drag.lastY = e.clientY;
    drag.lastTime = now;
    // A release may come before the next render: it snaps from here.
    visualRef.current = nextFrac;
    setVisualFraction(nextFrac);
  }, []);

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

      const snap = resolveSnapTarget(visualRef.current, drag.velFracPerSec);
      if (snap.splitRatio !== undefined) {
        setSplitRatio(m, terminal, snap.splitRatio);
      }
      setMode(m, terminal, snap.mode);
      animateTo(snap.targetFraction, drag.velFracPerSec);
      if (snap.mode === 'split' || snap.mode === 'cli') {
        paneHandle(m, terminal)?.focus();
      }
    },
    [m, terminal, setMode, setSplitRatio, animateTo, selectMode],
  );
  const moveDragRef = useRef(moveDrag);
  moveDragRef.current = moveDrag;
  const endDragRef = useRef(endDrag);
  endDragRef.current = endDrag;

  // A drag from the top pull pill or the bottom handle. The pill gives way
  // to the curtain as soon as the press starts, so the drag follows the
  // pointer on the window rather than on the element pressed: a pill gone
  // with its listeners would leave the drag, and the curtain, stuck.
  const startDrag = useCallback((e: React.PointerEvent<HTMLElement>, click?: CurtainMode) => {
    if (e.button !== 0 || dragRef.current) return;
    const hostH = layerRef.current?.getBoundingClientRect().height ?? 0;
    if (hostH <= 0) return;
    e.preventDefault();
    e.stopPropagation();
    cancelSpringRef.current?.();
    cancelSpringRef.current = null;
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
      startFrac: visualRef.current,
      lastY: e.clientY,
      lastTime: now,
      velFracPerSec: 0,
      moved: false,
      click,
      off: () => {
        win.removeEventListener('pointermove', onMove);
        win.removeEventListener('pointerup', onUp);
        win.removeEventListener('pointercancel', onCancel);
      },
    };
    setDragging(true);
  }, []);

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

  const showCurtain = mode !== 'cli' || visualFraction > 0.005 || dragging;

  return (
    <div ref={layerRef} className="tp-layer" data-curtain-mode={mode}>
      {!showCurtain && (
        <button
          type="button"
          className="tp-pull-pill"
          aria-label={t('agents.preview.open', { agent: agentTitle })}
          title={t('agents.preview.pullHint', { agent: agentTitle })}
          tabIndex={-1}
          onPointerDown={(e) => startDrag(e, 'split')}
        >
          <AgentIcon kind={agent} />
          <span>{agentTitle}</span>
          <ChevronDown aria-hidden />
        </button>
      )}

      {!showCurtain && blockedAutoHidden && (
        <div className="tp-blocked-toast" role="status" data-blocked-notice="true">
          <AlertTriangle size={12} aria-hidden />
          <span>{t('agents.preview.blockedHidden', { agent: agentTitle })}</span>
        </div>
      )}

      {showCurtain && (
        <section
          className="tp-curtain"
          // Its wheel, clicks and menu are its own, not the terminal's (vt/pane.ts).
          data-term-overlay=""
          data-curtain-mode={mode}
          aria-label={t('agents.preview.region', { agent: agentTitle })}
          style={{ height: `${Math.round(visualFraction * 10000) / 100}%` }}
          onMouseDown={(e) => {
            // In split mode, clicking passive curtain chrome never steals focus from the CLI.
            if (mode === 'split' && !(e.target as HTMLElement).closest('button, a, input, textarea, [tabindex]')) {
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
                <button type="button" className="tp-seg-btn" tabIndex={-1} aria-pressed={mode === 'cli'} onClick={() => selectMode('cli')}>
                  {t('agents.preview.mode.cli')}
                </button>
                <button
                  type="button"
                  className="tp-seg-btn"
                  tabIndex={-1}
                  aria-pressed={mode === 'split'}
                  onClick={() => selectMode('split')}
                >
                  {t('agents.preview.mode.split')}
                </button>
                <button
                  type="button"
                  className="tp-seg-btn"
                  tabIndex={-1}
                  aria-pressed={mode === 'fullscreen'}
                  onClick={() => selectMode('fullscreen')}
                >
                  {t('agents.preview.mode.fullscreen')}
                </button>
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
            ) : sourceErr && sourceErr !== 'not_found' ? (
              <div className="tp-notice" role="status" data-preview-state="error">
                <AlertTriangle aria-hidden />
                <div className="tp-notice-title">{t('agents.preview.errorTitle')}</div>
                <div className="tp-notice-body">
                  {sourceErr === 'compressed' ? t('agents.preview.errorCompressed') : t('agents.preview.errorGeneric')}
                </div>
              </div>
            ) : (
              <Conversation
                source={source}
                kind={confirmed.kind}
                shown={shown && mode !== 'cli'}
                base={base}
                viewOnly
                hideComposer
                imagePlaceholderOnly
                onUserPrompts={onUserPrompts}
              />
            )}
          </div>

          {mode === 'fullscreen' && (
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
                    <button type="button" className="tp-send-error-action" tabIndex={-1} onClick={() => selectMode('cli')}>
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
            onDoubleClick={() => selectMode(mode === 'fullscreen' ? 'split' : 'fullscreen')}
          >
            <span className="tp-handle-grip" />
          </div>
        </section>
      )}
    </div>
  );
}

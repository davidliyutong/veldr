import { useWindow } from '@workspace/ui/window';
// Terminal Advanced Preview Roll-Down Curtain (PLAN.md §11.1).
//
// Mounts inside .term-host as a zero-layout-impact absolute overlay so the
// underlying terminal ALWAYS keeps its original width, height, and PTY cols/rows.
// - 3 states: `cli` (collapsed pull-down pill), `split` (top overlay, terminal
//   keeps keyboard focus), `fullscreen` (full overlay + bottom "Send to terminal"
//   bar: the chat composer's field and keys with a source that types into
//   the terminal, terminalComposer.ts, and no chat of its own (no queue,
//   steering or Stop: a message goes to the terminal at once, whatever the
//   agent is doing, and the agent takes it as typed input), using bracketed
//   paste + 250ms Enter + state recheck,
//   refusing a screen that ends in a selection list or dialog, with the
//   transcript's and the sent prompts on ArrowUp: conversation/inputHistory.ts,
//   its draft kept per terminal, a target of dictation). Sending goes to the
//   transcript's end.
// - Smooth pointer drag + magnetic edge snap + spring release (respects
//   reduced motion). The curtain's height is a CSS variable of the
//   layer (--tp-f, the fraction of the pane it covers) written each frame
//   without drawing the component again; the pull pill and the curtain's
//   bottom handle ride its edge, so what was pressed stays under the pointer
//   and one of them is always there (the pill while the curtain is, or is
//   about to be, folded; the handle while it is open).
// - Switch Agent Preview Layout (cycle.ts, Cmd+Shift+V in the desktop app on
//   macOS) steps through the forms from the keyboard.
// - Auto-slides up to `cli` (and focuses terminal) whenever the agent enters
//   `blocked` state so confirmation prompts are immediately exposed; on a
//   client whose curtain goes back (host.ts blockedFold 'return': the phone)
//   it is folded only while the agent waits, from the moment it is shown.
// - What it reads and asks of the client it runs in (the terminal's record,
//   the preview on, the routes, its default form and the forms
//   offered) is host.ts's: no store of a client is imported here.
// - Strict ambiguity rule: NEVER guesses or fetches a transcript when the
//   terminal's session is ambiguous; offers the machine's candidates to
//   choose from instead (SessionPicker.tsx), in the curtain, never as a
//   dialog. Recommendations stay inside the picker until confirmed.
import { AlertTriangle, ChevronDown, MessagesSquare, X } from 'lucide-react';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { Composer } from '../conversation/Composer';
import { Conversation, type ConversationHandle } from '../conversation/Conversation';
import { agentKind } from '@workspace/client-core/agents';
import { t, type MessageKey } from '@workspace/session-i18n';
import {
  agentOf,
  agentStatus,
  confirmedAgentSession,
  agentBinding,
  isAmbiguousSession,
  isDeclinedSession,
} from '@workspace/terminal/agent';
import { paneHandle } from '@workspace/terminal/panes';
import { DragClass } from '@workspace/ui/dragClass';
import { AgentIcon } from '../components/AgentIcon';
import { Badge } from '@workspace/ui/Badge';
import { disabledTriggerProps } from '@workspace/ui/disabled';
import { IconButton, IconButtonSize } from '@workspace/ui/IconButton';
import { Spinner } from '@workspace/ui/Spinner';
import { Segmented } from '@workspace/ui/Segmented';
import { Tooltip } from '@workspace/ui/Tooltip';
import { cyclePreview, hasCurtain, takeSendFocus } from './cycle';
import { offeredMode, useCurtainForm } from './form';
import { runningProgram } from '@workspace/terminal/protocol';
import { terminalPreviewHost, type PreviewRoutes } from './host';
import { animateSpring, prefersReducedMotion, resolveSnapTarget, SNAP_CLOSE_THRESHOLD } from './spring';
import { SessionPicker } from './SessionPicker';
import { CurtainMode, DEFAULT_SPLIT_RATIO, previewKey, useTerminalPreviewState } from './state';
import { createTerminalComposerSource } from './terminalComposer';
import {
  createTranscriptSource,
  isAgentStatusActive,
  TranscriptCode,
  type TranscriptSource,
  type TranscriptSourceOptions,
} from './transcript';
import './terminalPreview.css';

export interface TerminalPreviewCurtainProps {
  m: string;
  terminal: string;
  focused: boolean;
  shown: boolean;
  routes?: PreviewRoutes;
  /** Optional override for tests (custom tail fetcher / poll interval). */
  sourceOptions?: TranscriptSourceOptions;
  /** Optional override for tests (Enter delay ms). */
  enterDelayMs?: number;
}

/** The layer's CSS variable of the fraction of the pane the curtain covers
 * (terminalPreview.css). */
export const FRACTION_VAR = '--tp-f';
/** The layer's committed layout height fraction (kept fixed while dragging or
 * springing so the embedded Conversation never reflows per frame). */
export const HEIGHT_VAR = '--tp-h';
/** The layer's GPU-composited translateY offset for the curtain during motion. */
export const OFFSET_VAR = '--tp-y';
/** The labels of the forms' buttons, in the cycle's order (CurtainMode). */
const MODE_LABELS: Readonly<Record<CurtainMode, MessageKey>> = {
  [CurtainMode.Cli]: 'terminalPreview.mode.cli',
  [CurtainMode.Split]: 'terminalPreview.mode.split',
  [CurtainMode.Fullscreen]: 'terminalPreview.mode.fullscreen',
};
/** Below this fraction of the pane the curtain is not drawn (folded). */
const DRAWN_FRACTION = 0.005;
/** How long after the pointer's last move its speed is gone, at a release. */
const RELEASE_IDLE_MS = 80;

/** No prompts of the transcript (yet). */
const NO_PROMPTS: readonly string[] = [];

const off = () => false;
const noHome = (): string | undefined => undefined;
const noSwitch = {
  useEnabled: off,
  target: (): unknown => undefined,
  run: () => Promise.resolve(),
  label: () => '',
  title: () => '',
};

/** Where a release snaps among the forms offered: a split not offered goes
 * to the side the pointer moved toward (else the nearer edge). */
function snapAmong(
  snap: ReturnType<typeof resolveSnapTarget>,
  fraction: number,
  velocity: number,
  modes: readonly CurtainMode[],
): ReturnType<typeof resolveSnapTarget> {
  if (modes.includes(snap.mode)) return snap;
  const full = velocity > 0 || (velocity === 0 && fraction >= 0.5);
  const mode = offeredMode(full ? CurtainMode.Fullscreen : CurtainMode.Cli, modes);
  return { mode, targetFraction: mode === CurtainMode.Fullscreen ? 1 : 0 };
}

function fractionForMode(mode: CurtainMode, splitRatio: number): number {
  if (mode === CurtainMode.Cli) return 0;
  if (mode === CurtainMode.Fullscreen) return 1;
  return splitRatio;
}

function offsetFor(fraction: number, height: number): string {
  if (fraction <= DRAWN_FRACTION) return '-100%';
  if (Math.abs(fraction - height) < 0.0005) return '0%';
  return `${(fraction / height - 1) * 100}%`;
}

export const TerminalPreviewCurtain = memo(function TerminalPreviewCurtain(props: TerminalPreviewCurtainProps) {
  const { m, terminal } = props;
  const host = terminalPreviewHost;
  const record = host.useRecord(m, terminal);
  const agentsOn = host.useEnabled(record);
  const agent = agentOf(record);

  if (!agentsOn || !hasCurtain(record) || !agent) {
    return null;
  }

  return <TerminalPreviewCurtainInner {...props} agent={agent} />;
});

interface InnerProps extends TerminalPreviewCurtainProps {
  agent: string;
}

function TerminalPreviewCurtainInner({ m, terminal, shown, agent, routes, sourceOptions, enterDelayMs }: InnerProps) {
  const window = useWindow();

  const host = terminalPreviewHost;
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
  const fold = useTerminalPreviewState((s) => s.fold);
  const setSplitRatio = useTerminalPreviewState((s) => s.setSplitRatio);

  const record = host.useRecord(m, terminal);
  const { mode, modes, folded } = useCurtainForm(m, terminal, record);
  const splitRatio = paneState?.splitRatio ?? DEFAULT_SPLIT_RATIO;
  // What a press on the pill opens: the split, else (not offered) the full form.
  const clickMode = offeredMode(CurtainMode.Split, modes);
  const blockedFold = host.blockedFold ?? 'stay';
  const focusTerminal = host.focusTerminal !== false;
  /** Gives the terminal the keyboard, where the client does so. */
  const focusPane = useCallback(() => {
    if (focusTerminal) paneHandle(m, terminal)?.focus();
  }, [focusTerminal, m, terminal]);

  const switcher = host.switchToChat ?? noSwitch;
  const chatOn = switcher.useEnabled();
  const minimap = (host.useMinimap ?? off)();

  const status = agentStatus(record);
  const ambiguous = isAmbiguousSession(record);
  const declined = isDeclinedSession(record);
  const confirmed = confirmedAgentSession(record);
  const binding = agentBinding(record);
  const suggested = binding.state === 'suggested' ? binding.ref.id : undefined;
  // The user asked to choose the session (Change, Choose Session); a
  // choice, a cancel or another session from the machine ends it.
  const [picking, setPicking] = useState(false);
  const recordSession = confirmed?.session;
  useEffect(() => setPicking(false), [recordSession, ambiguous]);
  const switchTarget = host.switchToChat ? switcher.target(record) : undefined;

  // The fraction (0..1) of the pane the curtain covers, and how fast it
  // moves, while dragged or settling: written to the layer's --tp-f and
  // compositor --tp-y each frame (applyFraction) while layout height (--tp-h)
  // stays fixed until settle, so the virtualized Conversation never reflows
  // per frame. React draws again only when the curtain starts or stops being
  // drawn (drawn).
  const targetFraction = fractionForMode(mode, splitRatio);
  const initialLayoutHeight = targetFraction > DRAWN_FRACTION ? targetFraction : splitRatio || 1;
  const fracRef = useRef(targetFraction);
  const heightRef = useRef(initialLayoutHeight);
  const velRef = useRef(0);
  const [initialStyle] = useState(
    () =>
      ({
        [FRACTION_VAR]: targetFraction,
        [HEIGHT_VAR]: initialLayoutHeight,
        [OFFSET_VAR]: offsetFor(targetFraction, initialLayoutHeight),
      }) as CSSProperties,
  );
  const [drawn, setDrawn] = useState(targetFraction > DRAWN_FRACTION);
  const drawnRef = useRef(drawn);
  const [dragging, setDragging] = useState(false);
  // While dragged: whether a release here folds the curtain (the pill shows).
  const [dragFolds, setDragFolds] = useState(false);
  const [blockedAutoHidden, setBlockedAutoHidden] = useState(false);

  const [switchingChat, setSwitchingChat] = useState(false);
  const sendInputRef = useRef<HTMLTextAreaElement>(null);
  const conversationRef = useRef<ConversationHandle>(null);
  // ArrowUp / ArrowDown recall the user's prompts of the transcript and
  // those sent from here (conversation/inputHistory.ts), by terminal.
  const [prompts, setPrompts] = useState<readonly string[]>(NO_PROMPTS);

  const setMotionHeight = useCallback((h: number) => {
    const next = Math.min(Math.max(h, DRAWN_FRACTION), 1);
    if (Math.abs(next - heightRef.current) < 0.0005) return;
    heightRef.current = next;
    layerRef.current?.style.setProperty(HEIGHT_VAR, String(next));
  }, []);

  const applyFraction = useCallback(
    (v: number, velocity: number) => {
      fracRef.current = v;
      velRef.current = velocity;
      // Never allow visible fraction to exceed layout height (no top gap).
      if (v > heightRef.current + 0.0005) setMotionHeight(1);
      const style = layerRef.current?.style;
      if (style) {
        style.setProperty(FRACTION_VAR, String(v));
        style.setProperty(OFFSET_VAR, offsetFor(v, heightRef.current));
      }
      const now = v > DRAWN_FRACTION;
      if (now !== drawnRef.current) {
        drawnRef.current = now;
        setDrawn(now);
      }
    },
    [setMotionHeight],
  );

  /** Where the running spring goes; undefined while none runs. */
  const springToRef = useRef<number | undefined>(undefined);
  /** Springs the curtain to `to`: from where it is, at the speed it has (a
   * running spring's, so one interrupted bends into the next) unless a
   * release gives one. A spring already going there goes on. */
  const animateTo = useCallback(
    (to: number, velocity?: number) => {
      if (velocity === undefined && springToRef.current === to) return;
      cancelSpringRef.current?.();
      cancelSpringRef.current = null;
      const startVel = velocity ?? velRef.current;
      const commitSettled = () => {
        layerRef.current?.removeAttribute('data-animating');
        if (to > DRAWN_FRACTION) setMotionHeight(to);
        applyFraction(to, 0);
      };
      if (
        (Math.abs(to - fracRef.current) < 0.001 && Math.abs(startVel) < 0.01) ||
        prefersReducedMotion() ||
        typeof requestAnimationFrame !== 'function'
      ) {
        springToRef.current = undefined;
        commitSettled();
        return;
      }
      // Fix layout height once before starting rAF frames so every frame
      // animates GPU-composited translateY only; commit final height on settle.
      const activeH = fracRef.current > DRAWN_FRACTION ? heightRef.current : 0;
      const motionH = startVel > 0 && to < 1 ? 1 : Math.max(activeH, fracRef.current, to);
      setMotionHeight(motionH);
      layerRef.current?.setAttribute('data-animating', 'true');
      springToRef.current = to;
      let settled = false;
      const cancel = animateSpring({
        from: fracRef.current,
        to,
        // 0 once a spring settled or a drag holds it.
        velocity: startVel,
        onUpdate: applyFraction,
        onComplete: () => {
          settled = true;
          cancelSpringRef.current = null;
          springToRef.current = undefined;
          commitSettled();
        },
      });
      if (!settled) cancelSpringRef.current = cancel;
    },
    [applyFraction, setMotionHeight],
  );
  const stopSpring = useCallback(() => {
    cancelSpringRef.current?.();
    cancelSpringRef.current = null;
    springToRef.current = undefined;
    velRef.current = 0;
    layerRef.current?.removeAttribute('data-animating');
  }, []);

  // Synchronize external mode/ratio changes (e.g. header toggle or store updates).
  useEffect(() => {
    if (dragging) return;
    animateTo(targetFraction);
  }, [targetFraction, dragging, animateTo]);

  // Cancel animations / a drag under way on unmount.
  useEffect(
    () => () => {
      cancelSpringRef.current?.();
      dragRef.current?.off();
      dragRef.current = null;
    },
    [],
  );

  // Split mode keeps keyboard focus in the underlying terminal.
  useEffect(() => {
    if (mode === CurtainMode.Split && shown) focusPane();
  }, [mode, shown, focusPane]);

  // Auto-slide-up when the detected agent transitions into `blocked` state so
  // the user immediately sees the CLI's confirmation prompt (without stealing
  // focus from an active tab when this terminal lives in a background tab).
  // A curtain that goes back (blockedFold 'return') is folded while the
  // agent waits, also when it is first drawn with the agent waiting, and
  // shows its form again once the agent no longer waits; a form the user
  // picks meanwhile unfolds it.
  const prevStatusRef = useRef(blockedFold === 'return' ? undefined : status);
  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = status;
    if (blockedFold === 'return') {
      if (status === 'blocked' && prev !== 'blocked' && mode !== CurtainMode.Cli) {
        fold(m, terminal, true);
        if (shown) focusPane();
      } else if (status !== 'blocked' && folded) {
        fold(m, terminal, false);
      }
      return;
    }
    if (status === 'blocked' && prev !== 'blocked' && mode !== CurtainMode.Cli) {
      setBlockedAutoHidden(true);
      setMode(m, terminal, CurtainMode.Cli);
      animateTo(0);
      if (shown) focusPane();
    } else if (status !== 'blocked' && blockedAutoHidden) {
      setBlockedAutoHidden(false);
    }
  }, [status, mode, folded, blockedFold, shown, m, terminal, setMode, fold, animateTo, blockedAutoHidden, focusPane]);

  // Create transcript source ONLY when the curtain is open AND session is
  // unambiguously confirmed (NEVER on ambiguous/guess or collapsed `cli`).
  const isOpen = mode !== CurtainMode.Cli || drawn;
  const confirmedKind = confirmed?.kind;
  const confirmedSession = confirmed?.session;
  const shouldStream = isOpen && shown && !ambiguous && Boolean(confirmedKind && confirmedSession);

  const sourceOptsRef = useRef(sourceOptions);
  sourceOptsRef.current = sourceOptions;
  const tail = routes?.tail ?? host.tail;
  const suspendWhenQuiet = host.suspendIdlePoll ?? !tail;
  const agentActive = suspendWhenQuiet ? isAgentStatusActive(status) : true;
  const agentActiveRef = useRef(agentActive);
  agentActiveRef.current = agentActive;

  // Made and disposed by one effect, before the curtain is painted: a
  // source disposed by an effect's cleanup is never used again (React's
  // strict mode runs an effect twice on mounting).
  const [source, setSource] = useState<TranscriptSource | null>(null);
  const [sourceErr, setSourceErr] = useState<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (!shouldStream || !confirmedKind || !confirmedSession) {
      setSource(null);
      setSourceErr(undefined);
      return;
    }
    const made = createTranscriptSource(m, confirmedKind, confirmedSession, {
      active: agentActiveRef.current,
      ...sourceOptsRef.current,
      tail,
    });
    setSource(made);
    const off = made.subscribeError(setSourceErr);
    return () => {
      off();
      made.dispose();
    };
  }, [shouldStream, m, confirmedKind, confirmedSession, tail]);

  // Suspend continuous long-polling while the terminal's agent is quiet, and
  // wake immediately whenever agent status/turn/activity transitions.
  const prevSourceStatusRef = useRef<{
    source: TranscriptSource | null;
    status: string | undefined;
  }>({
    source: null,
    status,
  });
  useEffect(() => {
    const prev = prevSourceStatusRef.current;
    prevSourceStatusRef.current = { source, status };
    if (!source) return;
    source.setActive(agentActive);
    if (prev.source === source && prev.status !== status) {
      source.wake();
    }
  }, [source, status, agentActive]);

  const selectMode = useCallback(
    (nextMode: CurtainMode) => {
      setBlockedAutoHidden(false);
      setMode(m, terminal, nextMode);
      animateTo(fractionForMode(nextMode, splitRatio));
      if (nextMode === CurtainMode.Split || nextMode === CurtainMode.Cli) focusPane();
    },
    [m, terminal, setMode, animateTo, splitRatio, focusPane],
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
      // Lock curtain layout height to full pane once when dragging from folded
      // or past the current height, so every drag frame animates translateY only.
      if (drag.startFrac <= DRAWN_FRACTION || nextFrac > heightRef.current + 0.0005) {
        setMotionHeight(1);
      }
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
    [applyFraction, setMotionHeight],
  );

  /** Ends the drag: a press without a drag selects its click mode, a drag
   * (or a cancelled press) snaps to the nearest mode. */
  const endDrag = useCallback(
    (e: PointerEvent | undefined, cancelled: boolean) => {
      const drag = dragRef.current;
      if (!drag || (e && drag.pointerId !== e.pointerId)) return;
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
      const snap = snapAmong(resolveSnapTarget(fracRef.current, velocity), fracRef.current, velocity, modes);
      if (snap.splitRatio !== undefined) {
        setSplitRatio(m, terminal, snap.splitRatio);
      }
      setMode(m, terminal, snap.mode);
      animateTo(snap.targetFraction, velocity);
      if (snap.mode === CurtainMode.Split || snap.mode === CurtainMode.Cli) focusPane();
    },
    [m, terminal, setMode, setSplitRatio, animateTo, selectMode, modes, focusPane],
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
      const onAbort = () => endDragRef.current(undefined, true);
      win.addEventListener('pointermove', onMove);
      win.addEventListener('pointerup', onUp);
      win.addEventListener('pointercancel', onCancel);
      win.addEventListener('blur', onAbort);
      win.addEventListener('pagehide', onAbort);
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
          win.removeEventListener('blur', onAbort);
          win.removeEventListener('pagehide', onAbort);
          win.document.body.classList.remove(DragClass.ResizingRow);
        },
      };
      setDragFolds(fracRef.current <= SNAP_CLOSE_THRESHOLD);
      setDragging(true);
    },
    [stopSpring],
  );

  // The Send to Terminal bar's source (terminalComposer.ts): one per
  // terminal, its message under way abandoned when the curtain goes.
  const latest = useRef({ agent, enterDelayMs, selectMode });
  latest.current = { agent, enterDelayMs, selectMode };
  const sendSource = useMemo(
    () =>
      createTerminalComposerSource(m, terminal, {
        agent: () => agentKind(latest.current.agent)?.title ?? latest.current.agent,
        showTerminal: () => latest.current.selectMode(CurtainMode.Cli),
        enterDelayMs: () => latest.current.enterDelayMs,
      }),
    [m, terminal],
  );
  useLayoutEffect(() => () => sendSource.dispose(), [sendSource]);
  const scrollToEnd = useCallback(() => {
    conversationRef.current?.scrollToEnd();
    source?.wake();
  }, [source]);
  // The page's keys are not a field's: Switch Agent Preview Layout's key is
  // taken in the bar too, before the composer's, to leave the full form.
  const onSendBarKey = useCallback(
    (e: ReactKeyboardEvent) => {
      if (!host.isCycleKey?.(e.nativeEvent)) return;
      e.preventDefault();
      e.stopPropagation();
      cyclePreview(m, terminal);
    },
    [m, terminal, host],
  );

  const handleSwitchToChat = useCallback(() => {
    if (switchTarget === undefined || switchingChat) return;
    setSwitchingChat(true);
    void switcher.run(m, terminal, switchTarget).finally(() => setSwitchingChat(false));
  }, [switcher, switchTarget, switchingChat, m, terminal]);

  const agentTitle = agentKind(agent)?.title ?? agent;
  const cwd = host.directory?.(m, terminal);
  const home = (host.useHome ?? noHome)(m);
  const base = useMemo(() => (cwd ? { m, dir: cwd, ...(home ? { home } : {}) } : undefined), [m, cwd, home]);
  // A file the transcript names opens as the chat pane's do, from this
  // terminal's pane (where the client opens files).
  const openFile = host.openFile;
  const onOpenFile = useMemo(
    () =>
      openFile
        ? (path: string, line?: number, col?: number) => {
            const resolved = path.startsWith('~/') && home ? home + path.slice(1) : path;
            openFile(m, terminal, resolved, line, col);
          }
        : undefined,
    [openFile, m, terminal, home],
  );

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
  const pillShown = dragging ? dragFolds : mode === CurtainMode.Cli && host.pullPill !== false;

  return (
    <div
      ref={layerRef}
      className="tp-layer"
      data-curtain-mode={mode}
      data-dragging={dragging ? 'true' : 'false'}
      // Where the curtain starts; then applyFraction writes --tp-f / --tp-y each frame.
      style={initialStyle}
    >
      <div className="tp-pill-track">
        <Tooltip content={pillShown ? t('terminalPreview.pullHint', { agent: agentTitle }) : undefined} placement="bottom">
          <button
            type="button"
            className="tp-pull-pill"
            data-term-overlay=""
            data-shown={pillShown ? 'true' : 'false'}
            aria-hidden={pillShown ? undefined : true}
            aria-label={t('terminalPreview.open', { agent: agentTitle })}
            tabIndex={-1}
            onPointerDown={(e) => pillShown && startDrag(e, clickMode)}
          >
            <AgentIcon kind={agent} />
            <span data-pull-title="">{agentTitle}</span>
            <ChevronDown aria-hidden />
          </button>
        </Tooltip>
      </div>

      {!curtainDrawn && blockedAutoHidden && (
        <div className="tp-blocked-toast" role="status" data-blocked-notice="true" data-term-overlay="">
          <AlertTriangle size={12} aria-hidden />
          <span>{t('terminalPreview.blockedHidden', { agent: agentTitle })}</span>
          {/* A press keeps the keyboard in the terminal. */}
          <span
            className="tp-blocked-dismiss"
            onMouseDown={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
          >
            <IconButtonSize.Provider value="sm">
              <IconButton
                icon={X}
                label={t('toast.dismiss')}
                tabIndex={-1}
                data-dismiss=""
                onPress={(e) => {
                  e.stopPropagation();
                  setBlockedAutoHidden(false);
                }}
              />
            </IconButtonSize.Provider>
          </span>
        </div>
      )}

      {curtainDrawn && (
        <section
          className="tp-curtain"
          // Its wheel, clicks and menu are its own, not the terminal's (vt/pane.ts).
          data-term-overlay=""
          data-curtain-mode={mode}
          aria-label={t('terminalPreview.region', { agent: agentTitle })}
          onMouseDown={(e) => {
            // In split mode, clicking passive curtain chrome never steals focus from the CLI.
            if (mode === CurtainMode.Split && !(e.target as HTMLElement).closest('button, a, input, textarea, [tabindex]')) {
              e.preventDefault();
              focusPane();
            }
          }}
        >
          <header className="tp-bar">
            <div className="tp-bar-left">
              <AgentIcon kind={agent} />
              <span className="tp-bar-title">{agentTitle}</span>
              <Badge>{t('terminalPreview.badge')}</Badge>
              {confirmed?.source === 'user' && !picking && (
                <Tooltip content={t('terminalPreview.session.chosenTitle')}>
                  <button
                    type="button"
                    className="tp-session-chip"
                    data-session-source={confirmed.source}
                    tabIndex={-1}
                    onClick={() => setPicking(true)}
                  >
                    {t('terminalPreview.session.chosen')} · {t('terminalPreview.session.change')}
                  </button>
                </Tooltip>
              )}
            </div>
            <div className="tp-bar-actions">
              {chatOn && switchTarget !== undefined && (
                <Tooltip content={switcher.title(agentTitle)} disabledReason={switchingChat ? 'running' : undefined}>
                  <button
                    type="button"
                    className="tp-action-btn"
                    tabIndex={-1}
                    onClick={handleSwitchToChat}
                    {...disabledTriggerProps(switchingChat ? 'running' : undefined)}
                  >
                    {switchingChat ? <Spinner /> : <MessagesSquare aria-hidden />}
                    <span>{switcher.label()}</span>
                  </button>
                </Tooltip>
              )}
              {host.headerModes !== false && (
                <Segmented<CurtainMode>
                  size="sm"
                  aria-label={t('terminalPreview.modes')}
                  options={modes.map((form) => ({ value: form, label: t(MODE_LABELS[form]) }))}
                  value={mode}
                  onChange={selectMode}
                />
              )}
            </div>
          </header>

          <div className="tp-body">
            {ambiguous || picking ? (
              <SessionPicker
                key={JSON.stringify([m, terminal, agent, runningProgram(record), suggested])}
                routes={routes}
                m={m}
                terminal={terminal}
                agentTitle={agentTitle}
                current={confirmed?.session}
                suggested={suggested}
                textMatch={binding.state === 'suggested' && binding.source === 'text'}
                intro={ambiguous ? 'ambiguous' : 'change'}
                onCancel={ambiguous ? undefined : () => setPicking(false)}
                onChosen={() => setPicking(false)}
              />
            ) : declined ? (
              <div className="tp-notice" role="status" data-preview-state="declined">
                <AgentIcon kind={agent} className="lg" />
                <div className="tp-notice-title">{t('terminalPreview.session.declinedTitle')}</div>
                <div className="tp-notice-body">{t('terminalPreview.session.declinedBody', { agent: agentTitle })}</div>
                <button type="button" className="tp-action-btn tp-notice-action" tabIndex={-1} onClick={() => setPicking(true)}>
                  {t('terminalPreview.session.choose')}
                </button>
              </div>
            ) : !confirmed || !source ? (
              <div className="tp-notice" role="status" data-preview-state="waiting">
                <AgentIcon kind={agent} className="lg" />
                <div className="tp-notice-title">{t('terminalPreview.waitingTitle', { agent: agentTitle })}</div>
                <div className="tp-notice-body">{t('terminalPreview.waitingBody')}</div>
                <Tooltip content={t('terminalPreview.session.chooseTitle', { agent: agentTitle })}>
                  <button type="button" className="tp-action-btn tp-notice-action" tabIndex={-1} onClick={() => setPicking(true)}>
                    {t('terminalPreview.session.choose')}
                  </button>
                </Tooltip>
              </div>
            ) : sourceErr && sourceErr !== TranscriptCode.NotFound ? (
              <div className="tp-notice" role="status" data-preview-state="error">
                <AlertTriangle aria-hidden />
                <div className="tp-notice-title">{t('terminalPreview.errorTitle')}</div>
                <div className="tp-notice-body">
                  {sourceErr === TranscriptCode.Compressed ? t('terminalPreview.errorCompressed') : t('terminalPreview.errorGeneric')}
                </div>
              </div>
            ) : (
              <Conversation
                ref={conversationRef}
                source={source}
                kind={confirmed.kind}
                shown={shown && curtainDrawn}
                base={base}
                viewOnly
                hideComposer
                imagePlaceholderOnly
                minimap={minimap}
                onUserPrompts={setPrompts}
                onOpenFile={onOpenFile}
              />
            )}
          </div>

          {mode === CurtainMode.Fullscreen && (
            <div className="tp-send-bar" data-send-bar="true" onKeyDownCapture={onSendBarKey}>
              <Composer
                source={sendSource}
                kind={agent}
                agent={agentTitle}
                inputRef={sendInputRef}
                viewOnly={false}
                history={prompts}
                historyKey={sendSource.id}
                textOnly
                placeholder={t('terminalPreview.sendPlaceholder', { agent: agentTitle })}
                label={t('terminalPreview.sendLabel')}
                onSend={scrollToEnd}
              />
            </div>
          )}

          <div
            className="tp-handle"
            role="separator"
            aria-orientation="horizontal"
            aria-label={t('terminalPreview.dragHandle')}
            data-dragging={dragging ? 'true' : 'false'}
            onPointerDown={(e) => startDrag(e)}
            onDoubleClick={() =>
              selectMode(mode === CurtainMode.Fullscreen ? offeredMode(CurtainMode.Split, modes) : CurtainMode.Fullscreen)
            }
          >
            <span className="tp-handle-grip" />
          </div>
        </section>
      )}
    </div>
  );
}

import { isDomElement, useWindow } from '@workspace/ui/window';
// The floating dictation HUD of a session (dictation.ts), one compact panel
// by its target (above a chat composer, at the bottom of a terminal's pane,
// at an editor's cursor; the bottom of the workspace without one), drawn
// over the page (a portal to the body, opaque under window materials). It
// stays until Esc (or its head's ×, which does what Esc does) or Done: the state (listening with its level, paused,
// connecting), where the text goes, the last two texts added (a terminal's
// text to check and edit before Insert), then Pause (Enter) or Resume, AI
// Polish of what the session added, Undo of the last sentence, and Done.
// How push-to-talk's key pauses while it listens is one line of the head,
// cut short when there is no room (whole in its tooltip), so the buttons
// below never move. A button that cannot act says why in its tooltip. It is
// a float of the overlay stack: once it closes with the keyboard in it, the
// keyboard goes to the place the text went to; Escape discards what was not
// inserted yet, and the toast that says so offers to restore it.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, CircleAlert, FileCode, MessageSquare, Mic, Pause, Play, Sparkles, SquareTerminal, Undo2, X } from 'lucide-react';
import { t } from '@host/i18n';
import { disabledTriggerProps, IconButton, Tooltip, Truncate, type DisabledReason } from '@workspace/ui';
import { Spinner } from '@workspace/ui/Spinner';
import { copyWithFeedback, showToast, UNDO_TTL } from '@workspace/ui/toast';
import { useKeys } from '@host/keybindings';
import { keyHint } from '@host/keymap';
import { gestureOf, keyLabel } from '@workspace/input/keys';
import { selectScope } from '@workspace/session-views/selectionScope';
import { useTerminalAiHooks } from '@host/terminalHooks';
import { useAnchoredFloat } from '@host/float';
import { useOverlay } from '@workspace/ui/overlay';
import { isDictationBusy, isDictationLive, isDictationVisible, lifecycleOf, useDictation, type DictationLifecycle } from './dictation';
import { PUSH_TO_TALK, usePushToTalk } from './pushToTalk';
import { useAi } from './state';
import { targetRegistration, dictationTargetSpot, dictationTargetWatch, focusDictationTarget, type DictationTargetKind } from './targets';

const KIND_ICON = { chat: MessageSquare, terminal: SquareTerminal, editor: FileCode } as const;
const KIND_LABEL = { chat: 'ai.speech.target.chat', terminal: 'ai.speech.target.terminal', editor: 'ai.speech.target.editor' } as const;

/** How push-to-talk's key pauses: let go of the key held, tap the modifier
 * tapped twice once more, or press the key again. */
export function pushToTalkHint(mode: 'held' | 'latched' | undefined, key: string | undefined): string | undefined {
  if (!mode || !key) return undefined;
  if (mode === 'held') return t('ai.speech.releaseHint', { key: keyLabel(key) });
  const g = gestureOf(key);
  return g ? t('ai.speech.tapHint', { key: keyLabel(g.modifier) }) : t('ai.speech.pressHint', { key: keyLabel(key) });
}

/** "→ Chat · Claude": where the text goes (the pane the keyboard goes back
 * to), said whole in its tooltip and to a screen reader. */
function TargetLabel({ kind, label }: { kind?: DictationTargetKind; label?: string }) {
  if (!kind) return null;
  const Icon = KIND_ICON[kind];
  const text = label ? `${t(KIND_LABEL[kind])} · ${label}` : t(KIND_LABEL[kind]);
  const goes = t('ai.speech.goesTo', { target: text });
  return (
    <Tooltip content={goes}>
      <span className="ai-dictation-target" role="note" aria-label={goes} data-dictation-target={kind}>
        <span aria-hidden>→</span>
        <Icon aria-hidden />
        <span className="ellipsis" aria-hidden>
          {text}
        </span>
      </span>
    </Tooltip>
  );
}

/** A button of the HUD's foot: its hint, and why it cannot act now. */
function FootButton({
  hint,
  reason,
  className,
  onPress,
  children,
}: {
  hint?: string;
  reason?: DisabledReason;
  className: string;
  onPress(): void;
  children: ReactNode;
}) {
  return (
    <Tooltip content={hint} disabledReason={reason}>
      <button type="button" className={className} onClick={onPress} {...disabledTriggerProps(reason)}>
        {children}
      </button>
    </Tooltip>
  );
}

function StateLabel({ lifecycle }: { lifecycle: DictationLifecycle }) {
  switch (lifecycle.phase) {
    case 'listening':
      return (
        <span className="ai-dictation-state" data-recording="">
          <span className="ai-dictation-dot" aria-hidden />
          {t('ai.speech.listening')}
        </span>
      );
    case 'error':
      return (
        <span className="ai-dictation-state is-error">
          <CircleAlert aria-hidden />
          {t('ai.speech.hudTitle')}
        </span>
      );
    case 'connecting':
    case 'flushing':
    case 'switching':
    case 'ending':
      return (
        <span className="ai-dictation-state">
          <Spinner />
          {t(lifecycle.phase === 'connecting' ? 'ai.speech.connecting' : 'ai.speech.flushing')}
        </span>
      );
    case 'paused':
      return (
        <span className="ai-dictation-state">
          <Mic aria-hidden />
          {t(lifecycle.auto ? 'ai.speech.autoPaused' : 'ai.speech.paused')}
        </span>
      );
    case 'idle':
      return null;
  }
}

/** Isolated audio-level bar so high-frequency rms updates never re-render
 * DictationHud and animate via compositor-only scaleX transform. */
const DictationMeter = memo(function DictationMeter() {
  const rms = useDictation((s) => s.rms);
  const scale = Math.max(0.06, Math.min(1, rms * 4.2));
  return (
    <span className="ai-dictation-meter" aria-hidden="true">
      <span className="ai-dictation-meter-fill" style={{ transform: `scaleX(${scale.toFixed(3)})` }} />
    </span>
  );
});

export function DictationHud() {
  const window = useWindow();
  const document = window?.document;

  const lifecycle = useDictation(lifecycleOf);
  const { phase } = lifecycle;
  const target = useDictation((s) => s.target);
  const recent = useDictation((s) => s.recent);
  const buffer = useDictation((s) => s.buffer);
  const working = useDictation((s) => s.working);
  const polishing = useDictation((s) => s.polishing);
  const canUndo = useDictation((s) => s.canUndo);
  const error = useDictation((s) => s.error);
  const { pause, resume, finish, cancel, setBuffer, insertBuffer, undo, polish } = useDictation.getState();

  const polishReady = useAi((s) => Boolean(s.status?.tasks?.polish?.ready));
  const ptt = usePushToTalk();
  const pttKey = useKeys(() => keyHint(PUSH_TO_TALK));
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const visible = isDictationVisible(phase);
  const terminal = target?.kind === 'terminal';
  const hasBuffer = Boolean(buffer.trim());
  const showBuffer = terminal || hasBuffer;
  const terminalTarget = useTerminalAiHooks((s) => (target?.kind === 'terminal' ? s.targets[target.id] : undefined));
  const showPlainPasteNote = terminal && /[\r\n]/.test(buffer) && !(terminalTarget?.bracketedPaste?.() ?? false);
  const anchorOf = useMemo(() => (target ? { kind: target.kind, id: target.id } : undefined), [target]);
  const watch = useMemo(() => dictationTargetWatch(anchorOf), [anchorOf]);
  const float = useAnchoredFloat(() => dictationTargetSpot(anchorOf), { enabled: visible, watch });

  // Pending buffer text is checked in the HUD once listening pauses.
  useEffect(() => {
    if (showBuffer && phase === 'paused' && hasBuffer) inputRef.current?.focus();
  }, [showBuffer, phase, hasBuffer]);

  // Escape (and the head's ×) ends the session started any way (button,
  // push-to-talk, the palette), or closes an error; Escape only when it is
  // the overlay on top (the overlay stack). Text dictated and not inserted
  // yet goes with it: a toast says so and keeps it a while, to copy. A
  // press outside leaves it; once it closes with the keyboard in it, the
  // keyboard goes to the place the text went to.
  const registration = useDictation((s) => s.registration);
  const lastTarget = useRef<{ target: NonNullable<typeof target>; registration: symbol }>(undefined);
  useLayoutEffect(() => {
    if (visible) lastTarget.current = target && registration ? { target, registration } : undefined;
  }, [visible, target, registration]);
  const discard = () => {
    const { buffer: kept, target: prevTarget, registration: owner } = useDictation.getState();
    cancel();
    if (kept.trim())
      showToast(t('ai.speech.discarded'), undefined, {
        label: t(prevTarget ? 'ai.speech.restoreDiscarded' : 'ai.speech.copyDiscarded'),
        ttl: UNDO_TTL,
        run: () => {
          if (!prevTarget) void copyWithFeedback(kept);
          else if (owner && targetRegistration(prevTarget) === owner) useDictation.getState().restore(prevTarget, kept);
        },
      });
  };
  const overlay = useOverlay<HTMLDivElement>({
    layer: 'popover',
    open: visible,
    closeOnOutside: false,
    returnFocus: () => {
      if (!lastTarget.current) return false;
      // A reused DOM node cannot stand in for the previous registration.
      focusDictationTarget(lastTarget.current);
      return true;
    },
    onClose: (reason) => {
      if (reason === 'escape') discard();
    },
  });
  const floatRef = float.ref;
  const overlayRef = overlay.ref;
  const setRoot = useCallback(
    (el: HTMLDivElement | null) => {
      floatRef(el);
      overlayRef(el);
    },
    [floatRef, overlayRef],
  );

  // Enter while listening pauses (and sends nothing to the place the
  // keyboard is in); while paused it is the target's again (a chat sends).
  useEffect(() => {
    if (!isDictationLive(phase)) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || (isDomElement(e.target) && e.target.closest('.picker'))) return;
      if (e.key !== 'Enter' || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
      e.preventDefault();
      e.stopPropagation();
      void pause();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [phase, pause]);

  if (!visible || typeof document === 'undefined') return null;

  const isLive = isDictationLive(phase);
  const isBusy = isDictationBusy(phase);
  const pttHint = isLive ? pushToTalkHint(ptt.mode, ptt.key) : undefined;
  const body =
    phase === 'error' ? (
      <div className="ai-dictation-body">
        <div className="ai-overlay-error" role="alert">
          {error}
        </div>
      </div>
    ) : showBuffer ? (
      <div className="ai-dictation-body">
        <textarea
          ref={inputRef}
          className="input ai-dictation-edit"
          rows={3}
          value={buffer}
          placeholder={t('ai.speech.terminalHint')}
          aria-label={t('ai.speech.transcript')}
          onChange={(e) => setBuffer(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !isLive && !isBusy) {
              e.preventDefault();
              insertBuffer();
            }
          }}
        />
        {showPlainPasteNote && (
          <div className="muted small" data-note="plain-paste">
            {t('ai.speech.plainPasteNote')}
          </div>
        )}
        {error && <div className="ai-overlay-error small">{error}</div>}
      </div>
    ) : (
      <div className="ai-dictation-live" aria-live="polite" {...selectScope}>
        {recent.length > 0 ? (
          recent.map((line, i) => <span key={i}>{line}</span>)
        ) : (
          <span className="muted">
            {isLive ? t('ai.speech.appendHint') : pttKey ? t('ai.speech.pausedHintKey', { key: pttKey }) : t('ai.speech.pausedHint')}
          </span>
        )}
        {error && <span className="ai-overlay-error small">{error}</span>}
      </div>
    );

  // A portal whose React parent is the status bar: a right click in it
  // stays here (the browser's menu of the text), never the bar's menu.
  return createPortal(
    <div
      ref={setRoot}
      className="ai-dictation"
      data-float=""
      {...overlay.props}
      style={float.style}
      onContextMenu={(e) => e.stopPropagation()}
    >
      <div className={`ai-dictation-panel${isLive ? ' is-live' : ''}`} role="dialog" aria-label={t('ai.speech.hudTitle')}>
        <div className="ai-dictation-head">
          <StateLabel lifecycle={lifecycle} />
          {phase === 'listening' && <DictationMeter />}
          {(working > 0 || polishing) && (
            <span className="ai-dictation-state small muted">
              <Spinner />
              {t(polishing ? 'ai.speech.polishing' : 'ai.speech.working')}
            </span>
          )}
          {pttHint && <Truncate text={pttHint} className="ai-dictation-hint small muted" />}
          <span className="spacer" />
          <TargetLabel kind={target?.kind} label={target?.label} />
          <IconButton icon={X} label={t('ai.close')} shortcut={keyLabel('escape')} data-dictation-close="" onPress={discard} />
        </div>

        {body}

        <div className="ai-dictation-foot">
          {phase === 'error' ? (
            <>
              <span className="spacer" />
              <button type="button" className="sm" onClick={cancel}>
                {t('ai.close')}
              </button>
            </>
          ) : (
            <>
              {isLive ? (
                <button type="button" className="ghost sm" onClick={() => void pause()}>
                  <Pause /> {t('ai.speech.pause')} <kbd>↵</kbd>
                </button>
              ) : (
                <FootButton className="ghost sm" reason={isBusy ? 'running' : undefined} onPress={() => void resume()}>
                  <Play /> {t('ai.speech.resume')}
                </FootButton>
              )}
              <FootButton
                className="ghost sm"
                hint={t('ai.speech.polishHint')}
                reason={
                  polishing
                    ? 'running'
                    : !polishReady
                      ? { text: t('ai.speech.polishNotConfigured') }
                      : (showBuffer ? !hasBuffer : recent.length === 0)
                        ? { text: t('ai.speech.nothingToPolish') }
                        : undefined
                }
                onPress={() => void polish()}
              >
                <Sparkles /> {t('ai.speech.polish')}
              </FootButton>
              <FootButton
                className="ghost sm"
                reason={polishing ? 'running' : !canUndo ? { text: t('ai.speech.nothingToUndo') } : undefined}
                onPress={() => undo()}
              >
                <Undo2 /> {t('ai.speech.undo')}
              </FootButton>
              <span className="spacer" />
              {showBuffer && (
                <FootButton
                  className="sm"
                  reason={isBusy ? 'running' : hasBuffer ? undefined : { text: t('ai.speech.nothingToInsert') }}
                  onPress={() => insertBuffer()}
                >
                  {t('ai.speech.insert')}
                </FootButton>
              )}
              <FootButton className="primary sm" hint={t('ai.speech.closeHint')} onPress={() => void finish()}>
                <Check /> {t('ai.speech.done')}
              </FootButton>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

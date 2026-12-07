// The floating dictation HUD of a session (dictation.ts), one compact panel
// by its target (above a chat composer, at the bottom of a terminal's pane,
// at an editor's cursor; the bottom of the workspace without one), drawn
// over the page (a portal to the body, opaque under window materials). It
// stays until Esc or Done: the state (listening with its level, paused,
// connecting), where the text goes, the last two texts added (a terminal's
// text to check and edit before Insert), then Pause (Enter) or Resume, AI
// Polish of what the session added, Undo of the last sentence, and Done.
// How push-to-talk's key pauses while it listens is one line of the head,
// cut short when there is no room, so the buttons below never move.
import { memo, useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Check, CircleAlert, FileCode, MessageSquare, Mic, Pause, Play, Sparkles, SquareTerminal, Undo2 } from 'lucide-react';
import { t } from '../../i18n';
import { Spinner } from '../../ui/Spinner';
import { copyWithFeedback, showToast, UNDO_TTL } from '../../ui/toast';
import { useKeys } from '../../keybindings';
import { keyHint } from '../../keymap';
import { gestureOf, keyLabel } from '../../keys';
import { selectScope } from '../../selectionScope';
import { useTerminalAiHooks } from '../../term/aiHooks';
import { useAnchoredFloat } from '../../components/anchoredFloat';
import { useDictation, type DictationPhase } from './dictation';
import { useEscapeLayer } from './escape';
import { PUSH_TO_TALK, usePushToTalk } from './pushToTalk';
import { useAi } from './state';
import { dictationTargetSpot, dictationTargetWatch, type DictationTargetKind } from './targets';

const KIND_ICON = { chat: MessageSquare, terminal: SquareTerminal, editor: FileCode } as const;
const KIND_LABEL = { chat: 'ai.speech.target.chat', terminal: 'ai.speech.target.terminal', editor: 'ai.speech.target.editor' } as const;

const live = (p: DictationPhase) => p === 'connecting' || p === 'listening';

/** How push-to-talk's key pauses: let go of the key held, tap the modifier
 * tapped twice once more, or press the key again. */
export function pushToTalkHint(mode: 'held' | 'latched' | undefined, key: string | undefined): string | undefined {
  if (!mode || !key) return undefined;
  if (mode === 'held') return t('ai.speech.releaseHint', { key: keyLabel(key) });
  const g = gestureOf(key);
  return g ? t('ai.speech.tapHint', { key: keyLabel(g.modifier) }) : t('ai.speech.pressHint', { key: keyLabel(key) });
}

/** "→ Chat · Claude": where the text goes. */
function TargetLabel({ kind, label }: { kind?: DictationTargetKind; label?: string }) {
  if (!kind) return null;
  const Icon = KIND_ICON[kind];
  const text = label ? `${t(KIND_LABEL[kind])} · ${label}` : t(KIND_LABEL[kind]);
  return (
    <span className="ai-dictation-target" title={text}>
      <span aria-hidden>→</span>
      <Icon aria-hidden />
      <span className="ellipsis">{text}</span>
    </span>
  );
}

function StateLabel({ phase, flushing, autoPaused }: { phase: DictationPhase; flushing: boolean; autoPaused: boolean }) {
  if (phase === 'listening')
    return (
      <span className="ai-dictation-state is-recording">
        <span className="ai-dictation-dot" aria-hidden />
        {t('ai.speech.listening')}
      </span>
    );
  if (phase === 'error')
    return (
      <span className="ai-dictation-state is-error">
        <CircleAlert aria-hidden />
        {t('ai.speech.hudTitle')}
      </span>
    );
  if (phase === 'connecting' || flushing)
    return (
      <span className="ai-dictation-state">
        <Spinner />
        {t(phase === 'connecting' ? 'ai.speech.connecting' : 'ai.speech.flushing')}
      </span>
    );
  return (
    <span className="ai-dictation-state">
      <Mic aria-hidden />
      {t(autoPaused ? 'ai.speech.autoPaused' : 'ai.speech.paused')}
    </span>
  );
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
  const phase = useDictation((s) => s.phase);
  const target = useDictation((s) => s.target);
  const recent = useDictation((s) => s.recent);
  const buffer = useDictation((s) => s.buffer);
  const working = useDictation((s) => s.working);
  const flushing = useDictation((s) => s.flushing);
  const polishing = useDictation((s) => s.polishing);
  const autoPaused = useDictation((s) => s.autoPaused);
  const canUndo = useDictation((s) => s.canUndo);
  const error = useDictation((s) => s.error);
  const { pause, resume, finish, cancel, setBuffer, insertBuffer, undo, polish } = useDictation.getState();

  const polishReady = useAi((s) => Boolean(s.status?.tasks?.polish?.ready));
  const ptt = usePushToTalk();
  const pttKey = useKeys(() => keyHint(PUSH_TO_TALK));
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const visible = phase !== 'idle';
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
    if (showBuffer && phase === 'paused' && !flushing && hasBuffer) inputRef.current?.focus();
  }, [showBuffer, phase, flushing, hasBuffer]);

  // Escape ends the session started any way (button, push-to-talk, the
  // palette), or closes an error; only when no float opened later. Text
  // dictated and not inserted yet goes with it: a toast says so and keeps
  // it a while, to copy.
  useEscapeLayer(visible, () => {
    const { buffer: kept, target: prevTarget } = useDictation.getState();
    cancel();
    if (kept.trim())
      showToast(t('ai.speech.discarded'), undefined, {
        label: t(prevTarget ? 'ai.speech.restoreDiscarded' : 'ai.speech.copyDiscarded'),
        ttl: UNDO_TTL,
        run: () => {
          if (prevTarget) useDictation.getState().restore(prevTarget, kept);
          else void copyWithFeedback(kept);
        },
      });
  });

  // Enter while listening pauses (and sends nothing to the place the
  // keyboard is in); while paused it is the target's again (a chat sends).
  useEffect(() => {
    if (!live(phase)) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || (e.target instanceof Element && e.target.closest('.picker'))) return;
      if (e.key !== 'Enter' || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
      e.preventDefault();
      e.stopPropagation();
      void pause();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [phase, pause]);

  if (!visible || typeof document === 'undefined') return null;

  const isLive = live(phase);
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
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !isLive) {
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
    <div ref={float.ref} className="ai-dictation" data-float="" style={float.style} onContextMenu={(e) => e.stopPropagation()}>
      <div className={`ai-dictation-panel${isLive ? ' is-live' : ''}`} role="dialog" aria-label={t('ai.speech.hudTitle')}>
        <div className="ai-dictation-head">
          <StateLabel phase={phase} flushing={flushing} autoPaused={autoPaused} />
          {phase === 'listening' && <DictationMeter />}
          {(working > 0 || polishing) && (
            <span className="ai-dictation-state small muted">
              <Spinner />
              {t(polishing ? 'ai.speech.polishing' : 'ai.speech.working')}
            </span>
          )}
          {pttHint && (
            <span className="ai-dictation-hint small muted ellipsis" title={pttHint}>
              {pttHint}
            </span>
          )}
          <span className="spacer" />
          <TargetLabel kind={target?.kind} label={target?.label} />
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
                <button type="button" className="ghost sm" disabled={flushing} onClick={() => void resume()}>
                  <Play /> {t('ai.speech.resume')}
                </button>
              )}
              <button
                type="button"
                className="ghost sm"
                disabled={polishing || !polishReady || (showBuffer ? !hasBuffer : recent.length === 0)}
                title={polishReady ? t('ai.speech.polishHint') : t('ai.speech.polishNotConfigured')}
                onClick={() => void polish()}
              >
                <Sparkles /> {t('ai.speech.polish')}
              </button>
              <button type="button" className="ghost sm" disabled={!canUndo || polishing} onClick={() => undo()}>
                <Undo2 /> {t('ai.speech.undo')}
              </button>
              <span className="spacer" />
              {showBuffer && (
                <button type="button" className="sm" disabled={!hasBuffer} onClick={() => insertBuffer()}>
                  {t('ai.speech.insert')}
                </button>
              )}
              <button type="button" className="primary sm" title={t('ai.speech.closeHint')} onClick={() => void finish()}>
                <Check /> {t('ai.speech.done')}
              </button>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

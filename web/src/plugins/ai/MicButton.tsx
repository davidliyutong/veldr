// The one microphone button of dictation (a composer's, a terminal pane's
// header): it starts a dictation into its target, and while that listens it
// shows Pause and pauses it; pressed again it resumes. toggleDictation does
// the same for the editors' "Dictate" action.
import { Mic, Pause } from 'lucide-react';
import { t } from '../../i18n';
import { useKeys } from '../../keybindings';
import { withKey } from '../../keymap';
import { useDictation, type DictationTargetInfo } from './dictation';
import { PUSH_TO_TALK } from './pushToTalk';

const isLive = (phase: string) => phase === 'connecting' || phase === 'listening';

/** Pauses or resumes the dictation into target, else starts one there. */
export function toggleDictation(target: DictationTargetInfo): void {
  const st = useDictation.getState();
  if (st.phase !== 'idle' && st.phase !== 'error' && st.target?.kind === target.kind && st.target.id === target.id) void st.toggle();
  else void st.start(target);
}

export interface MicButtonProps {
  /** Where it dictates to; read when pressed (a terminal's title changes). */
  target: () => DictationTargetInfo;
  kind: DictationTargetInfo['kind'];
  id: string;
  /** Its look where it sits (a composer's icon button, a pane header's). */
  className?: string;
  disabled?: boolean;
  tabIndex?: number;
}

export function MicButton({ target, kind, id, className = 'ghost sm icon', disabled, tabIndex }: MicButtonProps) {
  const flushing = useDictation((s) => s.flushing);
  const recording = useDictation((s) => isLive(s.phase) && s.target?.kind === kind && s.target.id === id);
  const startHint = useKeys(() => withKey(t('ai.speech.startHint'), PUSH_TO_TALK));
  return (
    <button
      type="button"
      className={`${className} ai-speech-btn${recording ? ' is-recording' : ''}`}
      disabled={disabled || flushing}
      tabIndex={tabIndex}
      aria-pressed={recording}
      aria-label={recording ? t('ai.speech.pause') : t('ai.speech.start')}
      title={recording ? t('ai.speech.pause') : startHint}
      onClick={() => toggleDictation(target())}
    >
      {recording ? <Pause aria-hidden /> : <Mic aria-hidden />}
    </button>
  );
}

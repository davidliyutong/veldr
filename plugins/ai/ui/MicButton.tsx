// The one microphone button of dictation (a composer's, a terminal pane's
// header): it starts a dictation into its target, and while that listens it
// shows Pause and pauses it; pressed again it resumes. toggleDictation does
// the same for the editors' "Dictate" action. The kit's IconButton: its
// tooltip names push-to-talk's key, and while it cannot start it says why.
import { Mic, Pause } from 'lucide-react';
import { t } from '@host/i18n';
import { IconButton } from '@workspace/ui';
import { hasDictationSession, isDictationBusy, isDictationLive, useDictation, type DictationTargetInfo } from './dictation';
import { PUSH_TO_TALK } from './pushToTalk';

/** Pauses or resumes the dictation into target, else starts one there. */
export function toggleDictation(target: DictationTargetInfo): void {
  const st = useDictation.getState();
  if (st.phase === 'ending') return;
  if (hasDictationSession(st.phase) && st.target?.kind === target.kind && st.target.id === target.id) {
    if (st.phase === 'switching') return;
    void st.toggle();
  } else {
    void st.start(target);
  }
}

export interface MicButtonProps {
  /** Where it dictates to; read when pressed (a terminal's title changes). */
  target: () => DictationTargetInfo;
  kind: DictationTargetInfo['kind'];
  id: string;
  /** Its target takes no text now (a composer sending). */
  disabled?: boolean;
  tabIndex?: number;
}

export function MicButton({ target, kind, id, disabled, tabIndex }: MicButtonProps) {
  const busy = useDictation((s) => isDictationBusy(s.phase));
  const recording = useDictation((s) => isDictationLive(s.phase) && s.target?.kind === kind && s.target.id === id);
  return (
    <IconButton
      icon={recording ? Pause : Mic}
      label={recording ? t('ai.speech.pause') : t('ai.speech.start')}
      command={recording ? undefined : PUSH_TO_TALK}
      pressed={recording}
      tabIndex={tabIndex}
      disabledReason={disabled || busy ? 'running' : undefined}
      onPress={() => toggleDictation(target())}
      data-speech={kind}
      data-recording={recording || undefined}
    />
  );
}

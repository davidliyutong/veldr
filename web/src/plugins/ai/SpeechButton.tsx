// Microphone dictation buttons (MicButton) for Chat Composers and Terminal
// pane headers when plugins.ai.enabled is on and dictation has a model (purpose.ai.speech).
import { useEffect } from 'react';
import { useSettings } from '../../settings';
import { useStore } from '../../state/store';
import type { ComposerSpeechProps } from '../../conversation/aiHooks';
import { useTerminalAiHooks } from '../../term/aiHooks';
import type { HeaderActionsComponent } from '../api';
import { useDictation } from './dictation';
import { MicButton } from './MicButton';

export function SpeechButton({ targetId, label, disabled, viewOnly }: ComposerSpeechProps) {
  const speechEnabled = useSettings((s) => Boolean(s.values['purpose.ai.speech']?.value));

  // Cancel active mic capture if this Composer unmounts while recording for it.
  useEffect(
    () => () => {
      useDictation.getState().endIfTarget({ kind: 'chat', id: targetId });
    },
    [targetId],
  );

  if (!speechEnabled || viewOnly) return null;
  return <MicButton kind="chat" id={targetId} target={() => ({ kind: 'chat', id: targetId, label })} disabled={disabled} />;
}

/** Terminal pane header mic button so voice dictation works without
 * push-to-talk's keys (ai.pushToTalk), or with them unbound. */
export const TerminalSpeechButton: HeaderActionsComponent = ({ m, terminal }) => {
  const viewOnly = useStore((s) => s.viewOnly);
  const speechEnabled = useSettings((s) => Boolean(s.values['purpose.ai.speech']?.value));
  const id = `${m}\0${terminal}`;
  const target = useTerminalAiHooks((s) => s.targets[id]);

  if (!speechEnabled || viewOnly || !target) return null;
  return (
    <MicButton
      kind="terminal"
      id={id}
      className=""
      tabIndex={-1}
      target={() => ({ kind: 'terminal', id, label: useTerminalAiHooks.getState().targets[id]?.label ?? target.label })}
    />
  );
};

// Microphone dictation buttons (MicButton) for Chat Composers and Terminal
// pane headers when plugins.ai.enabled is on and dictation has a model (purpose.ai.speech).
import { useSettings } from '@host/settings';
import type { ComposerSpeechProps } from '@workspace/session-views/conversation/aiHooks';
import { useTerminalAiHooks } from '@host/terminalHooks';
import type { HeaderActionsComponent } from '@host/contributions';
import { MicButton } from './MicButton';

export function SpeechButton({ targetId, label, disabled, viewOnly }: ComposerSpeechProps) {
  const speechEnabled = useSettings((s) => Boolean(s.values['purpose.ai.speech']?.value));

  if (!speechEnabled || viewOnly) return null;
  return <MicButton kind="chat" id={targetId} target={() => ({ kind: 'chat', id: targetId, label })} disabled={disabled} />;
}

/** Terminal pane header mic button so voice dictation works without
 * push-to-talk's keys (ai.pushToTalk), or with them unbound. */
export const TerminalSpeechButton: HeaderActionsComponent = ({ m, terminal }) => {
  const speechEnabled = useSettings((s) => Boolean(s.values['purpose.ai.speech']?.value));
  const id = `${m}\0${terminal}`;
  const target = useTerminalAiHooks((s) => s.targets[id]);

  if (!speechEnabled || !target) return null;
  return (
    <MicButton
      kind="terminal"
      id={id}
      tabIndex={-1}
      target={() => ({ kind: 'terminal', id, label: useTerminalAiHooks.getState().targets[id]?.label ?? target.label })}
    />
  );
};

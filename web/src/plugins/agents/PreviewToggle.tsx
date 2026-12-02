// Terminal pane header button that toggles the Roll-Down Curtain preview
// when a supported coding agent runs in the terminal. While the machine
// cannot tell which session the agent runs, it says so (a marked button:
// the curtain it opens offers the sessions to choose from), with no dialog
// over the terminal.
import { PanelTopOpen, PanelTopClose } from 'lucide-react';
import { agentKind } from '../../conversation/kinds';
import { t } from '../../i18n';
import { agentOf, isAmbiguousSession } from '../../lib/machine';
import { CurtainMode, previewKey, useTerminalPreviewState } from '../../components/terminalPreview/state';
import { useTerms } from '../../state/terms';
import { isLive } from '../../term/protocol';
import type { HeaderActionsComponent } from '../api';
import '../../components/terminalPreview/terminalPreview.css';

export const PreviewToggle: HeaderActionsComponent = ({ m, terminal }) => {
  const record = useTerms((s) => s.machines[m]?.terminals[terminal]);
  const key = previewKey(m, terminal);
  const mode = useTerminalPreviewState((s) => s.panes[key]?.mode ?? CurtainMode.Cli);
  const toggle = useTerminalPreviewState((s) => s.toggle);

  const agent = agentOf(record);
  const kind = agent ? agentKind(agent) : undefined;
  if (!record || !isLive(record) || !kind?.transcript) return null;

  const open = mode !== CurtainMode.Cli;
  const choose = !open && isAmbiguousSession(record);
  const label = open
    ? t('agents.preview.close', { agent: kind.title })
    : choose
      ? t('agents.session.chooseTitle', { agent: kind.title })
      : t('agents.preview.open', { agent: kind.title });

  return (
    <button
      type="button"
      className="agents-preview-toggle"
      aria-label={label}
      aria-pressed={open}
      data-needs-choice={choose ? 'true' : undefined}
      title={label}
      tabIndex={-1}
      onClick={() => toggle(m, terminal)}
    >
      {open ? <PanelTopClose aria-hidden /> : <PanelTopOpen aria-hidden />}
    </button>
  );
};

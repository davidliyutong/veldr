// Terminal pane header button that toggles the Roll-Down Curtain preview
// when a supported coding agent runs in the terminal.
import { PanelTopOpen, PanelTopClose } from 'lucide-react';
import { agentKind } from '../../conversation/kinds';
import { t } from '../../i18n';
import { agentOf } from '../../lib/machine';
import { CurtainMode, previewKey, useTerminalPreviewState } from '../../components/terminalPreview/state';
import { useTerms } from '../../state/terms';
import { isLive } from '../../term/protocol';
import type { HeaderActionsComponent } from '../api';

export const PreviewToggle: HeaderActionsComponent = ({ m, terminal }) => {
  const record = useTerms((s) => s.machines[m]?.terminals[terminal]);
  const key = previewKey(m, terminal);
  const mode = useTerminalPreviewState((s) => s.panes[key]?.mode ?? CurtainMode.Cli);
  const toggle = useTerminalPreviewState((s) => s.toggle);

  const agent = agentOf(record);
  const kind = agent ? agentKind(agent) : undefined;
  if (!record || !isLive(record) || !kind?.transcript) return null;

  const open = mode !== CurtainMode.Cli;
  const label = open ? t('agents.preview.close', { agent: kind.title }) : t('agents.preview.open', { agent: kind.title });

  return (
    <button
      type="button"
      className="agents-preview-toggle"
      aria-label={label}
      aria-pressed={open}
      title={label}
      tabIndex={-1}
      onClick={() => toggle(m, terminal)}
    >
      {open ? <PanelTopClose aria-hidden /> : <PanelTopOpen aria-hidden />}
    </button>
  );
};

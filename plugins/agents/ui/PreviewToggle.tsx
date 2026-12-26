// Terminal pane header button that toggles the Roll-Down Curtain preview
// when a supported coding agent runs in the terminal. While the machine
// cannot tell which session the agent runs, it says so (a marked button:
// the curtain it opens offers the sessions to choose from), with no dialog
// over the terminal.
import { PanelTopOpen, PanelTopClose } from 'lucide-react';
import { agentKind } from '@workspace/client-core/agents';
import { t } from '@host/i18n';
import { agentOf, isAmbiguousSession } from '@host/machine';
import { CurtainMode, previewKey, useTerminalPreviewState } from '@workspace/session-views/terminalPreview/state';
import { useTerms } from '@host/terminals';
import { isLive } from '@workspace/terminal/protocol';
import { IconButton } from '@workspace/ui/IconButton';
import type { HeaderActionsComponent } from '@host/contributions';
import '@workspace/session-views/terminalPreview/terminalPreview.css';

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
    ? t('terminalPreview.close', { agent: kind.title })
    : choose
      ? t('terminalPreview.session.chooseTitle', { agent: kind.title })
      : t('terminalPreview.open', { agent: kind.title });

  return (
    <IconButton
      icon={open ? PanelTopClose : PanelTopOpen}
      label={label}
      pressed={open}
      tabIndex={-1}
      data-agents-preview=""
      data-needs-choice={choose ? 'true' : undefined}
      onPress={() => toggle(m, terminal)}
    />
  );
};

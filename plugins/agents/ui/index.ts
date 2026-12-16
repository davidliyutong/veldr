// The agents plugin: the sessions of the coding agents in the machines'
// terminals (Claude Code, Codex). Its switch, plugins.agents.enabled,
// turns on that each machine finds the session every agent terminal runs
// (docs/features/25-agent-detection.md), which the terminal's record
// carries (agent_session), and which a restore resumes the agent in once
// the machine confirmed it (the hub's route
// /api/m/{id}/p/agents/resolve, restore.ts). Its hub side is
// plugins/agents. A terminal whose agent quit can continue that
// session in a chat (ContinueInChat.tsx, through the chat plugin's
// plugins/chat/imports.ts), with the chat plugin on. Switch Agent Preview
// Layout steps the focused terminal's transcript preview curtain through
// its forms (components/terminalPreview/cycle.ts).
import { Bot } from 'lucide-react';
import { actions } from '@host/workspace';
import { cyclePreview, hasCurtain, PREVIEW_CYCLE_COMMAND } from '@workspace/session-views/terminalPreview/cycle';
import { setTerminalPreviewHost } from '@workspace/session-views/terminalPreview/host';
import { TerminalPreviewCurtain } from '@workspace/session-views/terminalPreview/TerminalPreviewCurtain';
import { t } from '@host/i18n';
import { terms } from '@host/terminals';
import type { PluginDef } from '@host/contributions';
import { usePluginOn } from '@host/registry';
import { ContinueInChat } from './ContinueInChat';
import { PreviewToggle } from './PreviewToggle';
import { activeChatTarget, switchActiveCliToChat } from './switchToChat';

/** The focused pane's terminal, when it has a preview curtain. */
function previewTarget(): { m: string; terminal: string } | undefined {
  const c = actions.focusedContext();
  return c?.terminal && hasCurtain(terms.terminal(c.m, c.terminal)) ? { m: c.m, terminal: c.terminal } : undefined;
}

export const agentsPlugin: PluginDef = {
  id: 'agents',
  terminalPreview: true,
  title: 'agents.title',
  description: 'agents.description',
  icon: Bot,
  // The preview stays longest of a terminal's plugin buttons but the
  // program windows' (it is how an agent's transcript is read, there while
  // the agent runs); Continue in Chat, a hand-off made once, folds before
  // dictation (plugins/api.ts HeaderActionEntry).
  headerActions: [
    { id: 'agents.preview', component: PreviewToggle, priority: 45 },
    { id: 'agents.continue', component: ContinueInChat, priority: 25 },
  ],
  terminalOverlays: [{ id: 'agents.preview', component: TerminalPreviewCurtain }],
  // The preview curtain's Switch to Chat, with the chat plugin on.
  activate(ctx) {
    setTerminalPreviewHost({
      switchToChat: {
        useEnabled: () => usePluginOn('chat'),
        target: activeChatTarget,
        run: (m, terminal, target) => switchActiveCliToChat(m, terminal, target as { kind: string; session: string }),
        label: () => t('agents.switchToChat.label'),
        title: (agent) => t('agents.switchToChat.title', { agent }),
      },
    });
    ctx.onDeactivate(() => setTerminalPreviewHost({ switchToChat: undefined }));
  },
  commands: {
    [PREVIEW_CYCLE_COMMAND]: {
      detached: true,
      enabled: () => !!previewTarget(),
      run() {
        const p = previewTarget();
        if (p) cyclePreview(p.m, p.terminal);
      },
    },
  },
};

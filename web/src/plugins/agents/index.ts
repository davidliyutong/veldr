// The agents plugin: the sessions of the coding agents in the machines'
// terminals (Claude Code, Codex). Its switch, plugins.agents.enabled,
// turns on that each machine finds the session every agent terminal runs
// (docs/features/25-agent-detection.md), which the terminal's record
// carries (agent_session), and which a restore resumes the agent in once
// the machine confirmed it (the hub's route
// /api/m/{id}/p/agents/resolve, restore.ts). Its hub side is
// backend/features/agents. A terminal whose agent quit can continue that
// session in a chat (ContinueInChat.tsx, through the chat plugin's
// plugins/chat/imports.ts), with the chat plugin on. Switch Agent Preview
// Layout steps the focused terminal's transcript preview curtain through
// its forms (components/terminalPreview/cycle.ts).
import { Bot } from 'lucide-react';
import { actions } from '../../actions';
import { cyclePreview, hasCurtain, PREVIEW_CYCLE_COMMAND } from '../../components/terminalPreview/cycle';
import { terms } from '../../state/terms';
import type { PluginDef } from '../api';
import { ContinueInChat } from './ContinueInChat';
import { PreviewToggle } from './PreviewToggle';

/** The focused pane's terminal, when it has a preview curtain. */
function previewTarget(): { m: string; terminal: string } | undefined {
  const c = actions.focusedContext();
  return c?.terminal && hasCurtain(terms.terminal(c.m, c.terminal)) ? { m: c.m, terminal: c.terminal } : undefined;
}

export const agentsPlugin: PluginDef = {
  id: 'agents',
  title: 'agents.title',
  description: 'agents.description',
  icon: Bot,
  domain: 'ai',
  headerActions: [PreviewToggle, ContinueInChat],
  commands: {
    [PREVIEW_CYCLE_COMMAND]: {
      enabled: () => !!previewTarget(),
      run() {
        const p = previewTarget();
        if (p) cyclePreview(p.m, p.terminal);
      },
    },
  },
};

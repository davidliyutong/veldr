// Terminal sessions are identified on the machine. Preview, handoff and
// recovery consume that binding through the terminal record.
import { createElement, lazy, Suspense, type ComponentProps } from 'react';
import { Bot } from 'lucide-react';
import { actions } from '@host/workspace';
import { cyclePreview, hasCurtain, PREVIEW_CYCLE_COMMAND } from '@workspace/session-views/terminalPreview/cycle';
import { setTerminalPreviewHost } from '@workspace/session-views/terminalPreview/host';
import { t } from '@host/i18n';
import { terms, useTerms } from '@host/terminals';
import type { PluginDef } from '@host/contributions';
import { usePluginOn } from '@host/registry';
import { ContinueInChat } from './ContinueInChat';
import { PreviewToggle } from './PreviewToggle';
import { activeChatTarget, switchActiveCliToChat } from './switchToChat';

const LazyTerminalPreviewCurtain = lazy(() =>
  import('@workspace/session-views/terminalPreview/TerminalPreviewCurtain').then((m) => ({
    default: m.TerminalPreviewCurtain,
  })),
);

type TerminalOverlayProps = ComponentProps<NonNullable<PluginDef['terminalOverlays']>[number]['component']>;

function TerminalPreviewCurtainOverlay(props: TerminalOverlayProps) {
  const record = useTerms((s) => s.machines[props.m]?.terminals[props.terminal]);
  if (!hasCurtain(record)) return null;
  return createElement(Suspense, { fallback: null }, createElement(LazyTerminalPreviewCurtain, props));
}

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
  terminalOverlays: [{ id: 'agents.preview', component: TerminalPreviewCurtainOverlay }],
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

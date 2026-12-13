// Lightweight static manifest for the Chat plugin: shared by the lazy shell
// in plugins/index.ts and makeChatPlugin in plugin.ts so settings items,
// keepMounted, and command predicates stay in sync.
import { BotMessageSquare, MessagesSquare } from 'lucide-react';
import { actions } from '../../actions';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import type { LazyPluginStub } from '../lazy';
import { CHAT_PLUGIN, CHAT_VIEW, keptTitle } from './view';

export const chatManifest = {
  id: CHAT_PLUGIN,
  title: 'chat.title',
  description: 'chat.description',
  icon: BotMessageSquare,
  activationEvents: ['onStartupFinished', 'onService:chat.import'],
  settings: {
    section: 'chat',
    hasLayout: true,
    hasExtra: true,
    extraInMachineScope: true,
    items: [{ label: 'chat.manage.trustedTitle' }, { label: 'chat.manage.hostsTitle' }],
  },
  panels: [{ id: CHAT_PLUGIN, title: 'chat.panel.chats', icon: MessagesSquare }],
  paneViews: {
    [CHAT_VIEW]: {
      icon: BotMessageSquare,
      title: (_m, v) => keptTitle(v) || t('chat.pane'),
      showIconOnNamedTab: true,
      keepMounted: (v) => (typeof v.chat === 'string' && v.chat ? ('conversation' as const) : undefined),
    },
  },
  commands: {
    'chat.new': { enabled: () => !useStore.getState().viewOnly && !!actions.focusedContext() },
  },
  statusWidgets: [{ id: 'chat.usage', title: 'chat.usage.title', priority: 25 }],
  hasWorkspaceCreated: true,
  receivesMessages: true,
} as const satisfies LazyPluginStub;

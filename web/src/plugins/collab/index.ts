// Agent Collaboration plugin (docs/features/47-agent-collab.md).
import { Handshake } from 'lucide-react';
import type { PluginDef } from '../api';
import { CollabLinkService, serviceRegistry } from '../platform';
import { collabMessage, useCollab } from './api';
import { CollabOverlays } from './Approvals';
import { CollabPanel } from './CollabPanel';
import { BrowserAgentNotice } from './BrowserNotice';
import { ChatMcpIndicator } from './McpIndicator';
import './openings';
import { COLLAB_PANEL_COMMAND, COLLAB_PLUGIN } from './constants';

// What the chat panes show of the collaboration (their header's indicator)
// and the browser panes (an agent driving the page): there once this module
// is loaded, as the plugin is from the start.
serviceRegistry.provide(CollabLinkService, {
  ChatIndicator: ChatMcpIndicator,
  BrowserAgentNotice,
  getChatSupersededBy: (_m, chat) => useCollab.getState().superseded[chat],
  subscribeChatSuperseded: (onChange) =>
    useCollab.subscribe((s, prev) => {
      if (s.superseded !== prev.superseded) onChange();
    }),
});

export const collabPlugin: PluginDef = {
  id: COLLAB_PLUGIN,
  title: 'plugins.collab.title',
  description: 'plugins.collab.description',
  icon: Handshake,
  activationEvents: ['onStartupFinished', 'onService:collab.link'],
  panels: [{ id: COLLAB_PLUGIN, title: 'plugins.collab.title', icon: Handshake, component: CollabPanel, command: COLLAB_PANEL_COMMAND }],
  overlays: [{ id: 'collab.overlays', component: CollabOverlays }],
  settings: { section: COLLAB_PLUGIN },
  onMessage: collabMessage,
};

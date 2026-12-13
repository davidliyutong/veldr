// Agent Collaboration plugin (docs/features/47-agent-collab.md).
import type { PluginDef } from '../api';
import { manifestBase, manifestSettings } from '../lazy';
import { CollabLinkService, serviceRegistry } from '../platform';
import { useCollab } from './api';
import { CollabOverlays } from './Approvals';
import { BrowserAgentNotice } from './BrowserNotice';
import { CollabPanel } from './CollabPanel';
import { collabManifest } from './manifest';
import { ChatMcpIndicator } from './McpIndicator';
import './openings';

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
  ...manifestBase(collabManifest),
  panels: [{ ...collabManifest.panels[0], component: CollabPanel }],
  overlays: [{ ...collabManifest.overlays[0], component: CollabOverlays }],
  settings: manifestSettings(collabManifest.settings),
};

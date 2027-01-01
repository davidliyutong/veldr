// Agent Collaboration plugin (docs/features/47-agent-collab.md).
import type { PluginDef } from '@host/contributions';
import { manifestBase } from '@host/manifest';
import { CollabLinkService } from '@host/services';
import { bindCollab, useCollab } from './api';
import { CollabOverlays } from './Approvals';
import { BrowserAgentNotice } from './BrowserNotice';
import { CollabPanel } from './CollabPanel';
import { collabManifest } from './manifest';
import { ChatMcpIndicator } from './McpIndicator';
import { followOpenings } from './openings';
import { bindCollabWork, followConfigPublication } from './work';

export const collabPlugin: PluginDef = {
  ...manifestBase(collabManifest),
  activate(ctx) {
    ctx.onDeactivate(bindCollab(ctx.signal));
    ctx.onDeactivate(bindCollabWork(ctx.signal));
    ctx.onDeactivate(followConfigPublication(ctx.signal));
    ctx.onDeactivate(followOpenings(ctx.signal));
    ctx.services.provide(CollabLinkService, {
      ChatIndicator: ChatMcpIndicator,
      BrowserAgentNotice,
      getChatSupersededBy: (_m, chat) => useCollab.getState().superseded[chat],
      subscribeChatSuperseded: (onChange) =>
        useCollab.subscribe((s, prev) => {
          if (s.superseded !== prev.superseded) onChange();
        }),
    });
  },
  panels: [{ ...collabManifest.panels[0], component: CollabPanel }],
  overlays: [{ ...collabManifest.overlays[0], component: CollabOverlays }],
};

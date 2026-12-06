// Agent Collaboration plugin (docs/features/47-agent-collab.md).
import { Handshake } from 'lucide-react';
import type { PluginDef } from '../api';
import { collabMessage } from './api';
import { CollabOverlays } from './Approvals';
import { CollabPanel } from './CollabPanel';
import './openings';
import { COLLAB_PANEL_COMMAND, COLLAB_PLUGIN } from './constants';

export const collabPlugin: PluginDef = {
  id: COLLAB_PLUGIN,
  title: 'plugins.collab.title',
  description: 'plugins.collab.description',
  icon: Handshake,
  activationEvents: ['onStartupFinished'],
  panels: [{ id: COLLAB_PLUGIN, title: 'plugins.collab.title', icon: Handshake, component: CollabPanel, command: COLLAB_PANEL_COMMAND }],
  overlays: [{ id: 'collab.overlays', component: CollabOverlays }],
  settings: { section: COLLAB_PLUGIN },
  onMessage: collabMessage,
};

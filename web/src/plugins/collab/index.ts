// Agent Collaboration plugin (docs/features/47-agent-collab.md).
import { Network } from 'lucide-react';
import type { PluginDef } from '../api';
import { collabMessage } from './api';
import { CollabOverlays } from './Approvals';
import { CollabPanel } from './CollabPanel';

export const collabPlugin: PluginDef = {
  id: 'collab',
  title: 'plugins.collab.title',
  description: 'plugins.collab.description',
  icon: Network,
  panels: [{ id: 'collab', title: 'plugins.collab.title', icon: Network, component: CollabPanel, command: 'view.panel.collab' }],
  statusItems: [CollabOverlays],
  settings: { section: 'collab' },
  onMessage: collabMessage,
};

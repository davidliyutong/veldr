// Lightweight static manifest for the Agent Collaboration plugin: shared by
// the lazy shell in plugins/index.ts and the full plugin in index.ts.
import { Handshake } from 'lucide-react';
import type { LazyPluginStub } from '@host/manifest';
import { collabMessage } from './api';
import { COLLAB_PANEL_COMMAND, COLLAB_PLUGIN } from './constants';

export const collabManifest = {
  id: COLLAB_PLUGIN,
  title: 'plugins.collab.title',
  description: 'plugins.collab.description',
  icon: Handshake,
  activationEvents: ['onStartupFinished', 'onService:collab.link'],
  settings: { section: COLLAB_PLUGIN },
  panels: [{ id: COLLAB_PLUGIN, title: 'plugins.collab.title', icon: Handshake, command: COLLAB_PANEL_COMMAND }],
  overlays: [{ id: 'collab.overlays' }],
  onMessage: collabMessage,
} as const satisfies LazyPluginStub;

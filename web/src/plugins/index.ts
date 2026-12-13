// The app's plugins, in the order the right sidebar, the status bar and
// the settings list them (api.ts). Heavy optional plugins register lightweight
// lazy shells backed by their co-located `plugins/<id>/manifest.ts` so rail
// icons, menus, settings navigation, command predicates and pane titles stay
// in sync with each plugin's full implementation without pulling Monaco,
// Excalidraw, charts or feature panels into the initial JS entry bundle.
import { lazy } from 'react';
import { togglePanel } from '../components/RightBar';
// The AI providers' registry: its settings page and messages (always on).
import '../ai';
import { registerProviderPanel } from '../ai/panels';
import type { PluginDef } from './api';
import { lazyPlugin } from './lazy';
import { definePlugins, setPanelCommand } from './registry';
import { agentsPlugin } from './agents';
import { aiManifest } from './ai/manifest';
import { basketPlugin } from './basket';
import { browserManifest } from './browser/manifest';
import { chatManifest } from './chat/manifest';
import { collabManifest } from './collab/manifest';
import { databasesManifest } from './databases/manifest';
import { filesPlugin } from './files';
import { gitManifest } from './git/manifest';
import { guiManifest } from './gui/manifest';
import { historyManifest } from './history/manifest';
import { monitorManifest } from './monitor/manifest';
import { outputPlugin } from './output';
import { pdfManifest } from './pdf/manifest';
import { searchManifest } from './search/manifest';
import { transfersPlugin } from './transfers';
import { usageManifest } from './usage/manifest';
import { vaultManifest } from './vault/manifest';
import { vscodeManifest } from './vscode/manifest';
import { whiteboardManifest } from './whiteboard/manifest';

// An agent's page in Settings › AI gathers what the features do with it:
// its chats, how AI usage reads its subscription, and how AI assistant tasks run it.
registerProviderPanel({
  id: 'chat.agent',
  type: 'agent',
  component: lazy(() => import('./chat/AgentPanel').then((m) => ({ default: m.ChatAgentPanel }))),
  rowStatus: lazy(() => import('./chat/AgentReach').then((m) => ({ default: m.ChatAgentReach }))),
});
registerProviderPanel({
  id: 'usage.agent',
  type: 'agent',
  component: lazy(() => import('./usage/AgentPanel').then((m) => ({ default: m.UsageAgentPanel }))),
});
registerProviderPanel({
  id: 'ai.agent',
  type: 'agent',
  component: lazy(() => import('./ai/AgentPanel').then((m) => ({ default: m.AiAgentPanel }))),
});
registerProviderPanel({
  id: 'ai.local',
  type: 'local',
  replacesModels: true,
  component: lazy(() => import('./ai/LocalModels').then((m) => ({ default: m.LocalModelsPanel }))),
});

export const appPlugins: readonly PluginDef[] = [
  transfersPlugin,
  lazyPlugin({ ...pdfManifest }, () => import('./pdf').then((m) => m.pdfPlugin)),
  lazyPlugin({ ...guiManifest }, () => import('./gui').then((m) => m.guiPlugin)),
  lazyPlugin({ ...vscodeManifest }, () => import('./vscode').then((m) => m.vscodePlugin)),
  lazyPlugin({ ...browserManifest }, () => import('./browser').then((m) => m.browserPlugin)),
  filesPlugin,
  lazyPlugin({ ...searchManifest }, () => import('./search').then((m) => m.searchPlugin)),
  lazyPlugin({ ...gitManifest }, () => import('./git').then((m) => m.gitPlugin)),
  lazyPlugin({ ...monitorManifest }, () => import('./monitor').then((m) => m.monitorPlugin)),
  lazyPlugin({ ...usageManifest }, () => import('./usage').then((m) => m.usagePlugin)),
  lazyPlugin({ ...vaultManifest }, () => import('./vault').then((m) => m.vaultPlugin)),
  agentsPlugin,
  lazyPlugin({ ...chatManifest }, () => import('./chat/entry').then((m) => m.chatPlugin)),
  lazyPlugin({ ...historyManifest }, () => import('./history').then((m) => m.historyPlugin)),
  lazyPlugin({ ...aiManifest }, () => import('./ai').then((m) => m.aiPlugin)),
  lazyPlugin({ ...whiteboardManifest }, () => import('./whiteboard').then((m) => m.whiteboardPlugin)),
  lazyPlugin({ ...databasesManifest }, () => import('./databases').then((m) => m.databasesPlugin)),
  lazyPlugin({ ...collabManifest }, () => import('./collab').then((m) => m.collabPlugin)),
  basketPlugin,
  outputPlugin,
];

setPanelCommand((panel) => ({ run: () => togglePanel(panel.id) }));
definePlugins([...appPlugins]);

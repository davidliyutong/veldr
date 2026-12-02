// The app's plugins, in the order the right sidebar, the status bar and
// the settings list them (api.ts). Heavy optional plugins register lightweight
// lazy shells so rail icons, menus, settings navigation and pane titles render
// synchronously without pulling Monaco, charts, syntax highlighters or feature
// panels into the initial JS entry bundle.
import { lazy } from 'react';
import {
  Activity,
  BotMessageSquare,
  Database,
  FileDiff,
  FilePen,
  Files,
  Gauge,
  GitBranch,
  GitGraph,
  Globe,
  Handshake,
  History,
  KeyRound,
  MessagesSquare,
  Network,
  PenTool,
  Sparkles,
  StickyNote,
  TextSearch,
} from 'lucide-react';
import { actions, current } from '../actions';
import { hostCaps } from '../host';
import { t } from '../i18n';
import { useStore } from '../state/store';
import * as L from '../term/layout';
import { registerCorePage } from '../components/settings/pages';
import { definePlugins, ensurePluginLoaded, setPanelCommand } from './registry';
import { lazyPlugin } from './lazy';
import { NewTabGroup } from './api';
import { togglePanel } from '../components/RightBar';
import { transfersPlugin } from './transfers';
import { guiPlugin } from './gui';
import { vscodePlugin } from './vscode';
import { agentsPlugin } from './agents';
import { dictationAvailable } from './ai/available';
import { browserMessage } from './browser/api';
import { appIconComponent } from './browser/appIcons';
import { onWebAppsChange, resolveApp, useBrowserTabIndicator, WEBAPPS_PAGE } from './browser/webApps';
import { BROWSER_PLUGIN, BROWSER_VIEW, BrowserCommand, FORWARDS_PANEL, isBrowserView, WEBAPPS_SIDEBAR } from './browser/view';
import { EDITOR_VIEW, FILES_PLUGIN, SCRATCH_KIND } from './files/view';
import { WHITEBOARD_OPEN_COMMAND, WHITEBOARD_PANEL, WHITEBOARD_PANEL_COMMAND, WHITEBOARD_PLUGIN, WHITEBOARD_VIEW } from './whiteboard/view';
import { vaultMessage } from './vault/api';
import { collabMessage } from './collab/api';
import { COLLAB_PANEL_COMMAND, COLLAB_PLUGIN } from './collab/constants';
import { DATABASES_OPEN_COMMAND, DATABASES_PLUGIN, DATABASES_VIEW, databaseViewTitle, sqlitePathOf } from './databases/view';
// The AI providers' registry: its settings page and messages (always on).
import '../ai';
import { registerProviderPanel } from '../ai/panels';

const baseName = (p: string): string => {
  const s = p.replace(/\/+$/, '');
  const i = s.lastIndexOf('/');
  return i < 0 ? s : s.slice(i + 1) || '/';
};

const parentOf = (p: string): string => {
  const s = p.replace(/\/+$/, '');
  const i = s.lastIndexOf('/');
  return i <= 0 ? '/' : s.slice(0, i);
};

const joinPosix = (a: string, b: string): string => (a.endsWith('/') ? a + b : `${a}/${b}`);

const urlHost = (raw: string): string => {
  try {
    return new URL(raw).host || raw;
  } catch {
    return raw;
  }
};

function focusedBrowser(): boolean {
  const c = current();
  const leaf = c?.tab && c.focused ? L.leafOf(c.tab.root, c.focused) : null;
  return !!(c && leaf && L.isPluginLeaf(leaf) && isBrowserView(leaf.view));
}

function gitDiffTitle(v: L.PluginView): string {
  const path = typeof v.path === 'string' ? v.path : '';
  const name = baseName(path);
  const mode = typeof v.mode === 'string' ? v.mode : 'worktree';
  const rev = typeof v.rev === 'string' ? v.rev.slice(0, 7) : '';
  const rev2 = typeof v.rev2 === 'string' ? v.rev2.slice(0, 7) : '';
  switch (mode) {
    case 'worktree':
      return t('git.diff.worktreeTitle', { name });
    case 'staged':
      return t('git.diff.stagedTitle', { name });
    case 'commit':
      return `${name} (${rev})`;
    default:
      return `${name} (${rev} ↔ ${rev2})`;
  }
}

// Desktop-only Settings core page: Web Apps & Profiles (GET/PUT /api/web-apps).
registerCorePage({
  id: WEBAPPS_PAGE,
  order: 75,
  label: () => t('browser.webApps.settingsTitle'),
  visible: () => hostCaps().webApps,
  component: lazy(() => import('./browser/WebAppsSettings').then((m) => ({ default: m.WebAppsSettings }))),
});

const browserPlugin = lazyPlugin(
  {
    id: BROWSER_PLUGIN,
    title: 'browser.title',
    description: 'browser.description',
    icon: Globe,
    settings: { section: 'browser' },
    panels: [{ id: FORWARDS_PANEL, title: 'browser.forwardsPanel.title', icon: Network, command: BrowserCommand.Forwards }],
    sidebar: [{ id: WEBAPPS_SIDEBAR, visible: () => hostCaps().webApps }],
    paneViews: {
      [BROWSER_VIEW]: {
        icon: Globe,
        iconFor: (_m, v) => (typeof v.app === 'string' && v.app ? appIconComponent(resolveApp(v.app)) : undefined),
        title: (_m, v) =>
          typeof v.app === 'string' && v.app
            ? (resolveApp(v.app)?.name ?? t('browser.webApps.unknownAppTitle'))
            : typeof v.title === 'string' && v.title
              ? v.title
              : typeof v.url === 'string' && v.url
                ? urlHost(v.url)
                : t('browser.title'),
        subscribe: onWebAppsChange,
        useTabIndicator: useBrowserTabIndicator,
      },
    },
    commands: {
      [BrowserCommand.Open]: { enabled: () => !useStore.getState().viewOnly && !!actions.focusedContext() },
      [BrowserCommand.Reload]: { enabled: focusedBrowser },
      [BrowserCommand.FocusAddress]: { enabled: focusedBrowser },
    },
    newTabItems: [{ id: BROWSER_PLUGIN, title: 'browser.title', icon: Globe }],
    onMessage: browserMessage,
  },
  () => import('./browser').then((m) => m.browserPlugin),
);

const filesPlugin = lazyPlugin(
  {
    id: FILES_PLUGIN,
    title: 'files.title',
    description: 'files.description',
    icon: Files,
    settings: { section: 'files' },
    panels: [{ id: 'files', title: 'files.title', icon: Files, command: 'view.panel.files' }],
    paneViews: {
      [EDITOR_VIEW]: {
        icon: FilePen,
        title: (_m, v) => baseName(typeof v.path === 'string' ? v.path : '') || 'editor',
        path: (_m, v) => (typeof v.path === 'string' && v.path ? v.path : undefined),
        directory: (_m, v) => (typeof v.path === 'string' && v.path ? parentOf(v.path) : undefined),
        preview: (_m, v) => v.preview === true,
      },
      // A scratchpad (files/scratch.ts).
      [SCRATCH_KIND]: { icon: StickyNote, title: () => t('files.scratch.title') },
    },
    newTabItems: [{ id: SCRATCH_KIND, title: 'files.scratch.title', icon: StickyNote, group: NewTabGroup.Notes }],
  },
  // Load git in parallel before files resolves so file-tree decorations,
  // useShownDirs listeners and editor quick-diff providers are registered
  // before FilesPanel or EditorPane mounts.
  async () => {
    const [filesMod] = await Promise.all([import('./files'), ensurePluginLoaded('git').catch(() => undefined)]);
    return filesMod.filesPlugin;
  },
);

const searchPlugin = lazyPlugin(
  {
    id: 'search',
    title: 'search.title',
    description: 'search.description',
    icon: TextSearch,
    panels: [{ id: 'search', title: 'search.title', icon: TextSearch, command: 'view.panel.search' }],
  },
  () => import('./search').then((m) => m.searchPlugin),
);

const gitPlugin = lazyPlugin(
  {
    id: 'git',
    title: 'git.title',
    description: 'git.description',
    icon: GitBranch,
    settings: { section: 'git' },
    panels: [{ id: 'git', title: 'git.title', icon: GitBranch, command: 'view.panel.git' }],
    paneViews: {
      graph: {
        icon: GitGraph,
        title: (_m, v) => t('git.graph.title', { repo: baseName(String(v.repo ?? '')) }),
        directory: (_m, v) => (typeof v.repo === 'string' ? v.repo : undefined),
      },
      diff: {
        icon: FileDiff,
        title: (_m, v) => gitDiffTitle(v),
        path: (_m, v) =>
          typeof v.repo === 'string' && v.repo && typeof v.path === 'string' && v.path ? joinPosix(v.repo, v.path) : undefined,
        directory: (_m, v) =>
          typeof v.repo === 'string' && v.repo && typeof v.path === 'string' && v.path ? parentOf(joinPosix(v.repo, v.path)) : undefined,
      },
    },
    commands: { 'git.graph': {} },
  },
  () => import('./git').then((m) => m.gitPlugin),
);

const monitorPlugin = lazyPlugin(
  {
    id: 'monitor',
    title: 'monitor.title',
    description: 'monitor.description',
    icon: Activity,
    settings: { section: 'monitor' },
    panels: [{ id: 'monitor', title: 'monitor.taskManager', icon: Activity, command: 'view.panel.monitor' }],
    statusWidgets: [{ id: 'monitor', title: 'monitor.title' }],
    newTabItems: [{ id: 'monitor', title: 'monitor.taskManager', icon: Activity }],
    hasBackgroundStatus: true,
  },
  () => import('./monitor').then((m) => m.monitorPlugin),
);

const usagePlugin = lazyPlugin(
  {
    id: 'usage',
    title: 'usage.title',
    description: 'usage.description',
    icon: Gauge,
    settings: { section: 'usage', hasLayout: true, controlKeys: ['usage.prices'] },
    panels: [{ id: 'usage', title: 'usage.title', icon: Gauge, command: 'view.panel.usage' }],
    statusWidgets: [
      { id: 'usage.session', title: 'usage.session.title' },
      { id: 'usage', title: 'usage.title' },
    ],
    receivesMessages: true,
  },
  () => import('./usage').then((m) => m.usagePlugin),
);

const vaultPlugin = lazyPlugin(
  {
    id: 'vault',
    title: 'plugins.vault.title',
    description: 'plugins.vault.description',
    icon: KeyRound,
    settings: { section: 'vault', hasExtra: true },
    panels: [{ id: 'vault', title: 'plugins.vault.title', icon: KeyRound, command: 'view.panel.vault' }],
    hasBackgroundStatus: true,
    onMessage: vaultMessage,
  },
  () => import('./vault').then((m) => m.vaultPlugin),
);

const chatPlugin = lazyPlugin(
  {
    id: 'chat',
    title: 'chat.title',
    description: 'chat.description',
    icon: BotMessageSquare,
    settings: { section: 'chat', hasLayout: true, hasExtra: true },
    panels: [{ id: 'chat', title: 'chat.panel.chats', icon: MessagesSquare }],
    paneViews: {
      chat: {
        icon: BotMessageSquare,
        title: (_m, v) => (typeof v.title === 'string' && v.title ? v.title.slice(0, 500) : t('chat.pane')),
      },
    },
    commands: {
      'chat.new': { enabled: () => !useStore.getState().viewOnly && !!actions.focusedContext() },
    },
    statusWidgets: [{ id: 'chat.usage', title: 'chat.usage.title' }],
    hasBackgroundStatus: true,
    hasWorkspaceCreated: true,
    receivesMessages: true,
  },
  () => import('./chat/entry').then((m) => m.chatPlugin),
);

const historyPlugin = lazyPlugin(
  {
    id: 'history',
    title: 'history.title',
    description: 'history.description',
    icon: History,
    settings: { section: 'history', hasExtra: true },
    hasBackgroundStatus: true,
  },
  () => import('./history').then((m) => m.historyPlugin),
);

// The local engine's page in Settings › AI lists its models, downloaded by the AI assistant.
registerProviderPanel({
  id: 'ai.local',
  type: 'local',
  replacesModels: true,
  component: lazy(() => import('./ai/LocalModels').then((m) => ({ default: m.LocalModelsPanel }))),
});

const aiPlugin = lazyPlugin(
  {
    id: 'ai',
    title: 'ai.title',
    description: 'ai.description',
    icon: Sparkles,
    settings: { section: 'ai', hasLayout: true, controlKeys: ['ai.translate.defaultLanguage', 'ai.commit.language'] },
    statusWidgets: [{ id: 'ai.translate', title: 'ai.translate.statusWidget' }],
    // Push-to-talk's command (plugins/ai/index.ts): a chord or a key a
    // browser pane forwards runs it, before the plugin loads too.
    commands: { 'ai.pushToTalk': { enabled: dictationAvailable } },
    hasBackgroundStatus: true,
    receivesMessages: true,
  },
  () => import('./ai').then((m) => m.aiPlugin),
);

const whiteboardPlugin = lazyPlugin(
  {
    id: WHITEBOARD_PLUGIN,
    title: 'whiteboard.title',
    description: 'whiteboard.description',
    icon: PenTool,
    panels: [{ id: WHITEBOARD_PANEL, title: 'whiteboard.panel.title', icon: PenTool, command: WHITEBOARD_PANEL_COMMAND }],
    paneViews: {
      [WHITEBOARD_VIEW]: {
        icon: PenTool,
        title: () => t('whiteboard.title'),
      },
    },
    commands: {
      [WHITEBOARD_OPEN_COMMAND]: { enabled: () => !useStore.getState().viewOnly && !!actions.focusedContext() },
    },
    newTabItems: [{ id: WHITEBOARD_PLUGIN, title: 'whiteboard.newTab', icon: PenTool, group: NewTabGroup.Notes }],
    receivesMessages: true,
  },
  () => import('./whiteboard').then((m) => m.whiteboardPlugin),
);

const databasesPlugin = lazyPlugin(
  {
    id: DATABASES_PLUGIN,
    title: 'databases.title',
    description: 'databases.description',
    icon: Database,
    settings: { section: 'databases' },
    paneViews: {
      [DATABASES_VIEW]: {
        icon: Database,
        title: (_m, v) => databaseViewTitle(v),
        path: (_m, v) => sqlitePathOf(v),
      },
    },
    commands: {
      [DATABASES_OPEN_COMMAND]: { enabled: () => !!actions.focusedContext() },
    },
    newTabItems: [{ id: DATABASES_PLUGIN, title: 'databases.title', icon: Database }],
  },
  () => import('./databases').then((m) => m.databasesPlugin),
);

const collabPlugin = lazyPlugin(
  {
    id: COLLAB_PLUGIN,
    title: 'plugins.collab.title',
    description: 'plugins.collab.description',
    icon: Handshake,
    settings: { section: 'collab' },
    panels: [{ id: COLLAB_PLUGIN, title: 'plugins.collab.title', icon: Handshake, command: COLLAB_PANEL_COMMAND }],
    hasBackgroundStatus: true,
    onMessage: collabMessage,
  },
  () => import('./collab').then((m) => m.collabPlugin),
);

setPanelCommand((panel) => ({ run: () => togglePanel(panel.id) }));
definePlugins([
  transfersPlugin,
  guiPlugin,
  vscodePlugin,
  browserPlugin,
  filesPlugin,
  searchPlugin,
  gitPlugin,
  monitorPlugin,
  usagePlugin,
  vaultPlugin,
  agentsPlugin,
  chatPlugin,
  historyPlugin,
  aiPlugin,
  whiteboardPlugin,
  databasesPlugin,
  collabPlugin,
]);

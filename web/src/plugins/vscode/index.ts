// VS Code (docs/features/05-vscode-panes.md) as a plugin: code-server's
// windows in isolated-origin native panes, the commands that open them
// (a folder, its changes, Git Graph) and the buttons and menu items that
// offer them. Off, nothing offers VS Code, its panes say so via PluginPane
// and the hub refuses its routes (backend/features/vscode), so code-server
// is neither fetched nor started. Persisted layouts keep CodeLeaf ({code: …}),
// adapted via legacyLeafKind: 'code'. Controlled by plugins.vscode.enabled
// (off by default).
import { actions, current, placeOpen } from '../../actions';
import { registerDebugHandle } from '../../debugHandle';
import { host, hostCaps } from '../../host';
import { t } from '../../i18n';
import { registerNativeFocusProvider } from '../../nativeFocus';
import { canGo } from '../../paneHistory';
import { useStore } from '../../state/store';
import { terms } from '../../state/terms';
import * as L from '../../term/layout';
import type { PluginDef } from '../api';
import { CodeEditorService, toDisposable } from '../platform';
import { codeEditorApi, openCode, openDiff, openGitGraph } from './actions';
import { resetBridgeState } from './bridge';
import { cancelPendingPastes, followFocusedTerminals, vscodeHubEvents } from './bridgeHandlers';
import { CodeLayer, CodePaneHeader, CodeSlot, destroyLiveFrames, VscodeHeaderActions } from './CodeLayer';
import { focusFrame, focusedFrame, frameKey, useFrames } from './frames';
import { codePaneMenu, vscodeMenus } from './menus';
import { CODE_VIEW, CodeIcon, codePaneFolder, codePaneTitle, VSCODE_PLUGIN } from './view';

const can = () => !useStore.getState().viewOnly && !!actions.focusedContext();

/** Whether the focused pane of the tab shown is a VS Code pane. */
function codePaneFocused(): boolean {
  const c = current();
  const leaf = c?.tab && c.focused ? L.leafOf(c.tab.root, c.focused) : null;
  return !!leaf && L.isCodeLeaf(leaf);
}

export const vscodePlugin: PluginDef = {
  id: VSCODE_PLUGIN,
  title: 'plugins.vscode.title',
  description: 'plugins.vscode.description',
  icon: CodeIcon,
  activationEvents: ['onStartupFinished', 'onService:vscode.editor'],
  legacyLeafKind: 'code',
  liveViews: true,
  overlays: [{ id: 'vscode.layer', component: CodeLayer }],
  paneViews: {
    [CODE_VIEW]: {
      icon: CodeIcon,
      title: codePaneTitle,
      aboutTitle: () => t('code.title'),
      path: (_m, view) => codePaneFolder(view),
      directory: (_m, view) => codePaneFolder(view),
      header: CodePaneHeader,
      menu: codePaneMenu,
      focus: (m, _pane, view) => focusFrame(frameKey(m, view.id)),
      component: CodeSlot,
    },
  },
  headerActions: [{ id: 'vscode.terminal', component: VscodeHeaderActions }],
  menus: vscodeMenus,
  hubEvents: vscodeHubEvents,
  async beforeDock(m, leaves) {
    if (!hostCaps().isolatedVscode) return;
    const h = host();
    const tasks: Promise<unknown>[] = [];
    for (const leaf of leaves) {
      if (L.isCodeLeaf(leaf)) {
        tasks.push(h.vscode.reparent({ viewId: frameKey(m, leaf.code.id), target: { window: 'main' } }));
      }
    }
    if (tasks.length) await Promise.allSettled(tasks);
  },
  settings: {
    section: 'codeServer',
    aliases: ['vscode'],
    keywords: ['vscode'],
  },
  // VS Code for the workspace's folder, as a tab of its own.
  newTabItems: () => [{ id: 'code', title: 'plugins.vscode.title', icon: CodeIcon, run: (m) => void openCode(m) }],
  commands: {
    'code.open': {
      enabled: can,
      run() {
        const c = actions.focusedContext();
        if (!c) return;
        // On a VS Code pane it hides VS Code again, as its own cmd+j hides
        // its panel: what was shown before it (Go Back) is shown again.
        if (codePaneFocused() && canGo(-1, placeOpen)) return actions.goPane(-1);
        void openCode(c.m, c.cwd);
      },
    },
    'code.diff': {
      enabled: can,
      run() {
        const c = actions.focusedContext();
        if (c) void openDiff(c.m, c.cwd, c.pane);
      },
    },
    'code.gitGraph': {
      enabled: can,
      run() {
        const c = actions.focusedContext();
        if (c) void openGitGraph(c.m, c.cwd, c.pane);
      },
    },
  },
  activate(ctx) {
    ctx.services.provide(CodeEditorService, codeEditorApi);
    ctx.disposables.add(
      toDisposable(
        registerNativeFocusProvider({
          keyContext: () => (focusedFrame() ? 'vscode' : undefined),
          syncFocusedPane() {
            const frame = focusedFrame();
            const fr = frame ? useFrames.getState().frames[frame] : undefined;
            if (fr) terms.mutate(fr.m, (l) => L.focusPane(l, L.codeKey(fr.id)));
          },
        }),
      ),
    );
    ctx.disposables.add(toDisposable(registerDebugHandle('frames', useFrames)));
    ctx.disposables.add(toDisposable(followFocusedTerminals()));
    ctx.onDeactivate(() => {
      cancelPendingPastes();
      resetBridgeState();
      destroyLiveFrames();
    });
  },
};

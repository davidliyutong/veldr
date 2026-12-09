// VS Code (docs/features/05-vscode-panes.md) as a plugin: code-server's
// windows in isolated-origin native panes, the commands that open them
// (a folder, its changes, Git Graph) and the buttons and menu items that
// offer them. Off, nothing offers VS Code, its panes say so and the hub
// refuses its routes (backend/features/vscode), so code-server is neither
// fetched nor started. The layout keeps VS Code panes ({code: …}) whether
// it is on or off. Controlled by plugins.vscode.enabled (off by default).
import { actions, current, placeOpen } from '../../actions';
import { canGo } from '../../paneHistory';
import { useStore } from '../../state/store';
import * as L from '../../term/layout';
import type { PluginDef } from '../api';
import { CodeIcon } from '../../components/icons';

const can = () => !useStore.getState().viewOnly && !!actions.focusedContext();

/** Whether the focused pane of the tab shown is a VS Code pane. */
function codePaneFocused(): boolean {
  const c = current();
  const leaf = c?.tab && c.focused ? L.leafOf(c.tab.root, c.focused) : null;
  return !!leaf && L.isCodeLeaf(leaf);
}

export const vscodePlugin: PluginDef = {
  id: 'vscode',
  title: 'plugins.vscode.title',
  description: 'plugins.vscode.description',
  icon: CodeIcon,
  // VS Code for the workspace's folder, as a tab of its own.
  newTabItems: () => [{ id: 'code', title: 'plugins.vscode.title', icon: CodeIcon, run: (m) => void actions.openCode(m) }],
  commands: {
    'code.open': {
      enabled: can,
      run() {
        const c = actions.focusedContext();
        if (!c) return;
        // On a VS Code pane it hides VS Code again, as its own cmd+j hides
        // its panel: what was shown before it (Go Back) is shown again.
        if (codePaneFocused() && canGo(-1, placeOpen)) return actions.goPane(-1);
        void actions.openCode(c.m, c.cwd);
      },
    },
    'code.diff': {
      enabled: can,
      run() {
        const c = actions.focusedContext();
        if (c) void actions.openDiff(c.m, c.cwd, c.pane);
      },
    },
    'code.gitGraph': {
      enabled: can,
      run() {
        const c = actions.focusedContext();
        if (c) void actions.openGitGraph(c.m, c.cwd, c.pane);
      },
    },
  },
};

// VS Code (docs/features/05-vscode-panes.md) as a plugin: code-server's
// windows in isolated-origin native panes, the commands that open them
// (a folder, its changes, Git Graph) and the buttons and menu items that
// offer them. Off, nothing offers VS Code, its panes say so via PluginPane
// and the hub refuses its routes (backend/features/vscode), so code-server
// is neither fetched nor started. Persisted layouts keep CodeLeaf ({code: …}),
// adapted via legacyLeafKind: 'code'. Controlled by plugins.vscode.enabled
// (off by default).
import { actions, placeOpen } from '../../actions';
import { registerDebugHandle } from '../../debugHandle';
import { host, hostCaps } from '../../host';
import { registerNativeFocusProvider } from '../../nativeFocus';
import { canGo } from '../../workbench/paneHistory';
import { useStore } from '../../state/store';
import { terms } from '../../state/terms';
import * as L from '../../workbench/layout';
import { FileDiff, GitGraph, Power, RotateCw } from 'lucide-react';
import { refsOf } from '../../objects';
import type { CommandDef, CommandTargets, PluginDef } from '../api';
import { manifestBase, manifestSettings } from '../lazy';
import { CodeEditorService, toDisposable } from '../platform';
import { codeEditorApi, openCode, openDiff, openGitGraph, reloadCode, stopCode } from './actions';
import { resetBridgeState } from './bridge';
import { cancelPendingPastes, followFocusedTerminals, vscodeHubEvents } from './bridgeHandlers';
import { CodeLayer, CodeSlot, destroyLiveFrames, VscodeHeaderActions } from './CodeLayer';
import { focusFrame, focusedFrame, frameKey, useFrames } from './frames';
import { codeOff, codePaneOf, focusedCodePane, vscodeMachineOf, vscodeManifest } from './manifest';
import { codePaneMenu, vscodeMenus } from './menus';
import { CODE_VIEW, CodeIcon } from './view';

const can = () => !useStore.getState().viewOnly && !!actions.focusedContext();

/** The terminal a command acts on: the one of its target (a terminal's
 * menu, its header's button), else the focused pane's; with the folder
 * VS Code opens (the terminal's directory) and the pane it opens beside. */
function terminalOf(targets?: CommandTargets): { m: string; cwd?: string; from?: string } | undefined {
  const ref = targets ? refsOf(targets, 'terminal')[0] : undefined;
  if (ref) return { m: ref.m, cwd: terms.directory(ref.m, ref.terminal), from: ref.terminal };
  const c = actions.focusedContext();
  return c ? { m: c.m, cwd: c.cwd, from: c.pane } : undefined;
}

/** A command of VS Code's on a terminal (CommandDef.targets): view only it
 * cannot run; without a target it acts on the focused pane, as its key does. */
const onTerminal = (
  id: 'code.open' | 'code.diff' | 'code.gitGraph',
  icon: CommandDef['icon'],
  run: (at: NonNullable<ReturnType<typeof terminalOf>>) => void,
): CommandDef => ({
  ...vscodeManifest.commands[id],
  icon,
  disabledReason: () => (useStore.getState().viewOnly ? 'viewOnly' : undefined),
  // No keyTargets: as the pane commands' (commands.ts), a terminal's menu is
  // opened from its pane, which a press there focuses, so its key acts on it.
  run(targets) {
    const at = terminalOf(targets);
    if (at) run(at);
  },
});

export const vscodePlugin: PluginDef = {
  ...manifestBase(vscodeManifest),
  overlays: [{ ...vscodeManifest.overlays[0], component: CodeLayer }],
  paneViews: {
    [CODE_VIEW]: {
      ...vscodeManifest.paneViews[CODE_VIEW],
      menu: codePaneMenu,
      focus: (m, _pane, view) => focusFrame(frameKey(m, view.id)),
      component: CodeSlot,
    },
  },
  // Three buttons with keys and menu items of their own: the first of a
  // terminal's plugin buttons to fold (plugins/api.ts).
  headerActions: [{ ...vscodeManifest.headerActions[0], component: VscodeHeaderActions }],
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
  settings: manifestSettings(vscodeManifest.settings),
  // VS Code for the workspace's folder, as a tab of its own.
  newTabItems: () => [{ ...vscodeManifest.newTabItems[0], run: (m) => void openCode(m) }],
  commands: {
    'code.open': {
      ...onTerminal('code.open', CodeIcon, (at) => void openCode(at.m, at.cwd)),
      run(targets) {
        if (!targets) {
          if (!can()) return;
          // On a VS Code pane it hides VS Code again, as its own cmd+j hides
          // its panel: what was shown before it (Go Back) is shown again.
          if (focusedCodePane() && canGo(-1, placeOpen)) return actions.goPane(-1);
        }
        const at = terminalOf(targets);
        if (at) void openCode(at.m, at.cwd);
      },
    },
    'code.diff': onTerminal('code.diff', FileDiff, (at) => void openDiff(at.m, at.cwd, at.from)),
    'code.gitGraph': onTerminal('code.gitGraph', GitGraph, (at) => void openGitGraph(at.m, at.cwd, at.from)),
    // A VS Code pane's window loaded again, while VS Code runs for it.
    'code.reload': {
      ...vscodeManifest.commands['code.reload'],
      icon: RotateCw,
      disabledReason(targets) {
        if (useStore.getState().viewOnly) return 'viewOnly';
        const at = codePaneOf(targets);
        return at ? codeOff(at.m) : undefined;
      },
      run(targets) {
        const at = codePaneOf(targets);
        if (at) reloadCode(at.m, at.id);
      },
    },
    // A machine's code-server stopped, after asking: it serves every
    // window's and every client's VS Code panes there.
    'code.stop': {
      ...vscodeManifest.commands['code.stop'],
      icon: Power,
      disabledReason: (targets) => (useStore.getState().viewOnly ? 'viewOnly' : vscodeMachineOf(targets) ? 'offline' : undefined),
      run(targets) {
        const m = vscodeMachineOf(targets);
        if (m) void stopCode(m);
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

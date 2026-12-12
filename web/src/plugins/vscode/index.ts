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
import { FileDiff, GitGraph, Power, RotateCw } from 'lucide-react';
import { refsOf } from '../../objects';
import type { DisabledReason } from '../../ui/disabled';
import type { CommandDef, CommandTargets, PluginDef } from '../api';
import { CodeEditorService, toDisposable } from '../platform';
import { codeEditorApi, openCode, openDiff, openGitGraph, reloadCode, stopCode } from './actions';
import { resetBridgeState } from './bridge';
import { cancelPendingPastes, followFocusedTerminals, vscodeHubEvents } from './bridgeHandlers';
import { CodeLayer, CodeSlot, destroyLiveFrames, VscodeHeaderActions } from './CodeLayer';
import { focusFrame, focusedFrame, frameKey, useFrames } from './frames';
import { codePaneMenu, vscodeMenus } from './menus';
import { CODE_VIEW, CodeIcon, codePaneFolder, codePaneTitle, VSCODE_PLUGIN } from './view';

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
const onTerminal = (icon: CommandDef['icon'], run: (at: NonNullable<ReturnType<typeof terminalOf>>) => void): CommandDef => ({
  targets: ['terminal'],
  icon,
  enabled: (targets) => !useStore.getState().viewOnly && (targets ? true : !!actions.focusedContext()),
  disabledReason: () => (useStore.getState().viewOnly ? 'viewOnly' : undefined),
  // No keyTargets: as the pane commands' (commands.ts), a terminal's menu is
  // opened from its pane, which a press there focuses, so its key acts on it.
  run(targets) {
    const at = terminalOf(targets);
    if (at) run(at);
  },
});

/** Whether the focused pane of the tab shown is a VS Code pane. */
function codePaneFocused(): boolean {
  return !!focusedCodePane();
}

/** The focused pane of the tab shown, when it is a VS Code pane: its
 * machine and its window's id. */
function focusedCodePane(): { m: string; id: string } | undefined {
  const c = current();
  const leaf = c?.tab && c.focused ? L.leafOf(c.tab.root, c.focused) : null;
  return leaf && L.isCodeLeaf(leaf) ? { m: c!.m, id: leaf.code.id } : undefined;
}

/** The VS Code pane a command acts on: its target's (the pane's menu, its
 * header's button), else the focused pane when it is one. */
function codePaneOf(targets?: CommandTargets): { m: string; id: string } | undefined {
  if (!targets) return focusedCodePane();
  const ref = refsOf(targets, 'pane')[0];
  const layout = ref ? terms.layout(ref.m) : undefined;
  const leaf = ref && layout ? L.findLeaf(layout, ref.pane) : null;
  return leaf && L.isCodeLeaf(leaf) ? { m: ref!.m, id: leaf.code.id } : undefined;
}

/** The machine whose VS Code a command stops: its target's (a machine's
 * menu, a VS Code pane's), else the focused pane's, else the one shown. */
function machineOf(targets?: CommandTargets): string | undefined {
  if (targets) return refsOf(targets, 'machine')[0]?.m;
  return actions.focusedContext()?.m ?? useStore.getState().machineId ?? undefined;
}

/** Why a machine's VS Code panes have no window to reload: its
 * code-server stopped from this page, the machine disabled. */
function codeOff(m: string): DisabledReason | undefined {
  const s = useStore.getState();
  if (useFrames.getState().stopped[m]) return { text: t('code.stopped', { machine: s.machines[m]?.label ?? m }) };
  return s.machines[m]?.status === 'disabled' ? 'offline' : undefined;
}

/** Whether a machine is connected: its code-server can be asked to stop. */
const connected = (m: string | undefined) => !!m && useStore.getState().machines[m]?.status === 'ready';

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
      menu: codePaneMenu,
      focus: (m, _pane, view) => focusFrame(frameKey(m, view.id)),
      component: CodeSlot,
    },
  },
  // Three buttons with keys and menu items of their own: the first of a
  // terminal's plugin buttons to fold (plugins/api.ts).
  headerActions: [{ id: 'vscode.terminal', component: VscodeHeaderActions, priority: 5 }],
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
      ...onTerminal(CodeIcon, (at) => void openCode(at.m, at.cwd)),
      run(targets) {
        if (!targets) {
          if (!can()) return;
          // On a VS Code pane it hides VS Code again, as its own cmd+j hides
          // its panel: what was shown before it (Go Back) is shown again.
          if (codePaneFocused() && canGo(-1, placeOpen)) return actions.goPane(-1);
        }
        const at = terminalOf(targets);
        if (at) void openCode(at.m, at.cwd);
      },
    },
    'code.diff': onTerminal(FileDiff, (at) => void openDiff(at.m, at.cwd, at.from)),
    'code.gitGraph': onTerminal(GitGraph, (at) => void openGitGraph(at.m, at.cwd, at.from)),
    // A VS Code pane's window loaded again, while VS Code runs for it.
    'code.reload': {
      targets: ['pane'],
      icon: RotateCw,
      enabled: (targets) => !useStore.getState().viewOnly && !!codePaneOf(targets) && !codeOff(codePaneOf(targets)!.m),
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
      targets: ['machine'],
      icon: Power,
      enabled: (targets) => !useStore.getState().viewOnly && connected(machineOf(targets)),
      disabledReason: (targets) => (useStore.getState().viewOnly ? 'viewOnly' : machineOf(targets) ? 'offline' : undefined),
      run(targets) {
        const m = machineOf(targets);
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

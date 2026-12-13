// Git (docs/features/31-git.md): VS Code's Source Control and the Git
// Graph extension in one, without VS Code. A panel of the right sidebar
// for the focused pane's repository, a graph pane and a diff pane in
// Monaco, and the file explorer's colors for changed files. The hub's
// side is backend/features/git, the machine's
// backend/features/git/machine.ts.
import type { PluginDef } from '../api';
import { manifestBase, manifestSettings } from '../lazy';
import { FileDecorationsService, GitRepoService, serviceRegistry, type FileDecorationsApi } from '../platform';
import { gitRepoApi } from './api';
import { focusedRepo, gitCommands } from './commands';
import { gitContext } from './context';
import { gitDecorations } from './decorations';
import './follow';
import { DiffPane } from './DiffPane';
import { diffMenu } from './diffMenu';
import { GitPanel } from './GitPanel';
import { GraphPane } from './GraphPane';
import { diffOf, gitManifest } from './manifest';
import { openGraph } from './ops';
import { gitWatchMessage } from './state';

let offDecorationsBinding: (() => void) | undefined;

function bindGitDecorations(): () => void {
  offDecorationsBinding?.();
  let offProvider: (() => void) | undefined;
  const attach = (dec: FileDecorationsApi | undefined) => {
    offProvider?.();
    offProvider = undefined;
    if (dec) offProvider = dec.registerProvider(gitDecorations);
  };
  const offSub = serviceRegistry.subscribe(FileDecorationsService, attach);
  attach(serviceRegistry.peek(FileDecorationsService));
  const cleanup = () => {
    if (offDecorationsBinding === cleanup) offDecorationsBinding = undefined;
    offSub();
    offProvider?.();
    offProvider = undefined;
  };
  offDecorationsBinding = cleanup;
  return cleanup;
}

bindGitDecorations();

/** Opens the graph of the focused pane's repository. */
async function graphOfFocused() {
  const at = await focusedRepo();
  if (at) await openGraph(at.ref.m, at.ref.repo);
}

export const gitPlugin: PluginDef = {
  ...manifestBase(gitManifest),
  settings: manifestSettings(gitManifest.settings),
  activate(ctx) {
    ctx.services.provide(GitRepoService, gitRepoApi);
    ctx.onDeactivate(bindGitDecorations());
  },
  onMessage(m, data) {
    gitWatchMessage(m, data);
  },
  panels: [{ ...gitManifest.panels[0], component: GitPanel }],
  agentContext: gitContext,
  paneViews: {
    graph: {
      ...gitManifest.paneViews.graph,
      component: GraphPane,
    },
    diff: {
      ...gitManifest.paneViews.diff,
      // The file's actions, as its row in the Git panel has them.
      menu: (m, v) => diffMenu(m, v, diffOf(v)),
      component: DiffPane,
    },
  },
  commands: {
    'git.graph': { ...gitManifest.commands['git.graph'], run: () => void graphOfFocused() },
    ...gitCommands,
  },
};

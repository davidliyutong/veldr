// Git (docs/features/31-git.md): VS Code's Source Control and the Git
// Graph extension in one, without VS Code. A panel of the right sidebar
// for the focused pane's repository, a graph pane and a diff pane in
// Monaco, and the file explorer's colors for changed files. The hub's
// side is backend/features/git, the machine's
// backend/features/git/machine.ts.
import { FileDiff, GitBranch, GitGraph } from 'lucide-react';
import type { PluginDef } from '../api';
import { FileDecorationsService, GitRepoService, serviceRegistry, type FileDecorationsApi } from '../platform';
import { t } from '../../i18n';
import { gitRepoApi } from './api';
import { focusedRepo, gitCommands } from './commands';
import { gitDecorations } from './decorations';
import './follow';
import { DiffPane, diffOf, diffTitle } from './DiffPane';
import { diffMenu } from './diffMenu';
import { GitPanel } from './GitPanel';
import { GraphPane } from './GraphPane';
import { baseName, join, openGraph } from './ops';
import { gitWatchMessage } from './state';
import { gitContext } from './context';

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

const parent = (p: string) => (p.lastIndexOf('/') > 0 ? p.slice(0, p.lastIndexOf('/')) : '/');

export const gitPlugin: PluginDef = {
  id: 'git',
  title: 'git.title',
  description: 'git.description',
  icon: GitBranch,
  settings: { section: 'git' },
  activationEvents: ['onService:git.repo', 'onView:files', 'onPane:files.editor'],
  activate(ctx) {
    ctx.services.provide(GitRepoService, gitRepoApi);
    ctx.onDeactivate(bindGitDecorations());
  },
  onMessage(m, data) {
    gitWatchMessage(m, data);
  },
  panels: [{ id: 'git', title: 'git.title', icon: GitBranch, component: GitPanel, command: 'view.panel.git' }],
  agentContext: gitContext,
  paneViews: {
    graph: {
      icon: GitGraph,
      title: (_m, v) => t('git.graph.title', { repo: baseName(String(v.repo ?? '')) }),
      directory: (_m, v) => (typeof v.repo === 'string' ? v.repo : undefined),
      component: GraphPane,
    },
    diff: {
      icon: FileDiff,
      title: (_m, v) => diffTitle(diffOf(v)),
      path: (_m, v) => {
        const d = diffOf(v);
        return d.repo && d.path ? join(d.repo, d.path) : undefined;
      },
      directory: (_m, v) => {
        const d = diffOf(v);
        return d.repo && d.path ? parent(join(d.repo, d.path)) : undefined;
      },
      // The file's actions, as its row in the Git panel has them.
      menu: (m, v) => diffMenu(m, v, diffOf(v)),
      component: DiffPane,
    },
  },
  commands: {
    'git.graph': { run: () => void graphOfFocused() },
    ...gitCommands,
  },
};

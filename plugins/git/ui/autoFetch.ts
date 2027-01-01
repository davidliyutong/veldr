// @state git-auto-fetch | Active machine periodic fetch schedule | setting change or Git deactivation | catch up overdue fetch on visibility return | stop timer on setting zero or deactivation | Git auto-fetch setting
// @state-input plugin-activation | Deactivating Git stops the periodic fetch schedule
import * as L from '@host/layout';
import type { PluginContext } from '@host/services';
import { useSettings } from '@host/settings';
import { useTerms } from '@host/terminals';
import { useStore } from '@host/windowState';
import { directoryOf } from '@workspace/terminal/protocol';
import { startPeriodicTask } from '@workspace/ui/scheduler';
import { gitApi } from './api';
import { lastShown } from './memory';
import { changed, discovery, repoKey, useGit } from './state';

/** Periodic fetch interval setting (minutes; 0 disables). */
export const AUTO_FETCH = 'git.autoFetch';

function collectOpenTargets(m: string): { dirs: string[]; repos: string[] } {
  const dirs = new Set<string>();
  const repos = new Set<string>();
  const mt = useTerms.getState().machines[m];
  const workspaces = mt?.layout?.workspaces;
  if (workspaces) {
    for (const ws of workspaces) {
      if (ws.cwd) {
        dirs.add(ws.cwd);
      } else if (mt?.terminals) {
        const tab = ws.tabs[ws.selected];
        const focused = tab?.focused ? mt.terminals[tab.focused] : undefined;
        const dir = focused ? directoryOf(focused) : undefined;
        if (dir) dirs.add(dir);
      }
      for (const v of L.pluginViews(ws, 'git', 'diff')) {
        if (typeof v.view.repo === 'string' && v.view.repo) repos.add(v.view.repo);
      }
      for (const v of L.pluginViews(ws, 'git', 'graph')) {
        if (typeof v.view.repo === 'string' && v.view.repo) repos.add(v.view.repo);
      }
      const remembered = lastShown.get(`${m}\0${ws.id}`);
      if (remembered?.[0]) repos.add(remembered[0]);
    }
  } else {
    const prefix = `${m}\0`;
    for (const [place, roots] of lastShown) {
      if (place.startsWith(prefix) && roots[0]) repos.add(roots[0]);
    }
  }
  for (const [scopeKey, scope] of Object.entries(useStore.getState().panelScopes)) {
    if (scopeKey !== 'git' && !scopeKey.startsWith('git#')) continue;
    if (scope?.m === m && typeof scope.repo === 'string' && scope.repo) repos.add(scope.repo);
  }
  return { dirs: [...dirs], repos: [...repos] };
}

async function runAutoFetch(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  const state = useStore.getState();
  const m = state.machineId;
  if (!m || !state.connected || state.machines[m]?.status !== 'ready') return;

  const { dirs, repos } = collectOpenTargets(m);
  const roots = new Set(repos);
  for (const dir of dirs) {
    if (signal.aborted) return;
    const membership = discovery.membership(m, dir);
    if (membership?.kind === 'found') {
      roots.add(membership.info.root);
    } else if (!membership) {
      const info = await discovery.read(m, dir, signal).catch(() => undefined);
      if (info?.root) roots.add(info.root);
    }
  }

  for (const root of roots) {
    if (signal.aborted) return;
    const live = useStore.getState();
    if (!live.connected || live.machines[m]?.status !== 'ready') return;
    const repoState = useGit.getState().repos[repoKey(m, root)];
    if (repoState?.busy) continue;
    let info = repoState?.info;
    if (!info) info = await discovery.read(m, root, signal).catch(() => undefined);
    if (signal.aborted || !info?.remotes.length) continue;
    await gitApi.run(m, root, 'fetch', { all: true, prune: true }).then(
      () => {
        if (!signal.aborted) return changed(m, root);
      },
      () => undefined,
    );
  }
}

/** Runs `git.autoFetch` at plugin-activation lifetime against the active
 * machine's open workspace repositories so hiding the Git panel never resets
 * or starves the countdown. */
export function bindAutoFetch(ctx: PluginContext): void {
  let activeMinutes = 0;
  let stopTask: (() => void) | undefined;

  const sync = () => {
    if (ctx.signal.aborted) return;
    const raw = Number(useSettings.getState().values[AUTO_FETCH]?.value ?? 0);
    const minutes = Number.isFinite(raw) && raw > 0 ? raw : 0;
    if (minutes === activeMinutes) return;
    stopTask?.();
    stopTask = undefined;
    activeMinutes = minutes;
    if (minutes <= 0) return;
    stopTask = startPeriodicTask(minutes * 60_000, () => runAutoFetch(ctx.signal), {
      signal: ctx.signal,
      pauseWhenHidden: true,
    });
  };

  sync();
  ctx.onDeactivate(useSettings.subscribe(sync));
  ctx.onDeactivate(() => {
    stopTask?.();
    stopTask = undefined;
    activeMinutes = 0;
  });
}

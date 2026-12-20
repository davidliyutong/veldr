import { MAX_PUSHED_REPOS } from '../shared/contract.ts';
import { PathWatches, type WatchOptions } from '../../../backend/plugin-api/watches.ts';
import { GitWatchError, MAX_GIT_WATCH, MAX_GIT_WATCH_PATH, gitWatchEvent } from '../protocol.ts';

type Refusal = (typeof GitWatchError)[keyof typeof GitWatchError] | 'denied' | 'offline';
export type GitWatchMessage =
  | { t: 'watch'; repo: string; state: 'watching' | Refusal; degraded?: boolean }
  | { t: 'change'; repo: string; token: string; refs: string; config: string; worktreeRev: number; degraded?: boolean };

export class GitWatches extends PathWatches<GitWatchMessage> {
  constructor(options: WatchOptions) {
    super(options, {
      maxPerPage: MAX_PUSHED_REPOS,
      maxPerMachine: MAX_GIT_WATCH,
      maxPath: MAX_GIT_WATCH_PATH,
      status: (repo, state, degraded) => ({ t: 'watch', repo, state, ...(degraded ? { degraded } : {}) }),
      decode(raw) {
        const parsed = gitWatchEvent.safeParse(raw);
        if (!parsed.success) return;
        const { repo, token, refs, config, worktreeRev, degraded, error } = parsed.data;
        if (error === GitWatchError.Unsupported || error === GitWatchError.Limit || error === GitWatchError.NotRepo)
          return { path: repo, kind: 'refused', message: { t: 'watch', repo, state: error } };
        if (error) return 'ignore';
        return {
          path: repo,
          kind: 'watching',
          degraded,
          change: token
            ? {
                t: 'change',
                repo,
                token,
                refs: refs ?? token,
                config: config ?? token,
                worktreeRev: worktreeRev ?? 0,
                ...(degraded ? { degraded } : {}),
              }
            : undefined,
        };
      },
    });
  }
}

// @state git-review-actions | Git activation and latest AI registration | Provider disposal or replacement | Rebind to the current service | Drop the actions and any pending jump together | AI review UI
// @state-input plugin-activation | Each activation publishes its own store
import { create } from 'zustand';
import { GitAiHooksService, useService, useServiceValue, type PluginContext, type GitAiHooksState } from '@host/services';
export type { GitDiffReviewContext } from '@host/services';

export function useGitAiHooks<T>(select: (state: GitAiHooksState) => T) {
  return useServiceValue(useService(GitAiHooksService)?.useHooks, select);
}

export function provideGitAiHooks(ctx: PluginContext) {
  const useHooks = create<GitAiHooksState>(() => ({}));
  let registration: symbol | undefined;
  const clear = () => {
    registration = undefined;
    useHooks.setState({}, true);
  };
  ctx.onDeactivate(clear);
  ctx.services.provide(GitAiHooksService, {
    useHooks,
    register(hooks) {
      if (ctx.signal.aborted) return () => {};
      const owner = Symbol();
      registration = owner;
      useHooks.setState({ ...hooks }, true);
      return () => {
        if (registration === owner) clear();
      };
    },
    requestDiffJump(target) {
      if (!ctx.signal.aborted) useHooks.setState({ pendingJump: { ...target } });
    },
    consumeDiffJump(match) {
      if (ctx.signal.aborted) return;
      const j = useHooks.getState().pendingJump;
      if (
        !j ||
        j.machine !== match.machine ||
        j.repo !== match.repo ||
        j.path !== match.path ||
        j.mode !== match.mode ||
        (j.rev ?? '') !== (match.rev ?? '') ||
        (j.rev2 ?? '') !== (match.rev2 ?? '')
      ) {
        return undefined;
      }
      useHooks.setState({ pendingJump: undefined });
      return j;
    },
  });
}

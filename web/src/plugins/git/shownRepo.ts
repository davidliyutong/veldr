// The repositories the Git panels show (GitPanel.tsx), the one used last
// first: the Git commands act on it when no menu gives them a repository
// (commands.ts). A panel unmounts when it is hidden, so what no one sees is
// never acted on.
import type { RepoRef } from '../../objects';

interface Shown {
  ref: RepoRef;
}

let shown: Shown[] = [];

/** A panel shows ref from now: its repository is the one used last until
 * another panel's is (use), and is forgotten when it ends. */
export function showRepo(ref: RepoRef): { use(): void; end(): void } {
  const e: Shown = { ref };
  shown = [e, ...shown];
  return {
    use() {
      if (shown[0] !== e && shown.includes(e)) shown = [e, ...shown.filter((x) => x !== e)];
    },
    end() {
      shown = shown.filter((x) => x !== e);
    },
  };
}

/** The repository of the Git panel used last, while one is shown. */
export function shownRepo(): RepoRef | undefined {
  return shown[0]?.ref;
}

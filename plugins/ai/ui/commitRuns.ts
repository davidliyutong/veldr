// The commit message written for each repository: generated whether or not
// its commit box is shown, and placed once one is.
import { locale } from '@host/i18n';
import { aiApi, aiErrorText, sourceLabel } from './api';
import { repoTasks, taskKey } from './repoTasks';

/** What the commit box held when the message was asked for. */
export interface CommitSnapshot {
  stagedFingerprint: string;
  draft: string;
  amend: boolean;
}

interface Written {
  text: string;
  truncated: boolean;
  /** Which provider and model wrote it ("OpenAI · gpt-4.1-mini"). */
  source: string;
}

export type CommitRun =
  | { kind: 'running'; asked: CommitSnapshot }
  | { kind: 'failed'; error: string }
  /** Written, and no commit box has taken it yet. */
  | ({ kind: 'written'; asked: CommitSnapshot } & Written)
  /** What was asked about changed meanwhile: the user decides. */
  | ({ kind: 'offered' } & Written)
  | ({ kind: 'applied' } & Written);

const runs = repoTasks<CommitRun>((s) => s.kind === 'running');
const keyOf = (machine: string, repo: string) => taskKey(machine, repo);

export const useCommitRun = (machine: string, repo: string) => runs.use(keyOf(machine, repo));

export async function startCommitRun(machine: string, repo: string, asked: CommitSnapshot): Promise<void> {
  const key = keyOf(machine, repo);
  const signal = runs.start(key, { kind: 'running', asked });
  try {
    const language = locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
    const res = await aiApi.runCommit({ machine, repo, language }, signal);
    if (signal.aborted) return;
    runs.update(key, () => ({
      kind: 'written',
      asked,
      text: res.text,
      truncated: !!res.truncated,
      source: sourceLabel(res.provider, res.model, !!res.fallbackFrom),
    }));
  } catch (e) {
    if (!signal.aborted) runs.update(key, () => ({ kind: 'failed', error: aiErrorText(e) }));
  }
}

/** Cancels the message being written, or dismisses what became of it. */
export const endCommitRun = (machine: string, repo: string) => runs.end(keyOf(machine, repo));

/** Settles a written message for the commit box as it is now: true when it
 * takes the message, false when the user is offered it (or nothing waits). */
export function takeWritten(machine: string, repo: string, now: CommitSnapshot): boolean {
  const run = runs.get(keyOf(machine, repo));
  if (run?.kind !== 'written') return false;
  const { asked, kind: _, ...written } = run;
  const same = asked.stagedFingerprint === now.stagedFingerprint && asked.draft === now.draft && asked.amend === now.amend;
  runs.update(keyOf(machine, repo), () => ({ kind: same ? 'applied' : 'offered', ...written }));
  return same;
}

/** The offered message was used or put away. */
export function settleOffer(machine: string, repo: string) {
  runs.update(keyOf(machine, repo), (s) => (s.kind === 'offered' ? { ...s, kind: 'applied' } : s));
}

export function dismissTruncated(machine: string, repo: string) {
  runs.update(keyOf(machine, repo), (s) => ('truncated' in s ? { ...s, truncated: false } : s));
}

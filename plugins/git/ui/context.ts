// What Git's objects give a coding agent they are handed to (Hand to Agent
// and the context basket, docs/features/07-agent-native-workflow.md), read
// when they are handed: a change, its difference as a unified diff, made in
// the page from the two sides the diff pane compares (HEAD and the index
// for a staged change, the index and the working tree for the others),
// so no route of its own; a commit, its hash, author, message and the
// files it changed with their counts (its diff summary: the agent reads
// the diff itself where it needs it).
import type { AgentContextDef, HandReadOptions } from '@host/contributions';
import { lineDiff, type DiffLine } from '@workspace/session-views/conversation/diff';
import { t } from '@host/i18n';
import { useStore } from '@host/windowState';
import { errorText, gitApi, type Blob } from './api';
import { short } from './ops';

/** The most bytes of a side read; past it the side is too large. */
const MAX_SIDE = 1 << 20;
/** The most characters of a diff given; past it, it is cut. */
const MAX_DIFF = 60 * 1024;
/** The most files of a commit listed. */
const MAX_FILES = 200;
/** The unchanged lines around a change. */
const CONTEXT = 3;

/** Text in a fence longer than any run of backticks it holds. */
function fenced(text: string, lang = ''): string {
  let longest = 2;
  for (const run of text.match(/`{3,}/g) ?? []) longest = Math.max(longest, run.length);
  const fence = '`'.repeat(longest + 1);
  return `${fence}${lang}\n${text.replace(/\n+$/, '')}\n${fence}`;
}

/** A repository as the agent reads it: its path, with its machine when
 * that is not the agent's. */
function repoName(repo: string, m: string, o: HandReadOptions): string {
  const what = `\`${repo}\``;
  return m === o.target ? what : t('git.context.at', { what, machine: useStore.getState().machines[m]?.label || m });
}

/** A unified diff of path's two sides (null: the side has no file), with
 * CONTEXT unchanged lines around each change; '' when they are the same. */
export function unifiedDiff(path: string, before: string | null, after: string | null): string {
  const { lines } = lineDiff(before ?? '', after ?? '');
  const n = lines.length;
  const keep = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (lines[i].op === ' ') continue;
    for (let k = Math.max(0, i - CONTEXT); k <= Math.min(n - 1, i + CONTEXT); k++) keep[k] = 1;
  }
  if (!keep.includes(1)) return '';
  // Each line's number on either side.
  const oldNo: number[] = [];
  const newNo: number[] = [];
  let o = 1;
  let nn = 1;
  for (const l of lines) {
    oldNo.push(o);
    newNo.push(nn);
    if (l.op !== '+') o++;
    if (l.op !== '-') nn++;
  }
  const out = [`--- ${before === null ? '/dev/null' : `a/${path}`}`, `+++ ${after === null ? '/dev/null' : `b/${path}`}`];
  for (let i = 0; i < n;) {
    if (!keep[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < n && keep[j]) j++;
    const hunk: DiffLine[] = lines.slice(i, j);
    const olds = hunk.filter((l) => l.op !== '+').length;
    const news = hunk.filter((l) => l.op !== '-').length;
    // A side without lines starts at the line before (git's convention).
    out.push(`@@ -${olds ? oldNo[i] : oldNo[i] - 1},${olds} +${news ? newNo[i] : newNo[i] - 1},${news} @@`);
    for (const l of hunk) out.push(`${l.op}${l.text}`);
    i = j;
  }
  return out.join('\n');
}

/** A side's text; null when it has no file. */
const sideText = (b: Blob): string | null => (b.exists ? b.text : null);

export const gitContext: AgentContextDef = {
  gitChange: {
    async read(ref, o) {
      const [before, after] = await Promise.all(
        ref.staged
          ? [
              gitApi.blob(ref.m, ref.repo, ref.path, 'head', undefined, o.signal, MAX_SIDE),
              gitApi.blob(ref.m, ref.repo, ref.path, 'index', undefined, o.signal, MAX_SIDE),
            ]
          : [
              gitApi.blob(ref.m, ref.repo, ref.path, 'index', undefined, o.signal, MAX_SIDE),
              gitApi.blob(ref.m, ref.repo, ref.path, 'worktree', undefined, o.signal, MAX_SIDE),
            ],
      ).catch((e: unknown) => {
        throw new Error(errorText(e));
      });
      const head = t(ref.staged ? 'git.context.staged' : 'git.context.change', {
        path: `\`${ref.path}\``,
        repo: repoName(ref.repo, ref.m, o),
      });
      if (before.binary || after.binary) return { text: `${head}\n${t('git.context.binary')}` };
      if (before.tooLarge || after.tooLarge) return { text: `${head}\n${t('git.context.tooLarge')}` };
      const diff = unifiedDiff(ref.path, sideText(before), sideText(after));
      // Staged or reverted since it was picked: nothing differs.
      if (!diff) return { text: `${head}\n${t('git.context.same')}` };
      const cut = diff.length > MAX_DIFF;
      return { text: [head, fenced(cut ? diff.slice(0, MAX_DIFF) : diff, 'diff'), ...(cut ? [t('git.context.cut')] : [])].join('\n') };
    },
  },
  commit: {
    async read(ref, o) {
      let shown;
      try {
        shown = await gitApi.show(ref.m, ref.repo, ref.hash, { signal: o.signal });
      } catch (e) {
        throw new Error(errorText(e));
      }
      const c = shown.commit;
      const files = shown.files;
      const added = files.reduce((n, f) => n + f.added, 0);
      const deleted = files.reduce((n, f) => n + f.deleted, 0);
      const list = files.slice(0, MAX_FILES).map((f) => `${f.status.charAt(0) || 'M'} ${f.path} (+${f.added} −${f.deleted})`);
      if (files.length > list.length) list.push(`… (+${files.length - list.length})`);
      return {
        text: [
          t('git.context.commit', { hash: `\`${short(ref.hash)}\``, repo: repoName(ref.repo, ref.m, o) }),
          ...(c
            ? [
                t('git.context.author', { author: `${c.author} <${c.email}>`, date: new Date(c.date * 1000).toISOString() }),
                fenced(c.message.trim() || c.subject),
              ]
            : []),
          t('git.context.files', { n: files.length, added, deleted }),
          fenced(list.join('\n')),
        ].join('\n'),
      };
    },
  },
};

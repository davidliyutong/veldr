import { within } from '@workspace/client-core/paths';
import type { WorkingCopy } from '../core/workingCopy';
import { captureMachine } from '../state/writeContext';
import { commandWindow, inWindow } from '@workspace/ui/window';
import { confirmDialog } from '@workspace/ui/dialogState';
import { t } from '../i18n';
import { workingCopies } from './workingCopy';

interface Reservation {
  machine: string;
  paths: readonly string[];
  done: Promise<void>;
}
const active = new Set<Reservation>();

// Index saves can write the working tree too. Reserve physical machine
// paths, including ancestors, in arrival order. Unrelated paths never wait.
export async function reservePaths<T>(machine: string, paths: readonly string[], run: () => Promise<T>): Promise<T> {
  const earlier = [...active].filter((r) => r.machine === machine && paths.some((a) => r.paths.some((b) => within(a, b) || within(b, a))));
  let release!: () => void;
  const entry = {
    machine,
    paths,
    done: new Promise<void>((resolve) => {
      release = resolve;
    }),
  };
  active.add(entry);
  try {
    if (earlier.length) await Promise.all(earlier.map((r) => r.done));
    return await run();
  } finally {
    active.delete(entry);
    release();
  }
}

export function reserveSave<T>(copy: WorkingCopy, path: string, run: () => Promise<T>, cancelled: T) {
  const { m, uri, model, revision, fileVersion } = copy;
  const current = captureMachine(m);
  return reservePaths(m, [path], async () => {
    if (
      !current() ||
      !workingCopies.canSave(copy) ||
      copy.disposed ||
      copy.uri !== uri ||
      copy.model !== model ||
      copy.revision !== revision ||
      copy.fileVersion !== fileVersion ||
      workingCopies.get(uri) !== copy
    )
      return cancelled;
    return run();
  });
}

export interface FileChange {
  /** Only a positive per-item reply releases the reviewed revision. */
  replaced(path: string): void;
  current(): boolean;
}
export function changeFiles<T>(m: string, sources: string[], targets: string[], run: (change: FileChange) => Promise<T>) {
  const current = captureMachine(m);
  const owner = commandWindow();
  return reservePaths(m, [...sources, ...targets], async () => {
    if (!current()) return;
    const reviewed = new Map(
      workingCopies
        .filesUnder(m, targets)
        .filter((c) => c.dirty)
        .map((c) => [c, c.revision]),
    );
    if (reviewed.size) {
      const names = [...reviewed].map(([copy, revision]) => t('unsaved.fileRevision', { path: copy.path, revision })).join('\n');
      if (
        owner?.closed ||
        !(await inWindow(owner, () =>
          confirmDialog({
            title: t('unsaved.title'),
            message: t('unsaved.replace', { names }),
            confirm: t('unsaved.discard'),
            danger: true,
          }),
        )) ||
        !current()
      )
        return;
    }
    return run({
      current,
      replaced(path) {
        if (!current()) return;
        workingCopies.notifyExternalFileSync({ kind: 'changed', m, path });
        workingCopies.markUnavailable(m, path);
        for (const copy of workingCopies.filesUnder(m, [path])) {
          if (copy.dirty && reviewed.get(copy) !== copy.revision) continue;
          workingCopies.retire(copy);
        }
      },
    });
  });
}

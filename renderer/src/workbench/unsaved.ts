import { commandWindow } from '@workspace/ui/window';
// Mounted and detached documents share the same guard. Pane visibility
// does not determine ownership of unsaved changes.
import { workingCopies } from '../editor/workingCopy';
import { allUnsaved, getUnsaved, reviewUnsaved, unsavedPanes, anyUnsaved, type UnsavedGuard } from '../state/panes';
import { saveChangesDialog } from '@workspace/ui/dialogState';
import { t } from '../i18n';

/** Reusing a pane would replace its current document, even when another
 * pane still owns a split of that document. */
export const hasUnsaved = (m: string, pane: string) => !!getUnsaved(m, pane);

export function dropEdit(m: string, pane: string) {
  workingCopies.dropPane(m, pane);
}

/** Before panes close: true to go on (nothing unsaved, saved, or Don't
 * Save), false to keep them (Cancel, or a save that failed). */
export function confirmUnsaved(m: string, panes: readonly string[]): Promise<boolean> {
  return askUnsaved(unsavedPanes(m, panes), () => unsavedPanes(m, panes));
}

// Recheck after the question and between saves. Earlier saves can finish
// while the user edits a different document in the same batch.
export function reviewChanges(dirty: readonly UnsavedGuard[], read: () => readonly UnsavedGuard[]) {
  const valid = reviewUnsaved(dirty);
  const finish = async (answer: 'save' | 'discard') => {
    if (answer === 'save') {
      for (const guard of dirty) {
        const current = read();
        if (!valid(current)) return false;
        if (current.includes(guard) && !(await guard.save())) return false;
      }
    }
    return valid(read());
  };
  return { valid, finish };
}

export async function askUnsaved(dirty: readonly UnsavedGuard[], read: () => readonly UnsavedGuard[] = () => dirty): Promise<boolean> {
  if (!dirty.length) return true;
  const { finish } = reviewChanges(dirty, read);
  const answer = await askToSave(dirty);
  if (answer === 'cancel') return false;
  return finish(answer);
}

export function askToSave(dirty: readonly UnsavedGuard[]) {
  return saveChangesDialog({
    title: t('unsaved.title'),
    message:
      dirty.length === 1
        ? t('unsaved.one', { name: dirty[0].name })
        : t('unsaved.many', { n: dirty.length, names: dirty.map((d) => d.name).join(', ') }),
  });
}

/** Set while the desktop app closes after its question was answered
 * (Save All, Don't Save): the page does not object again. */
const windowGuards = () => allUnsaved().map((file) => file.guard);
let leaving: ReturnType<typeof reviewUnsaved> | undefined;
let leavingTimer: ReturnType<typeof setTimeout> | undefined;

/** The page lets the window go without objecting (the user answered the
 * desktop app's question), for a few seconds: a close another frame's
 * objection kept (a VS Code window's, Cancel) objects again later. */
export function setLeaving(review?: ReturnType<typeof reviewUnsaved>) {
  leaving = review;
  clearTimeout(leavingTimer);
  if (review) leavingTimer = setTimeout(() => (leaving = undefined), 5000);
}

/** Leaving or reloading the page with unsaved changes asks the browser's question. */
export function warnOnUnload(): () => void {
  const onUnload = (ev: BeforeUnloadEvent) => {
    if (!anyUnsaved() || leaving?.(windowGuards())) return;
    ev.preventDefault();
    ev.returnValue = '';
  };
  const owner = commandWindow();
  owner.addEventListener('beforeunload', onUnload);
  return () => owner.removeEventListener('beforeunload', onUnload);
}

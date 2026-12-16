// Closing the desktop app (its main window, or quitting) while panes have
// unsaved changes, or switching its window to another hub (reason
// 'switch', which replaces the page): the shell asks the page, which lists the files with
// where each is (machine, workspace, tab), so the one left unsaved can be
// found: Show keeps the app open and shows that pane; Save All saves every
// file and closes once all are saved; Don't Save closes; Cancel stays.
// The page keeps the shell told how many panes have unsaved changes; with
// none, the window closes without asking. Browsers have their own question
// (unsaved.ts warnOnUnload).

import { host, type CloseConfirmPort, type CloseReason } from '../host';
import { allUnsaved, onUnsavedChange } from '../state/panes';
import { quitDialog } from '@workspace/ui/dialogState';
import { actions, terminalPlace } from '../actions';
import { useStore } from '../state/store';
import { reviewChanges, setLeaving } from './unsaved';

/** Where a pane is, as the question says it: its machine, workspace and tab. */
function placeOf(m: string, pane: string): string {
  const machine = useStore.getState().machines[m]?.label ?? m;
  return [machine, terminalPlace(m, pane)].filter(Boolean).join(' · ');
}

/** Answers the shell's question before the window closes: always, a
 * failure as stay. Once the user let it close, the page withdraws its own
 * objection to unloading; another frame's (a VS Code window's) still gets
 * the shell's native question. */
export async function answerClose(close: Pick<CloseConfirmPort, 'answerClose'>, reason?: CloseReason) {
  setLeaving(false);
  close.answerClose('asking');
  let answer: 'close' | 'stay' = 'stay';
  let show: { m: string; pane: string } | undefined;
  try {
    answer = (await confirmWindowEdits((f) => (show = f), reason === 'switch')) ? 'close' : 'stay';
  } catch (e) {
    console.warn(e);
  }
  if (answer === 'close') setLeaving(true);
  close.answerClose(answer);
  if (show) actions.focusPane(show.m, show.pane);
}

/** What the user chose: close (saved, or Don't Save) or stay (Cancel, a
 * failed save, Show, which calls show with the pane). */
export async function confirmWindowEdits(
  show: (f: { m: string; pane: string }) => void,
  switching = false,
  include?: (m: string, pane: string) => boolean,
  focus?: () => void,
): Promise<boolean> {
  const files = allUnsaved(include);
  if (!files.length) return true;
  const finish = reviewChanges(
    files.map((f) => f.guard),
    () => allUnsaved(include).map((f) => f.guard),
  );
  focus?.();
  const answer = await quitDialog(
    files.map((f) => ({ name: f.guard.name, place: placeOf(f.m, f.pane) })),
    switching,
  );
  if (answer === 'discard' || answer === 'save') return finish(answer);
  if (typeof answer === 'object' && files[answer.show]) show(files[answer.show]);
  return false;
}

/** Follows the desktop shell's close requests and keeps it told how many
 * panes have unsaved changes; returns a function that stops it. */
export function followDesktopClose(close: CloseConfirmPort | undefined = host().closeConfirm): () => void {
  if (!close?.available) return () => {};
  let told = -1;
  const tell = () => {
    const n = allUnsaved().length;
    if (n !== told) close.setUnsaved((told = n));
  };
  tell();
  const offChange = onUnsavedChange(tell);
  const offRequest = close.onCloseRequest((reason) => void answerClose(close, reason));
  return () => {
    offChange();
    offRequest();
  };
}

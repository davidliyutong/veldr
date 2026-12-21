// Closing the desktop app (its main window, or quitting) while panes have
// unsaved changes, or switching its window to another hub (reason
// 'switch', which replaces the page): the shell asks the page, which lists the files with
// where each is (machine, workspace, tab), so the one left unsaved can be
// found: Show keeps the app open and shows that pane; Save All saves every
// file and closes once all are saved; Don't Save closes; Cancel stays.
// The page keeps the shell told how many panes have unsaved changes; with
// none, the window closes without asking. Browsers have their own question
// (unsaved.ts warnOnUnload).

import { t } from '../i18n';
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
  setLeaving();
  close.answerClose('asking');
  let answer: 'close' | 'stay' = 'stay';
  let show: { m: string; pane: string } | undefined;
  try {
    const files = allUnsaved();
    const read = () => allUnsaved().map((file) => file.guard);
    const { valid, finish } = reviewChanges(
      files.map((f) => f.guard),
      read,
    );
    const choice = files.length
      ? await quitDialog(
          files.map(({ m, pane, guard }) =>
            guard.unavailable?.()
              ? { name: guard.name, place: t('unsaved.unavailable'), unavailable: true }
              : { name: guard.name, place: placeOf(m, pane) },
          ),
          reason === 'switch',
        )
      : 'discard';
    if (typeof choice === 'object') show = files[choice.show];
    else if ((choice === 'save' || choice === 'discard') && (await finish(choice)) && valid(read())) {
      // The unload exemption covers the review, never a later edit.
      setLeaving(valid);
      answer = 'close';
    }
  } catch (e) {
    console.warn(e);
  }
  close.answerClose(answer);
  if (show) actions.focusPane(show.m, show.pane);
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

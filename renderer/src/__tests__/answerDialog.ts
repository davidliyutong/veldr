// Answers the confirmation a test's action opens (dialog.ts): the guards
// ask before agents at work or several terminals end
// (docs/features/52-ui-components.md).
import { vi } from 'vitest';
import { useDialog, type DialogRequest } from '@workspace/ui/dialogState';

type Confirm = Extract<DialogRequest, { kind: 'confirm' }>;

/** Waits for a confirmation, answers it (confirm by default) and returns
 * what it asked. */
export async function answerConfirm(ok = true): Promise<Confirm> {
  const req = await vi.waitFor(() => {
    const cur = useDialog.getState().current;
    if (cur?.kind !== 'confirm') throw new Error('no confirmation is shown');
    return cur;
  });
  useDialog.setState({ current: undefined });
  req.resolve(ok);
  return req;
}

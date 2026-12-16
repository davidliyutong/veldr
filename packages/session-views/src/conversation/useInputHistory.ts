import { useMemo, useRef } from 'react';
import {
  AT_DRAFT,
  type HistoryWalk,
  type FieldState,
  historyDirection,
  historyStep,
  inputHistory,
  recordInput,
} from '@workspace/conversation/inputHistory';

/** A field's history (field key: a chat, a terminal): step answers a
 * keydown of the field with the text and caret to show (undefined: the
 * key is the field's), earlier being the conversation's own prompts of the
 * user, oldest first; record remembers what the field sent (with earlier
 * as the field has it then) and goes back to the draft. */
export function useInputHistory(key: string | undefined) {
  const walk = useRef<HistoryWalk>(AT_DRAFT);
  const of = useRef(key);
  if (of.current !== key) {
    of.current = key;
    walk.current = AT_DRAFT;
  }
  return useMemo(
    () => ({
      step(
        e: Parameters<typeof historyDirection>[0],
        field: FieldState,
        earlier?: readonly string[],
      ): { text: string; caret: number } | undefined {
        const dir = historyDirection(e);
        if (!dir) return undefined;
        const next = historyStep(inputHistory(key, earlier), walk.current, dir, field);
        if (!next) return undefined;
        walk.current = next.walk;
        return { text: next.text, caret: next.caret };
      },
      record(text: string, earlier?: readonly string[]) {
        recordInput(key, text, earlier);
        walk.current = AT_DRAFT;
      },
    }),
    [key],
  );
}

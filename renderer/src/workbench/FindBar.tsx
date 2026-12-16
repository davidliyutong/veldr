// The desktop UI's find bars: the kit's (ui/FindBar.tsx) with the page's
// find keys (<PaneFindBar />, for every pane that finds text), and the
// terminal's (<FindBar />, docs/features/26-web-terminals.md). The
// preview's match highlights are styled here too (findBar.css).

import { t } from '../i18n';
import { isCommandKey } from '../commands/keymap';
import { paneHandle } from '@workspace/terminal/panes';
import { FindBar as KitFindBar, findCount, type FindBarProps, type FindKeyCommand } from '@workspace/ui/FindBar';
import { closeFind, findStep, setFindQuery, useFind } from '@workspace/terminal/vt/find';
import './findBar.css';

export { findCount };

/** A pane's find bar: the kit's, as FindBarProps say. */
export type PaneFindBarProps = FindBarProps;

/** Which of the page's find commands a key is bound to (its keymap). */
export function findKeyCommand(ev: KeyboardEvent): FindKeyCommand | undefined {
  if (isCommandKey(ev, 'find.open')) return 'open';
  if (isCommandKey(ev, 'find.next')) return 'next';
  if (isCommandKey(ev, 'find.previous')) return 'previous';
  return undefined;
}

/** The find bar of a pane, with the page's find keys. */
export function PaneFindBar(props: PaneFindBarProps) {
  return <KitFindBar keyCommand={findKeyCommand} {...props} />;
}

/** Terminal find bar: searches the terminal's screen and scrollback via
 * libghostty-vt (ASCII case-insensitive); Enter goes to the older match,
 * Shift+Enter to the newer one, Escape closes and returns focus. */
export function FindBar({ m, terminal }: { m: string; terminal: string }) {
  const st = useFind();

  const close = () => {
    closeFind();
    paneHandle(m, terminal)?.focus();
  };

  return (
    <PaneFindBar
      query={st.query}
      onQueryChange={setFindQuery}
      total={st.total}
      selected={st.selected}
      focusSeq={st.focusSeq}
      enterIsPrevious
      previousLabel={t('find.older')}
      nextLabel={t('find.newer')}
      onPrevious={() => findStep(true)}
      onNext={() => findStep(false)}
      onClose={close}
    />
  );
}

import { terms } from '@host/terminals';
import { useStore } from '@host/windowState';
import { t } from '@host/i18n';
import { paneName } from '@host/machine';
import { captureLayoutWrite, report } from '@host/actionContext';

/** End programs after the user has held or confirmed the action. */
export async function endTerminals(m: string, terminals: string[]) {
  const done = await Promise.all(terminals.map((a) => terms.kill(m, a)));
  const failed = done.filter((ok) => !ok).length;
  if (failed) useStore.getState().toast(t('terms.endFailedN', { n: failed }), undefined, undefined, 'error');
}

export function startPaneRename(m: string, id: string, installed: () => boolean) {
  const current = terms.guardProgram(m, id);
  const writable = captureLayoutWrite(m);
  const before = paneName(terms.terminal(m, id));
  useStore.getState().setRenaming({
    kind: 'pane',
    m,
    id,
    save(name) {
      if (!installed() || !writable() || !current() || paneName(terms.terminal(m, id)) !== before) return;
      void terms.call(m, 'terminal.label', { terminal: id, labels: { name } }).catch(report);
    },
  });
}

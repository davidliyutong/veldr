// Terminals opened before a machine's display existed (or outside this UI)
// have no DISPLAY. The hub types the display variables into shells waiting
// at their prompt; terminals running a program are left alone and reported,
// with the command to enter once the program exits.

import { useStore } from '../../state/store';
import { t } from '../../i18n';
import { codeText, errorText, failureCode, jsonBody, jsonInit, request } from '../../lib/api';

/** Where program windows' failure codes have texts of their own. */
const GUI_ERRORS = 'gui.error';

interface EnableResult {
  enabled: number;
  already: number;
  busy: string[];
  failed: string[];
  command: string;
}

/** Enables program windows in the given terminals of machine m (all of them
 * when terminals is omitted) and reports the outcome in a toast. */
export async function enableGui(m: string, terminals: string[] = []): Promise<void> {
  const s = useStore.getState();
  try {
    const r = await request(`/api/m/${encodeURIComponent(m)}/gui/enable`, jsonInit('POST', { terminals }));
    const j = await jsonBody(r);
    if (!r.ok) {
      s.toast(t('gui.enableFailed', { error: codeText(failureCode(r, j), GUI_ERRORS) }), undefined, undefined, 'error');
      return;
    }
    const res = j as unknown as EnableResult;
    let msg = t('gui.enabled', { n: res.enabled, already: res.already });
    if (res.failed?.length) msg += ` ${t('gui.enableUnreachable', { n: res.failed.length })}`;
    if (res.busy.length === 0) {
      s.toast(msg);
      return;
    }
    s.toast(`${msg} ${t('gui.enableBusy', { n: res.busy.length })}`, {
      label: t('gui.copyCommand'),
      run: () => void navigator.clipboard?.writeText(res.command),
    });
  } catch (e) {
    s.toast(t('gui.enableFailed', { error: errorText(e) }), undefined, undefined, 'error');
  }
}

// Why a control or a menu item cannot act now. A disabled control says why
// when pointed at, focused or long-pressed (its Tooltip), a disabled menu
// item under its label; a reason is never left out, so nothing is grey
// without an explanation (docs/features/52-ui-components.md).

import type { KeyboardEvent, SyntheticEvent } from 'react';
import { t } from '../i18n/kit';

/** The common reasons by name, or a sentence of the caller's own (already
 * translated) for the others. */
export type DisabledReason = 'offline' | 'viewOnly' | 'noPermission' | 'running' | 'uncommitted' | { text: string };

/** What disabledTriggerProps gives a control that cannot act now. */
export interface DisabledTriggerProps {
  'aria-disabled'?: true;
  onClickCapture?(e: SyntheticEvent): void;
  onKeyDownCapture?(e: KeyboardEvent): void;
}

const stop = (e: SyntheticEvent) => {
  e.preventDefault();
  e.stopPropagation();
};
const stopActivationKey = (e: KeyboardEvent) => {
  if (e.key === 'Enter' || e.key === ' ') stop(e);
};

/** The props of a control that cannot act now for reason (its Tooltip's
 * disabledReason), in place of the `disabled` attribute; none while there
 * is no reason (it can act).
 *
 * A `disabled` element takes no focus, and some browsers send it no pointer
 * events (no hover, no long press), so its tooltip could not say why. With
 * aria-disabled it stays hoverable and focusable and is announced as
 * unavailable, while these handlers keep it from acting: its clicks (also
 * the one Enter or Space makes) and its Enter and Space are stopped in the
 * capture phase, before any handler of it or of an element around it runs.
 * Spread them on the
 * trigger (their place among its props does not matter); the control draws
 * itself dimmed by `[aria-disabled='true']`, as by `:disabled`. */
export function disabledTriggerProps(reason: DisabledReason | false | null | undefined): DisabledTriggerProps {
  if (reason === undefined || reason === null || reason === false) return {};
  return { 'aria-disabled': true, onClickCapture: stop, onKeyDownCapture: stopActivationKey };
}

/** The reason as shown. */
export function disabledReasonText(reason: DisabledReason): string {
  if (typeof reason === 'object') return reason.text;
  switch (reason) {
    case 'offline':
      return t('ui.disabled.offline');
    case 'viewOnly':
      return t('ui.disabled.viewOnly');
    case 'noPermission':
      return t('ui.disabled.noPermission');
    case 'running':
      return t('ui.disabled.running');
    case 'uncommitted':
      return t('ui.disabled.uncommitted');
  }
}

import type { MenuItem } from '@workspace/ui/contextMenu';
import { t, type MessageKey } from '../i18n';
import type { DisabledReason } from '@workspace/ui/disabled';

/** A reason in words of its own (ui/disabled.ts). */
export const because = (key: MessageKey): DisabledReason => ({ text: t(key) });

/** An item disabled while `off`, saying why (every disabled item of these
 * menus does: docs/features/52-ui-components.md). */
export const unless = (off: boolean, why: DisabledReason): Pick<MenuItem, 'disabled' | 'disabledReason'> =>
  off ? { disabled: true, disabledReason: why } : { disabled: false };

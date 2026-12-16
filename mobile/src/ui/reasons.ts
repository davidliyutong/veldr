// Why a control of the phone cannot act now, as the kit says it
// (packages/ui/src/ui/disabled.ts): in its hint (a long press), or under an item
// of a sheet.
import type { DisabledReason } from '@workspace/ui/disabled';
import { t } from '../i18n/index.ts';

/** The phone is not connected to its Hub: nothing it asks can be sent. */
export const notConnected = (): DisabledReason => ({ text: t('reason.notConnected') });

/** Not connected, else nothing. */
export const unlessConnected = (connected: boolean): DisabledReason | undefined => (connected ? undefined : notConnected());

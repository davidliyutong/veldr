// What the phone's states mean to the user: each is one of the UI kit's
// (packages/ui/src/ui/status.ts), drawn in that state's tone everywhere, as in the
// desktop app (docs/features/52-ui-components.md#what-a-state-means).
// An agent's state is not one of them: its dot is the desktop app's own
// (packages/session-views/src/components/StatusDot.tsx, ui/rows.tsx AgentDot), the accent for
// one waiting for the user, working's and done's colors for the others.
import type { Status } from '@workspace/ui/status';
import { t } from '../i18n/index.ts';
import type { ConnectionStatus } from '../state/mobileStore.ts';

/** The active Hub's connection: a revoked phone asks for the user. */
export const CONNECTION_STATUS: Readonly<Record<ConnectionStatus, Status>> = {
  connected: 'running',
  connecting: 'busy',
  reconnecting: 'busy',
  disconnected: 'offline',
  revoked: 'attention',
};

/** Localized label for a Hub connection state. */
export function connectionStatusLabel(status: ConnectionStatus): string {
  return status === 'revoked' ? t('status.revoked') : t(`ui.status.${status}`);
}

/** A machine of the Hub: ready, else not reachable now. */
export const machineStatus = (status: string): Status => (status === 'ready' ? 'running' : 'offline');

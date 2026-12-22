import { t } from '../../i18n';
import { conn } from '../../lib/conn';
import type { MachineState, MachineTransport } from '../../lib/machine';

const TRANSPORT = {
  yamux: 'settings.connection.yamux',
  quic: 'settings.connection.quic',
} as const satisfies Partial<Record<MachineTransport, string>>;

/** Under a setting of a machine's connection (effect 'reconnect'): what
 * its connection uses now, and Reconnect, which applies the setting at
 * once (the hub's Machine.reconnect: the machine stays ready meanwhile and
 * its state says how it goes). */
export function ConnectionNote({ machine }: { machine: MachineState }) {
  if (machine.status !== 'ready' || !machine.transport || machine.transport === 'local') return null;
  return (
    <div className="setting-note small" role="note" data-connection={machine.transport}>
      <span>{t('settings.connection.now', { transport: t(TRANSPORT[machine.transport]) })}</span>
      {machine.reconnect && (
        <span role="status">{t(machine.reconnect === 'running' ? 'settings.connection.reconnecting' : 'settings.connection.failed')}</span>
      )}
      {machine.reconnect !== 'running' && (
        <button type="button" className="link" data-reconnect="" onClick={() => conn.reconnectMachine(machine.id)}>
          {t('settings.connection.reconnect')}
        </button>
      )}
    </div>
  );
}

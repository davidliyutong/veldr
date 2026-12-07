// Forwarding a port by its number, and changing a forward: the machine
// (when adding), the port there, the port here ("Same as remote" unless
// typed) and a label. What the hub refuses (the local port is taken, too
// many forwards) is said in the dialog, which stays open with what was
// typed.
import { useMemo, useState } from 'react';
import { Picker, type PickerItem } from '../../components/Picker';
import { t } from '../../i18n';
import { machineStatusLabel, type MachineState } from '../../lib/machine';
import { Dialog, Spinner } from '../../ui';
import { BrowserError, errorText, type Forward, type ForwardChangeInput } from './api';
import { validPort } from './ports';
import { useDelayed } from './useDelayed';
import './browser.css';

export interface ForwardDialogProps {
  /** The machines a port can be forwarded from, in the app's order. */
  machines: MachineState[];
  /** The machine chosen at first (adding). */
  machine: string;
  /** The forward to change; none when adding. */
  forward?: Forward;
  /** Makes or changes the forward; rejects with the hub's failure. */
  submit(m: string, port: number, change: ForwardChangeInput): Promise<void>;
  onDone(): void;
}

/** A local port's number as typed: undefined when empty, NaN when no port. */
function typedPort(text: string): number | undefined {
  const s = text.trim();
  if (!s) return undefined;
  return /^\d+$/.test(s) ? Number(s) : NaN;
}

export function ForwardDialog({ machines, machine, forward, submit, onDone }: ForwardDialogProps) {
  const [m, setM] = useState(forward?.m ?? machine);
  const [remote, setRemote] = useState(forward ? String(forward.port) : '');
  const [local, setLocal] = useState(forward ? String(forward.local) : '');
  const [label, setLabel] = useState(forward?.label ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const spinning = useDelayed(busy);

  const items = useMemo<PickerItem[]>(
    () =>
      machines.map((x) => ({
        value: x.id,
        label: x.label,
        description: machineStatusLabel(x),
        icon: <span className={`mstatus ms-${x.status}`} aria-hidden />,
      })),
    [machines],
  );
  const machineLabel = machines.find((x) => x.id === m)?.label ?? m;
  const remotePort = typedPort(remote);
  const privileged = remotePort !== undefined && validPort(remotePort) && remotePort < 1024;

  const save = async () => {
    setError('');
    if (!m) return;
    if (remotePort === undefined || !validPort(remotePort)) return setError(t('browser.forwardsPanel.invalidPort'));
    const localPort = typedPort(local);
    if (localPort !== undefined && !validPort(localPort, 1024)) return setError(t('browser.forwardsPanel.invalidLocalPort'));
    const text = label.trim();
    const change: ForwardChangeInput = forward
      ? {
          ...(localPort !== undefined && localPort !== forward.local ? { local: localPort } : {}),
          ...(text !== (forward.label ?? '') ? { label: text || null } : {}),
        }
      : { mode: 'manual', ...(localPort !== undefined ? { local: localPort } : {}), ...(text ? { label: text } : {}) };
    setBusy(true);
    try {
      await submit(m, remotePort, change);
      onDone();
    } catch (e) {
      const taken = e instanceof BrowserError && e.code === 'port_in_use' && localPort !== undefined;
      setError(taken ? t('browser.error.port_in_use', { port: localPort }) : errorText(e, machineLabel, localPort ?? remotePort));
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={forward ? t('browser.forwardsPanel.editTitle', { port: forward.port }) : t('browser.forwardsPanel.addTitle')}
      className="forward-dialog"
      data-testid="forward-dialog"
      onCancel={onDone}
      onSubmit={() => void save()}
    >
      <div className="dialog-body form">
        {!forward && (
          <div className="forward-dialog-field">
            <span>{t('browser.forwardsPanel.machine')}</span>
            <Picker
              className="forward-dialog-machine"
              items={items}
              value={m}
              keepOrder
              label={t('browser.forwardsPanel.machine')}
              aria-label={t('browser.forwardsPanel.machine')}
              onChange={setM}
            />
          </div>
        )}
        {!forward && (
          <label>
            <span>{t('browser.forwardsPanel.remotePort')}</span>
            <input
              autoFocus
              inputMode="numeric"
              maxLength={5}
              value={remote}
              aria-label={t('browser.forwardsPanel.remotePort')}
              placeholder="3000"
              onChange={(e) => setRemote(e.target.value)}
            />
          </label>
        )}
        <label>
          <span>{t('browser.forwardsPanel.localPort')}</span>
          <input
            autoFocus={!!forward}
            inputMode="numeric"
            maxLength={5}
            value={local}
            aria-label={t('browser.forwardsPanel.localPort')}
            placeholder={t('browser.forwardsPanel.localPortSame')}
            onChange={(e) => setLocal(e.target.value)}
          />
        </label>
        {privileged && !local.trim() && (
          <small className="muted" data-testid="forward-dialog-privileged">
            {t('browser.forwardsPanel.privilegedHint', { port: remotePort, local: remotePort + 10_000 })}
          </small>
        )}
        <label>
          <span>{t('browser.forwardsPanel.label')}</span>
          <input
            maxLength={64}
            value={label}
            aria-label={t('browser.forwardsPanel.label')}
            placeholder={t('browser.forwardsPanel.labelPlaceholder')}
            onChange={(e) => setLabel(e.target.value)}
          />
        </label>
        {error && (
          <div className="callout error" role="alert" data-testid="forward-dialog-error">
            {error}
          </div>
        )}
      </div>
      <div className="dialog-actions">
        <button type="button" className="ghost" onClick={onDone}>
          {t('dialog.cancel')}
        </button>
        <button type="submit" className="primary" disabled={busy} aria-busy={busy}>
          {spinning && <Spinner />}
          {t(forward ? 'browser.forwardsPanel.save' : 'browser.forwardsPanel.add')}
        </button>
      </div>
    </Dialog>
  );
}

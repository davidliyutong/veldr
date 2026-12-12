// The Add Machine dialog, open while the store's addMachine is (the command
// app.addMachine: the sidebar head's button, its menus, the empty tree's
// Add Machine): an ssh destination, the hosts of the hub host's ssh
// configuration offered as it is typed, and an optional name. What is
// wrong with the destination shows under it as it is typed; the hub's
// refusals come back to the field they are about (the destination, the
// name), any other failure under the form. Added, the machine appears in
// the sidebar and connects; one that needs a password, a key's passphrase
// or a host key confirmed opens its sign-in (docs/features/02).
import { useEffect, useId, useRef, useState } from 'react';
import { Server } from 'lucide-react';
import { actions } from '../actions';
import { t } from '../i18n';
import { addMachineProblem, hostDetail, loadHosts, matchHosts, type SSHHost } from '../lib/sshHosts';
import { useStore } from '../state/store';
import { Combobox, Dialog, disabledTriggerProps, failureCode, Presence, Tooltip, type DisabledReason } from '../ui';

/** The hub's codes about the destination, and about the name. */
const TARGET_CODES = new Set(['machine_exists', 'invalid_target']);
const NAME_CODES = new Set(['label_taken', 'invalid']);

type Field = 'target' | 'label';

export function AddMachineDialog() {
  const open = useStore((s) => s.addMachine && !s.viewOnly);
  return <Presence value={open}>{() => <AddMachineForm />}</Presence>;
}

function AddMachineForm() {
  const [target, setTarget] = useState('');
  const [label, setLabel] = useState('');
  const [hosts, setHosts] = useState<SSHHost[]>([]);
  // A submit was tried: an empty destination is called wrong from then on.
  const [tried, setTried] = useState(false);
  const [sending, setSending] = useState(false);
  // The hub's refusal: about a field, or the form's; it stands until that
  // field (any, for the form's) is typed again.
  const [served, setServed] = useState<{ field?: Field; message: string }>();
  const targetRef = useRef<HTMLInputElement>(null);
  const labelRef = useRef<HTMLInputElement>(null);
  const id = useId();
  const close = () => useStore.getState().openAddMachine(false);

  useEffect(() => {
    let live = true;
    void loadHosts().then((h) => live && setHosts(h));
    return () => {
      live = false;
    };
  }, []);

  const shown = matchHosts(hosts, target);
  const targetProblem =
    served?.field === 'target'
      ? served.message
      : target.trim()
        ? addMachineProblem({ target, label })
          ? t('addMachine.badTarget')
          : undefined
        : tried
          ? t('ui.valid.required')
          : undefined;
  const labelProblem = served?.field === 'label' ? served.message : undefined;
  const why: DisabledReason | undefined = sending
    ? 'running'
    : targetProblem
      ? { text: t('ui.form.fix', { field: t('addMachine.target'), message: targetProblem }) }
      : !target.trim()
        ? { text: t('ui.form.fill', { field: t('addMachine.target') }) }
        : labelProblem
          ? { text: t('ui.form.fix', { field: t('addMachine.label'), message: labelProblem }) }
          : undefined;

  const focus = (field: Field) => {
    const el = (field === 'target' ? targetRef : labelRef).current;
    el?.focus({ preventScroll: true });
    el?.select();
  };
  const change = (field: Field, value: string) => {
    (field === 'target' ? setTarget : setLabel)(value);
    if (served && (!served.field || served.field === field)) setServed(undefined);
  };
  const submit = async () => {
    setTried(true);
    if (why) {
      if (why !== 'running') focus(labelProblem && !targetProblem && target.trim() ? 'label' : 'target');
      return;
    }
    setSending(true);
    try {
      await actions.requestAddMachine({ target, label });
      close();
    } catch (e) {
      const code = failureCode(e)?.code ?? '';
      const field: Field | undefined = TARGET_CODES.has(code) ? 'target' : NAME_CODES.has(code) ? 'label' : undefined;
      setServed({ field, message: e instanceof Error ? e.message : String(e) });
      if (field) requestAnimationFrame(() => focus(field));
    } finally {
      setSending(false);
    }
  };

  return (
    <Dialog title={t('addMachine.title')} onCancel={close} onSubmit={() => void submit()} data-add-machine="">
      <div className="dialog-body form">
        <label>
          <span>{t('addMachine.target')}</span>
          <Combobox<string>
            inputRef={targetRef}
            name="target"
            value={target}
            onChange={(v) => change('target', v)}
            placeholder={t('addMachine.targetPlaceholder')}
            readOnly={sending}
            autoCapitalize="off"
            autoCorrect="off"
            aria-required
            aria-invalid={targetProblem ? true : undefined}
            aria-describedby={targetProblem ? `${id}-target` : undefined}
            caption={t('addMachine.fromConfig')}
            items={shown.map((h) => ({ value: h.alias, label: h.alias, description: hostDetail(h) || undefined, icon: <Server /> }))}
            onPick={(alias) => change('target', alias)}
            onEnter={() => void submit()}
            // Typed in, Tab completes the first host that matches.
            tabPick={() => (target.trim() ? shown[0]?.alias : undefined)}
          />
        </label>
        {targetProblem && (
          <div id={`${id}-target`} className="error small" data-problem="target">
            {targetProblem}
          </div>
        )}
        <label>
          <span>{t('addMachine.label')}</span>
          <input
            ref={labelRef}
            name="label"
            spellCheck={false}
            value={label}
            placeholder={t('addMachine.labelPlaceholder')}
            readOnly={sending}
            aria-invalid={labelProblem ? true : undefined}
            aria-describedby={labelProblem ? `${id}-label` : undefined}
            onChange={(e) => change('label', e.target.value)}
          />
        </label>
        {labelProblem && (
          <div id={`${id}-label`} className="error small" data-problem="label">
            {labelProblem}
          </div>
        )}
        {served && !served.field && (
          <div className="error small" role="alert" data-problem="form">
            {served.message}
          </div>
        )}
        <div className="muted small">{t('addMachine.explain')}</div>
      </div>
      <div className="dialog-actions">
        <button type="button" onClick={close}>
          {t('dialog.cancel')}
        </button>
        <Tooltip disabledReason={why}>
          <button type="submit" className="primary" aria-busy={sending || undefined} {...disabledTriggerProps(why)}>
            {t('addMachine.start')}
          </button>
        </Tooltip>
      </div>
    </Dialog>
  );
}

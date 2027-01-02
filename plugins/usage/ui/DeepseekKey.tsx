// DeepSeek's API key on a machine (docs/features/29-ai-usage.md): a key
// file written there and never shown, which the machine reads DeepSeek's
// balance with. It is set in the AI usage plugin's page of Settings, on
// DeepSeek's own page (SettingsPage.tsx), not in the panel: the panel only
// shows the numbers. Removing it asks first, naming the machine. Drawn
// as a setting's row: its name, whether a key is saved and what it is
// for, then the machine, the key's field and the buttons on one line.
import { useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '@host/windowState';
import { confirmDialog } from '@workspace/ui/dialogState';
import { t } from '@host/i18n';
import { codeText } from '@host/http';
import { SettingItem } from '@host/settingItem';
import { confirmWork, useWork } from '@host/workOwner';
import { disabledTriggerProps, Select, StatusBadge, Tooltip } from '@workspace/ui';
import { getDeepseekKeyStatus, setDeepseekKey } from './state';
import { deepseekKeyWorkKey, usageVisibility, usageWork } from './work';
import './usage.css';

/** The setting on DeepSeek's page of Settings, which the page opens at. */
export const DEEPSEEK_SETTING = 'usage.providers.deepseek';

/** Opens DeepSeek's page of the plugin's Settings, where its key is set. */
export function openDeepseekKey() {
  useStore.getState().openSettings({ page: 'usage', row: DEEPSEEK_SETTING });
}

async function writeDeepseekKey(machineId: string, value: string) {
  const err = await setDeepseekKey(machineId, value);
  if (err) throw new Error(t('usage.deepseek.failed', { error: codeText(err) }));
  return {
    kind: 'deepseek' as const,
    saved: Boolean(value),
    message: value ? t('usage.deepseek.saved') : t('usage.deepseek.removed'),
  };
}

/** The DeepSeek key file of a machine (written there, never shown). */
export function DeepseekKey() {
  // Strings only: useShallow compares the items, and new objects would differ every time.
  const ids = useStore(useShallow((s) => s.order.filter((id) => s.machines[id]?.status === 'ready')));
  const names = useStore(useShallow((s) => ids.map((id) => s.machines[id]?.label ?? id)));
  const machines = ids.map((id, i) => ({ id, label: names[i] }));
  const [m, setM] = useState('');
  const [key, setKey] = useState('');
  const [fetched, setFetched] = useState<{ machine: string; saved: boolean | undefined; startedAt: number }>({
    machine: '',
    saved: undefined,
    startedAt: 0,
  });
  const target = m || machines[0]?.id || '';
  const targetRef = useRef(target);
  targetRef.current = target;
  const workKeyId = target ? deepseekKeyWorkKey(target) : undefined;
  const work = useWork(usageWork, workKeyId, { visibility: usageVisibility });
  const busy = work?.kind === 'running';

  useEffect(() => {
    if (!target) {
      setFetched({ machine: '', saved: undefined, startedAt: 0 });
      return;
    }
    const ac = new AbortController();
    const startedAt = Date.now();
    let live = true;
    setFetched({ machine: target, saved: undefined, startedAt });
    void getDeepseekKeyStatus(target, ac.signal).then((s) => {
      if (live) setFetched({ machine: target, saved: s, startedAt });
    });
    return () => {
      live = false;
      ac.abort();
    };
  }, [target]);

  if (!machines.length) return null;

  const doneValue = work?.kind === 'done' && work.value?.kind === 'deepseek' ? work.value : undefined;
  const saved =
    doneValue && work?.kind === 'done' && work.finishedAt >= fetched.startedAt
      ? doneValue.saved
      : fetched.machine === target
        ? fetched.saved
        : undefined;
  const msg = work?.kind === 'failed' ? work.error : doneValue?.message;

  const save = async (value: string) => {
    if (!target) return;
    const machineId = target;
    const outcome = await usageWork.run(deepseekKeyWorkKey(machineId), () => writeDeepseekKey(machineId, value));
    if (outcome?.kind === 'done' && targetRef.current === machineId) setKey('');
  };

  const remove = () => {
    if (!target) return;
    const machineId = target;
    const machine = machines.find((x) => x.id === machineId)?.label ?? machineId;
    void confirmWork(
      usageWork,
      deepseekKeyWorkKey(machineId),
      (signal) =>
        confirmDialog(
          {
            title: t('usage.deepseek.removeTitle'),
            message: t('usage.deepseek.removeConfirm', { machine }),
            confirm: t('usage.deepseek.remove'),
            danger: true,
          },
          signal,
        ),
      () => writeDeepseekKey(machineId, ''),
    );
  };

  const typeKey = busy ? ('running' as const) : key.trim() ? undefined : { text: t('usage.deepseek.typeKey') };
  const noKey = busy ? ('running' as const) : saved === false ? { text: t('usage.deepseek.noKey') } : undefined;
  return (
    <SettingItem
      className="usage-deepseek"
      data-deepseek=""
      title={t('usage.deepseek.title')}
      badges={
        saved !== undefined && (
          <StatusBadge status={saved ? 'ready' : 'off'} data-deepseek-status={saved ? 'saved' : 'none'}>
            {t(saved ? 'usage.deepseek.statusSaved' : 'usage.deepseek.statusNotSet')}
          </StatusBadge>
        )
      }
      description={t('usage.deepseek.about')}
      wide={
        <div className="usage-deepseek-form">
          <Select
            items={machines.map((x) => ({ value: x.id, label: x.label }))}
            value={target}
            onChange={setM}
            aria-label={t('usage.deepseek.machine')}
          />
          <input
            className="input"
            type="password"
            autoComplete="off"
            value={key}
            placeholder={t('usage.deepseek.placeholder')}
            aria-label={t('usage.deepseek.placeholder')}
            onChange={(e) => setKey(e.target.value)}
          />
          <Tooltip disabledReason={typeKey}>
            <button className="primary sm" data-deepseek-save="" {...disabledTriggerProps(typeKey)} onClick={() => void save(key.trim())}>
              {t('usage.deepseek.save')}
            </button>
          </Tooltip>
          <Tooltip disabledReason={noKey}>
            <button className="sm" data-deepseek-remove="" {...disabledTriggerProps(noKey)} onClick={remove}>
              {t('usage.deepseek.remove')}
            </button>
          </Tooltip>
        </div>
      }
    >
      {msg && (
        <p className="usage-footnote" role="status">
          {msg}
        </p>
      )}
    </SettingItem>
  );
}

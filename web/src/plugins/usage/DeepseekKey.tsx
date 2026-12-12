// DeepSeek's API key on a machine (docs/features/29-ai-usage.md): a key
// file written there and never shown, which the machine reads DeepSeek's
// balance with. It is set in the AI usage plugin's page of Settings, on
// DeepSeek's own page (SettingsPage.tsx), not in the panel: the panel only
// shows the numbers. Removing it asks first, naming the machine. Drawn
// as a setting's row: its name, whether a key is saved and what it is
// for, then the machine, the key's field and the buttons on one line.
import { useEffect, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '../../state/store';
import { confirmDialog } from '../../dialog';
import { t } from '../../i18n';
import { codeText } from '../../lib/api';
import { SettingItem } from '../../components/settings/SettingItem';
import { disabledTriggerProps, Select, StatusBadge, Tooltip } from '../../ui';
import { getDeepseekKeyStatus, setDeepseekKey } from './state';
import './usage.css';

/** The setting on DeepSeek's page of Settings, which the page opens at. */
export const DEEPSEEK_SETTING = 'usage.providers.deepseek';

/** Opens DeepSeek's page of the plugin's Settings, where its key is set. */
export function openDeepseekKey() {
  useStore.getState().openSettings({ page: 'usage', row: DEEPSEEK_SETTING });
}

/** The DeepSeek key file of a machine (written there, never shown). */
export function DeepseekKey() {
  // Strings only: useShallow compares the items, and new objects would differ every time.
  const ids = useStore(useShallow((s) => s.order.filter((id) => s.machines[id]?.status === 'ready')));
  const names = useStore(useShallow((s) => ids.map((id) => s.machines[id]?.label ?? id)));
  const machines = ids.map((id, i) => ({ id, label: names[i] }));
  const [m, setM] = useState('');
  const [key, setKey] = useState('');
  const [msg, setMsg] = useState<string>();
  const [saved, setSaved] = useState<boolean>();
  const target = m || machines[0]?.id || '';
  useEffect(() => {
    if (!target) {
      setSaved(undefined);
      return;
    }
    const ac = new AbortController();
    let live = true;
    setSaved(undefined);
    void getDeepseekKeyStatus(target, ac.signal).then((s) => {
      if (live) setSaved(s);
    });
    return () => {
      live = false;
      ac.abort();
    };
  }, [target]);
  if (!machines.length) return null;
  const save = async (value: string) => {
    setMsg(undefined);
    const err = await setDeepseekKey(target, value);
    setMsg(err ? t('usage.deepseek.failed', { error: codeText(err) }) : value ? t('usage.deepseek.saved') : t('usage.deepseek.removed'));
    if (!err) {
      setKey('');
      setSaved(Boolean(value));
    }
  };
  const typeKey = key.trim() ? undefined : { text: t('usage.deepseek.typeKey') };
  const noKey = saved === false ? { text: t('usage.deepseek.noKey') } : undefined;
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
            <button
              className="sm"
              data-deepseek-remove=""
              {...disabledTriggerProps(noKey)}
              onClick={async () => {
                // The key file goes from the machine: asked first, naming it.
                const machine = machines.find((x) => x.id === target)?.label ?? target;
                const ok = await confirmDialog({
                  title: t('usage.deepseek.removeTitle'),
                  message: t('usage.deepseek.removeConfirm', { machine }),
                  confirm: t('usage.deepseek.remove'),
                  danger: true,
                });
                if (ok) void save('');
              }}
            >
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

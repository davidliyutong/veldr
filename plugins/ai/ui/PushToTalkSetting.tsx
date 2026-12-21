// Push-to-talk in the AI page's dictation section: the keys of the command
// ai.pushToTalk, which the keyboard shortcuts page binds too (the same user
// rules, saveUserRules). Option/Alt held or tapped twice, another key
// recorded here (any key, a modifier held or tapped twice), or none.
import { useState } from 'react';
import { t } from '@host/i18n';
import { hasUserRules, keysOf, resetRules, rulesFor, saveUserRules, useKeys } from '@host/keybindings';
import { bindingLabel } from '@host/keymap';
import { useStore } from '@host/windowState';
import { Recorder } from '@host/shortcuts';
import { SettingItem } from '@host/settingItem';
import { ActionBar, Segmented, type ActionBarItem } from '@workspace/ui';
import { PUSH_TO_TALK } from './pushToTalk';

/** The choices offered by name: Option/Alt held, and tapped twice. */
const HOLD = 'alt';
const TWICE = 'alt alt';

export function PushToTalkSetting() {
  const effective = useKeys((s) => s.effective);
  const user = useKeys((s) => s.user);
  const defaults = useKeys((s) => s.defaults);
  const revision = useKeys((s) => s.revision);
  const [recording, setRecording] = useState<{ revision?: string }>();
  const [error, setError] = useState<string>();
  const keys = keysOf(effective, PUSH_TO_TALK);
  const modified = hasUserRules(user, PUSH_TO_TALK);
  const choice = keys.length === 0 ? 'off' : keys.length === 1 && (keys[0] === HOLD || keys[0] === TWICE) ? keys[0] : 'other';

  const save = async (next?: string[]) => {
    setError(undefined);
    const result = await saveUserRules(next ? rulesFor(user, defaults, PUSH_TO_TALK, next) : resetRules(user, PUSH_TO_TALK), revision);
    if (!result.ok) setError(result.error);
  };

  const links: ActionBarItem[] = [
    ...(modified ? [{ id: 'reset', kind: 'text' as const, label: t('keys.reset'), onPress: () => void save() }] : []),
    {
      id: 'keys',
      kind: 'text',
      label: t('settings.section.keyboard'),
      onPress: () => useStore.getState().openSettings({ page: 'keys', query: PUSH_TO_TALK }),
    },
  ];
  return (
    <SettingItem
      className={modified ? 'modified' : undefined}
      data-key={PUSH_TO_TALK}
      title={t('ai.speech.pushToTalk')}
      badges={modified && <span className="setting-dot" role="img" aria-label={t('settings.modified')} data-modified="" />}
      description={t('ai.speech.pushToTalk.desc')}
      control={
        <>
          <Segmented
            size="sm"
            options={[
              { value: HOLD, label: bindingLabel(HOLD) },
              { value: TWICE, label: bindingLabel(TWICE) },
              { value: 'other', label: choice === 'other' ? keys.map(bindingLabel).join(', ') : t('ai.speech.pushToTalk.other') },
              { value: 'off', label: t('ai.speech.pushToTalk.off') },
            ]}
            value={choice}
            aria-label={t('ai.speech.pushToTalk')}
            // Another key is recorded, even when one is set already.
            onChange={(v) => (v === 'other' ? setRecording({ revision }) : void save(v === 'off' ? [] : [v]))}
          />
          {recording && (
            <Recorder
              gestures
              onDone={(seq) => {
                setRecording(undefined);
                if (seq && recording.revision !== revision) return setError(t('settings.error.conflict'));
                if (seq) void save([seq]);
              }}
            />
          )}
        </>
      }
      wide={<ActionBar label={t('ai.speech.pushToTalk')} items={links} />}
    >
      {error && <div className="error small">{error}</div>}
    </SettingItem>
  );
}

// Push-to-talk in the AI page's dictation section: the keys of the command
// ai.pushToTalk, which the keyboard shortcuts page binds too (the same user
// rules, saveUserRules). Option/Alt held or tapped twice, another key
// recorded here (any key, a modifier held or tapped twice), or none.
import { useState } from 'react';
import { t } from '../../i18n';
import { keysOf, resetRules, rulesFor, saveUserRules, useKeys } from '../../commands/keybindings';
import { bindingLabel } from '../../commands/keymap';
import { useStore } from '../../state/store';
import { Recorder } from '../../components/KeyboardShortcuts';
import { SettingItem } from '../../components/settings/SettingItem';
import { ActionBar, Segmented, type ActionBarItem } from '../../ui';
import { PUSH_TO_TALK } from './pushToTalk';

/** The choices offered by name: Option/Alt held, and tapped twice. */
const HOLD = 'alt';
const TWICE = 'alt alt';

export function PushToTalkSetting({ viewOnly }: { viewOnly: boolean }) {
  const effective = useKeys((s) => s.effective);
  const user = useKeys((s) => s.user);
  const defaults = useKeys((s) => s.defaults);
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState<string>();
  const keys = keysOf(effective, PUSH_TO_TALK);
  const modified = user.some((r) => r.command === PUSH_TO_TALK || r.command === `-${PUSH_TO_TALK}`);
  const choice = keys.length === 0 ? 'off' : keys.length === 1 && (keys[0] === HOLD || keys[0] === TWICE) ? keys[0] : 'other';

  const save = async (next?: string[]) => {
    setError(undefined);
    const err = await saveUserRules(next ? rulesFor(user, defaults, PUSH_TO_TALK, next) : resetRules(user, PUSH_TO_TALK));
    if (err) setError(err);
  };

  const links: ActionBarItem[] = [
    ...(modified && !viewOnly ? [{ id: 'reset', kind: 'text' as const, label: t('keys.reset'), onPress: () => void save() }] : []),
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
            disabledReason={viewOnly ? 'viewOnly' : undefined}
            aria-label={t('ai.speech.pushToTalk')}
            // Another key is recorded, even when one is set already.
            onChange={(v) => (v === 'other' ? setRecording(true) : void save(v === 'off' ? [] : [v]))}
          />
          {recording && (
            <Recorder
              gestures
              onDone={(seq) => {
                setRecording(false);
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

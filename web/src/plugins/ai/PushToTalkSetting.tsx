// Push-to-talk in the AI page's dictation section: the keys of the command
// ai.pushToTalk, which the keyboard shortcuts page binds too (the same user
// rules, saveUserRules). Option/Alt held or tapped twice, another key
// recorded here (any key, a modifier held or tapped twice), or none.
import { useState } from 'react';
import { t } from '../../i18n';
import { keysOf, resetRules, rulesFor, saveUserRules, useKeys } from '../../keybindings';
import { bindingLabel } from '../../keymap';
import { useStore } from '../../state/store';
import { Recorder } from '../../components/KeyboardShortcuts';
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
  const option = (id: string, label: string, run: () => void) => (
    <button
      key={id}
      type="button"
      role="radio"
      aria-checked={choice === id}
      className={choice === id ? 'on' : ''}
      disabled={viewOnly}
      onClick={run}
    >
      {label}
    </button>
  );

  return (
    <div className={`setting ${modified ? 'modified' : ''}`} data-key={PUSH_TO_TALK}>
      <div className="setting-head">
        <span className="setting-title">{t('ai.speech.pushToTalk')}</span>
        {modified && <span className="setting-badge">{t('settings.modified')}</span>}
      </div>
      <div className="setting-desc">{t('ai.speech.pushToTalk.desc')}</div>
      <div className="setting-control row-gap">
        <div className="segmented sm" role="radiogroup" aria-label={t('ai.speech.pushToTalk')}>
          {option(HOLD, bindingLabel(HOLD), () => void save([HOLD]))}
          {option(TWICE, bindingLabel(TWICE), () => void save([TWICE]))}
          {option('other', choice === 'other' ? keys.map(bindingLabel).join(', ') : t('ai.speech.pushToTalk.other'), () =>
            setRecording(true),
          )}
          {option('off', t('ai.speech.pushToTalk.off'), () => void save([]))}
        </div>
        {recording && (
          <Recorder
            gestures
            onDone={(seq) => {
              setRecording(false);
              if (seq) void save([seq]);
            }}
          />
        )}
        {modified && !viewOnly && (
          <button type="button" className="link" onClick={() => void save()}>
            {t('keys.reset')}
          </button>
        )}
        <button type="button" className="link" onClick={() => useStore.getState().openSettings({ page: 'keys', query: PUSH_TO_TALK })}>
          {t('settings.section.keyboard')}
        </button>
      </div>
      {error && <div className="error small">{error}</div>}
    </div>
  );
}

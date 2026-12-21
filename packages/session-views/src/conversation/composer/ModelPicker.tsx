// The model and its effort, side by side under the composer: each the
// kit's dropdown (ConfigSelect), the model's values under a header saying
// they are this session's. An agent that offers an effort without a model
// has the effort alone.
import { t } from '@workspace/session-i18n';
import type { ConfigOption } from '@workspace/conversation/model';
import { ConfigSelect, effortName, type FullBlocked } from './ModeControls';

export function ModelEffortSelect({
  model,
  effort,
  disabled,
  fullBlocked,
  onSet,
}: {
  model?: ConfigOption;
  effort?: ConfigOption;
  disabled: boolean;
  fullBlocked: FullBlocked;
  onSet: (id: string, value: string) => Promise<void>;
}) {
  const effortSelect = effort && (
    <ConfigSelect
      option={effort}
      label={t('conversation.config.effort')}
      hint={t('conversation.config.effortHint')}
      nameOf={effortName}
      disabled={disabled}
      fullBlocked={fullBlocked}
      onSet={onSet}
    />
  );
  if (!model) return effortSelect ?? null;
  return (
    <span className="conv-model-effort" role="group" aria-label={t('conversation.config.modelEffort')}>
      <ConfigSelect
        option={model}
        label={t('conversation.config.model')}
        group={t('conversation.config.modelSession')}
        disabled={disabled}
        fullBlocked={fullBlocked}
        onSet={onSet}
      />
      {effortSelect}
    </span>
  );
}

// Bottom meta bar below the composer input box (project, branch, Model+Effort, permission mode, context ring).
import { Folder, GitBranch } from 'lucide-react';
import { t } from '../../i18n';
import type { ConfigOption } from '../../plugins/chat/protocol';
import type { Usage } from '../model';
import { ConfigSelect, modeName, type FullBlocked } from './ModeControls';
import { ModelEffortSelect } from './ModelPicker';
import { UsageLine } from './UsageLine';

export function ComposerMetaBar({
  projectName,
  projectDir,
  branch,
  model,
  effort,
  mode,
  usage,
  viewOnly,
  fullBlocked,
  canCompact,
  compactReady,
  compactDisabledReason,
  compacting,
  compactOptions,
  onSetConfig,
  onCompact,
}: {
  projectName?: string;
  projectDir?: string;
  branch?: string;
  model?: ConfigOption;
  effort?: ConfigOption;
  mode?: ConfigOption;
  usage?: Usage;
  viewOnly: boolean;
  fullBlocked: FullBlocked;
  canCompact: boolean;
  compactReady: boolean;
  compactDisabledReason?: string;
  compacting: boolean;
  compactOptions?: boolean;
  onSetConfig: (id: string, value: string) => Promise<void>;
  onCompact: (instructions?: string) => void;
}) {
  if (!(projectName || branch || model || effort || mode || usage)) return null;
  return (
    <div className="conv-meta-bar">
      <div className="conv-meta-left">
        {projectName && projectDir && (
          <span className="conv-meta-item" data-meta="project" title={t('conversation.project.label', { path: projectDir })}>
            <Folder aria-hidden />
            <span className="ellipsis">{projectName}</span>
          </span>
        )}
        {branch && (
          <span className="conv-meta-item conv-branch" title={t('conversation.branch.label', { branch })}>
            <GitBranch aria-hidden />
            <span className="ellipsis">{branch}</span>
          </span>
        )}
      </div>
      <div className="conv-meta-right">
        {(model || effort) && (
          <ModelEffortSelect model={model} effort={effort} disabled={viewOnly} fullBlocked={fullBlocked} onSet={onSetConfig} />
        )}
        {mode && (
          <ConfigSelect
            option={mode}
            label={t('conversation.config.mode')}
            nameOf={modeName}
            disabled={viewOnly}
            fullBlocked={fullBlocked}
            onSet={onSetConfig}
          />
        )}
        {usage && (
          <UsageLine
            usage={usage}
            canCompact={canCompact}
            compactReady={compactReady}
            compactDisabledReason={compactDisabledReason}
            compacting={compacting}
            compactOptions={compactOptions}
            onCompact={onCompact}
          />
        )}
      </div>
    </div>
  );
}

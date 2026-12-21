// Bottom meta bar below the composer input box (project, branch, Model+Effort, permission mode, context ring).
import type { MouseEvent } from 'react';
import { Folder, GitBranch } from 'lucide-react';
import { t } from '@workspace/session-i18n';
import type { ConfigOption, Usage } from '@workspace/conversation/model';
import { Tooltip } from '@workspace/ui/Tooltip';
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
  pricingEnabled,
  onSetConfig,
  onCompact,
  onProjectMenu,
  onBranchOpen,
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
  pricingEnabled?: boolean;
  onSetConfig: (id: string, value: string) => Promise<void>;
  onCompact: (instructions?: string) => void;
  onProjectMenu?: (e: MouseEvent) => void;
  onBranchOpen?: () => void;
}) {
  if (!(projectName || branch || model || effort || mode || usage)) return null;
  return (
    <div className="conv-meta-bar">
      <div className="conv-meta-left">
        {projectName &&
          projectDir &&
          (onProjectMenu ? (
            // The folder's menu, on a click as on a right click.
            <Tooltip content={t('conversation.project.label', { path: projectDir })}>
              <button
                type="button"
                className="conv-meta-item"
                data-meta="project"
                aria-haspopup="menu"
                onClick={onProjectMenu}
                onContextMenu={onProjectMenu}
              >
                <Folder aria-hidden />
                <span className="ellipsis">{projectName}</span>
              </button>
            </Tooltip>
          ) : (
            <Tooltip content={t('conversation.project.label', { path: projectDir })}>
              <span className="conv-meta-item" data-meta="project">
                <Folder aria-hidden />
                <span className="ellipsis">{projectName}</span>
              </span>
            </Tooltip>
          ))}
        {branch &&
          (onBranchOpen ? (
            <Tooltip content={t('conversation.branch.open', { branch })}>
              <button type="button" className="conv-meta-item conv-branch" data-meta="branch" onClick={onBranchOpen}>
                <GitBranch aria-hidden />
                <span className="ellipsis">{branch}</span>
              </button>
            </Tooltip>
          ) : (
            <Tooltip content={t('conversation.branch.label', { branch })}>
              <span className="conv-meta-item conv-branch" data-meta="branch">
                <GitBranch aria-hidden />
                <span className="ellipsis">{branch}</span>
              </span>
            </Tooltip>
          ))}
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
            wheel={false}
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
            pricingEnabled={pricingEnabled}
            onCompact={onCompact}
          />
        )}
      </div>
    </div>
  );
}

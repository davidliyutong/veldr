// An agent's state as a dot (styles/status-dots.css): one for each state of
// lib/machine's AgentStatus, the accent for an agent waiting for the user
// (docs/features/24-design-tokens.md). The Mobile PWA draws its agents' dots
// with it too, so that both clients color and label them alike, even before
// lazy session catalogs load.
import type { AgentStatus } from '@workspace/terminal/agent';
import { t } from '@workspace/ui/kit';
import { Tooltip } from '@workspace/ui/Tooltip';

export function statusLabel(s: AgentStatus): string {
  return t(`ui.agentStatus.${s}`);
}

/** The state's name (or title) is the dot's hint. labelled: the dot is an
 * image a screen reader names by it too (the phone's rows, where nothing
 * else says the state). */
export function StatusDot({ status, title, labelled }: { status?: AgentStatus | null; title?: string; labelled?: boolean }) {
  const s = status ?? 'unknown';
  const name = title ?? statusLabel(s);
  return (
    <Tooltip content={name}>
      <span className={`dot dot-${s}`} {...(labelled ? { role: 'img', 'aria-label': name } : {})} />
    </Tooltip>
  );
}

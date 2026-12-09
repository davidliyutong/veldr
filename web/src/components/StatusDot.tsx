// An agent's state as a dot (styles/status-dots.css): one for each state of
// lib/machine's AgentStatus, the accent for an agent waiting for the user
// (docs/features/24-design-tokens.md). The Mobile PWA draws its agents' dots
// with it too, so that both clients color them alike.
import type { AgentStatus } from '../lib/machine';
import { t } from '../i18n';

export function statusLabel(s: AgentStatus): string {
  return t(`status.${s}`);
}

/** labelled: the dot is an image a screen reader names by its title (the
 * phone's rows, where nothing else says the state). */
export function StatusDot({ status, title, labelled }: { status?: AgentStatus | null; title?: string; labelled?: boolean }) {
  const s = status ?? 'unknown';
  const name = title ?? statusLabel(s);
  return <span className={`dot dot-${s}`} title={name} {...(labelled ? { role: 'img', 'aria-label': name } : {})} />;
}

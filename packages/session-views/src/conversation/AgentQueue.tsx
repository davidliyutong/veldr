// The agent's own queue as its transcript tells it (model.ts agentQueue,
// the terminal preview's): the messages the user sent while the agent
// works, which its program holds until it takes them into the running turn
// or as the next turn's prompt. Read-only: the program owns that queue
// (changed in the terminal), so no edit, withdraw or steer is offered as a
// chat's composer offers for its own; it looks as that one's list does.
import { Clock } from 'lucide-react';
import { memo } from 'react';
import { t } from '@workspace/session-i18n';
import { Badge } from '@workspace/ui/Badge';
import { Tooltip } from '@workspace/ui/Tooltip';
import { blocksText, type AgentQueued } from '@workspace/conversation/model';
import './composer.css';

export const AgentQueue = memo(function AgentQueue({ queue, agent }: { queue: readonly AgentQueued[]; agent: string }) {
  // The program's own entries (a task's notification) have no text.
  const shown = queue.flatMap((q, i) => (q.content?.length ? [{ q, i, text: blocksText(q.content).trim() }] : []));
  if (shown.length === 0) return null;
  return (
    <div className="conv-agent-queue">
      <div className="conv-queued" role="list" aria-label={t('conversation.agentQueue.label', { agent })}>
        <div className="conv-queued-head">
          <Clock aria-hidden />
          <span>{t('conversation.agentQueue.heading', { agent, n: shown.length })}</span>
        </div>
        {shown.map(({ q, i, text }) => (
          <Tooltip key={`${i}:${q.key ?? ''}`} content={t('conversation.agentQueue.hint', { agent })}>
            <div className="conv-queued-item" role="listitem" data-agent-queued="">
              <div className="conv-queued-body">
                <span className="conv-queued-text">{text}</span>
              </div>
              <div className="conv-queued-aside">
                <Badge className="conv-queued-tag">{t('conversation.agentQueue.tag', { agent })}</Badge>
              </div>
            </div>
          </Tooltip>
        ))}
      </div>
    </div>
  );
});

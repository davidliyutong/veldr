import { expect, it } from 'vitest';
import { agentBinding, confirmedAgentSession } from '../../lib/machine';

it('only a valid confirmation can identify a session for an action', () => {
  const r = { address: 't1', agent: 'claude', agent_session: '0b6f5c1e-8d3a-4c2b-9e1f-2a3b4c5d6e7f', agent_session_source: 'pid' };
  expect(confirmedAgentSession(r)?.session).toBe(r.agent_session);
  for (const source of ['argv', 'recent', 'text', 'start']) {
    const suggestion = { ...r, agent_session_source: source };
    expect(agentBinding(suggestion).state).toBe('suggested');
    expect(confirmedAgentSession(suggestion)).toBeUndefined();
  }
  for (const extra of [
    { agent_session: 'ses_notClaude' },
    { agent_session_source: 'unknown' },
    { agent_session: 7 },
    { agent_session_status: 'declined' },
    { agent_session_status: 'ambiguous' },
  ])
    expect(confirmedAgentSession({ ...r, ...extra })).toBeUndefined();
});

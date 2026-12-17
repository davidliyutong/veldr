// Desktop terminal record session parsing and renderer i18n parity with @workspace/session-i18n.
import { describe, expect, it } from 'vitest';
import { agentSession } from '../../lib/machine';
import { en } from '../../i18n/en';
import { en as conversationEn } from '@workspace/session-i18n/conversation/en';

const S1 = '0b6f5c1e-8d3a-4c2b-9e1f-2a3b4c5d6e7f';

describe('a terminal record’s session', () => {
  it('is read when its id is a session id', () => {
    const r = (extra: Record<string, unknown>) => ({ address: 't1', agent: 'claude', ...extra });
    expect(agentSession(r({ agent_session: S1, agent_session_source: 'pid' }))).toEqual({ id: S1, source: 'pid' });
    expect(agentSession(r({ agent_session: S1 }))).toEqual({ id: S1, source: '' });
    expect(agentSession(r({ agent_session: 'x; rm -rf ~', agent_session_source: 'argv' }))).toBeUndefined();
    expect(agentSession(r({ agent_session: 7 }))).toBeUndefined();
    expect(agentSession(r({}))).toBeUndefined();
    expect(agentSession(undefined)).toBeUndefined();
  });
});

describe('conversation i18n parity', () => {
  it('exposes every @workspace/session-i18n conversation message in renderer en', () => {
    for (const [k, v] of Object.entries(conversationEn)) {
      expect(k).toMatch(/^conversation\./);
      expect(en[k as keyof typeof en]).toBe(v);
    }
  });
});

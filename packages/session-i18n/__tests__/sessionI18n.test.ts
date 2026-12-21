import { describe, expect, it } from 'vitest';
import { hasMessage, t, terminalClosedText } from '@workspace/session-i18n';
import { en as conversationEn } from '@workspace/session-i18n/conversation/en';
import { NOTICES, PLAN_STATUSES, TOOL_KINDS, TOOL_STATUSES } from '@workspace/conversation/model';

describe('@workspace/session-i18n', () => {
  it('formats terminal close reasons consistently', () => {
    expect(terminalClosedText({ reason: 'exited', code: 2 })).toBe(t('term.exitedCode', { code: 2 }));
    expect(terminalClosedText({ reason: 'killed' })).toBe(t('term.closed.killed'));
    expect(terminalClosedText({ reason: 'custom_reason' })).toBe(t('term.closed.other', { reason: 'custom_reason' }));
  });

  it('defines conversation messages for every kind, status, plan status, and notice', () => {
    for (const k of Object.keys(conversationEn)) expect(k).toMatch(/^conversation\./);
    for (const k of TOOL_KINDS) expect(hasMessage(`conversation.toolKind.${k}`), k).toBe(true);
    for (const k of TOOL_STATUSES) expect(hasMessage(`conversation.toolStatus.${k}`), k).toBe(true);
    for (const k of PLAN_STATUSES) expect(hasMessage(`conversation.planStatus.${k}`), k).toBe(true);
    for (const k of Object.keys(NOTICES)) expect(hasMessage(`conversation.notice.${k}`), k).toBe(true);
  });
});

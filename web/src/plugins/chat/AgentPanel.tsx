// The chat plugin's part of an agent's page in Settings › AI (a provider
// panel, web/src/ai/panels.ts): whether chats offer the agent and, when
// not, every reason why; the machines that have it; the model a chat starts
// with, the permission mode it starts in, and whether the tab bar's new-tab
// menu lists it. What decides an agent's chats
// is said here once, beside the agent, rather than on several pages.
import { useShallow } from 'zustand/react/shallow';
import type { ProviderPanelProps } from '../../ai/panels';
import { parsePurpose } from '../../ai/types';
import { SettingRow } from '../../components/settings/SettingRow';
import { chatAdapter } from '../../conversation/kinds';
import { t } from '../../i18n';
import { builtinDefaults, useSettings } from '../../settings';
import { useStore } from '../../state/store';
import { Section, StatusBadge } from '../../ui';
import { usePluginOn } from '../registry';
import { useChats } from './state';
import './chat.css';

export function ChatAgentPanel({ provider, viewOnly }: ProviderPanelProps) {
  const kind = provider.kind ?? provider.id;
  const chatOn = usePluginOn('chat');
  const values = useSettings((s) => s.values);
  const defs = useSettings((s) => s.defs);
  const problems = useSettings((s) => s.problems);
  const machines = useStore(useShallow((s) => s.order.map((id) => s.machines[id]).filter((m) => m && m.status === 'ready')));
  const agents = useChats((s) => s.agents);
  if (!chatAdapter(kind)) return null;
  const purposeKey = `purpose.chat.${kind}`;
  const purpose = String(values[purposeKey]?.value ?? builtinDefaults[purposeKey] ?? '');
  // Everything that keeps chats from offering it, in the order to fix.
  const why: Array<{ text: string; action?: () => void }> = [
    ...(!chatOn
      ? [{ text: t('chat.agent.why.plugin'), action: () => useStore.getState().openSettings({ page: 'plugins', row: 'chat' }) }]
      : []),
    ...(!provider.enabled ? [{ text: t('chat.agent.why.provider') }] : []),
    ...(parsePurpose(purpose)?.provider !== kind ? [{ text: t('chat.agent.why.purpose') }] : []),
  ];
  const has = machines.filter((m) => agents[m!.id]?.list.some((a) => a.kind === kind && a.available)).map((m) => m!.label);
  const asked = machines.filter((m) => agents[m!.id]).length;
  const rows = [purposeKey, `chat.permissionMode.${kind}`, `chat.newTabMenu.${kind}`]
    .map((key) => defs.find((d) => d.key === key))
    .filter((d) => d !== undefined);
  return (
    <Section title={t('chat.agent.title')} data-agent-chats={kind}>
      <div className="chat-agent-state">
        <StatusBadge status={why.length ? 'off' : 'ready'}>{t(why.length ? 'chat.agent.notOffered' : 'chat.agent.offered')}</StatusBadge>
        {why.length > 0 && (
          <ul className="chat-agent-why small muted">
            {why.map((w) => (
              <li key={w.text}>
                {w.text}
                {w.action && (
                  <>
                    {' '}
                    <button type="button" className="link" onClick={w.action}>
                      {t('conversation.notice.openSettings')}
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
        {chatOn && asked > 0 && (
          <div className="small muted">
            {has.length ? t('chat.agent.installedOn', { machines: has.join(', ') }) : t('chat.agent.installedNowhere')}
          </div>
        )}
      </div>
      {rows.map((d) => (
        <SettingRow
          key={d.key}
          d={d}
          state={values[d.key]}
          problems={problems.filter((p) => p.key === d.key && !p.machine)}
          viewOnly={viewOnly}
        />
      ))}
    </Section>
  );
}

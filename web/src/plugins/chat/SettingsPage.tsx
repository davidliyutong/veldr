// The chat plugin's page in Settings (PluginSettingsDef.layout): its own
// settings in their groups (permissions, each machine's limits, the chat
// view), then the agents. What decides one agent's chats (whether chats
// offer it, the model it starts with, its permission mode) is on that
// agent's page under AI Providers (plugins/chat/AgentPanel.tsx): here each
// agent is one row saying where it stands, with a way there, so adding an
// agent adds a row, not a group of settings. A machine's scope lists the
// agents' modes as rows, since a machine can have its own. The plugin's
// extra section (chat hosts and trusted folders) follows.
import { parsePurpose } from '../../ai/types';
import { optionLabel } from '../../components/settings/helpers';
import { chatKinds } from '../../conversation/kinds';
import { t } from '../../i18n';
import { builtinDefaults, useSettings } from '../../settings';
import { useStore } from '../../state/store';
import { List, ListRow, Section, StatusBadge } from '../../ui';
import type { PluginSettingsLayoutProps } from '../api';
import { isChatProviderEnabled } from './api';
import { agentName, brandKindIcon } from './ops';

const LAST_PREFIX = 'chat.lastModel.';

export function ChatSettingsPage({ defs, rows, lead, footer, machine }: PluginSettingsLayoutProps) {
  // The model chosen last is no setting to edit: the picker keeps it.
  const own = defs.filter((d) => !d.key.startsWith(LAST_PREFIX));
  const general = own.filter((d) => d.entity?.kind !== 'agent');
  return (
    <>
      {lead}
      {rows(machine ? own : general)}
      {!machine && <Agents />}
      {footer}
    </>
  );
}

/** Each agent with chats: offered or not, its mode and start model, and its
 * page. */
function Agents() {
  const values = useSettings((s) => s.values);
  const kinds = chatKinds();
  if (!kinds.length) return null;
  return (
    <Section title={t('chat.settings.agentsTitle')} description={t('chat.settings.agentsDesc')} data-chat-agents="">
      <List label={t('chat.settings.agentsTitle')}>
        {kinds.map((k) => {
          const offered = isChatProviderEnabled(values, k.id);
          const modeKey = `chat.permissionMode.${k.id}`;
          const mode = String(values[modeKey]?.value ?? builtinDefaults[modeKey] ?? 'inherit');
          const purposeKey = `purpose.chat.${k.id}`;
          const model = parsePurpose(String(values[purposeKey]?.value ?? builtinDefaults[purposeKey] ?? ''))?.model;
          const Icon = brandKindIcon(k.id);
          return (
            <ListRow
              key={k.id}
              data-agent={k.id}
              icon={<Icon />}
              title={agentName(k.id)}
              badge={
                <StatusBadge status={offered ? 'ready' : 'off'}>{t(offered ? 'chat.agent.offered' : 'chat.agent.notOffered')}</StatusBadge>
              }
              meta={t('chat.agent.summary', { mode: optionLabel(modeKey, mode), model: model || t('chat.agent.defaultModel') })}
              actions={
                <button
                  type="button"
                  className="sm"
                  onClick={() => useStore.getState().openSettings({ page: 'aiproviders', row: `provider:${k.id}` })}
                >
                  {t('chat.agent.open')}
                </button>
              }
            />
          );
        })}
      </List>
    </Section>
  );
}

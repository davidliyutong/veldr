// The chat plugin's page in Settings (PluginSettingsDef.layout): its own
// settings in their groups (permissions, each machine's limits, the chat
// view), then the agents. What decides one agent's chats (whether chats
// offer it, the model it starts with, its permission mode) is on that
// agent's page under AI Providers (plugins/chat/AgentPanel.tsx): here each
// agent is one row saying where it stands, with a way there, so adding an
// agent adds a row, not a group of settings (a setting's row: its name and
// state, its mode and model, the button to its page at the row's end). A machine's scope lists the
// agents' modes as rows, since a machine can have its own. The plugin's
// extra section (chat hosts and trusted folders) follows.
import { parsePurpose } from '../../ai/types';
import { optionLabel } from '../../components/settings/helpers';
import { chatKinds } from '../../conversation/kinds';
import { t } from '../../i18n';
import { builtinDefaults, useSettings } from '../../settings';
import { useStore } from '../../state/store';
import { SettingItem } from '../../components/settings/SettingItem';
import { StatusBadge } from '../../ui';
import type { PluginSettingsLayoutProps } from '../api';
import { isChatProviderEnabled } from './api';
import { agentName, brandKindIcon } from './ops';
import './chat.css';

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
    <div data-chat-agents="">
      <h4 className="settings-group">{t('chat.settings.agentsTitle')}</h4>
      <p className="settings-note">{t('chat.settings.agentsDesc')}</p>
      {kinds.map((k) => {
        const offered = isChatProviderEnabled(values, k.id);
        const modeKey = `chat.permissionMode.${k.id}`;
        const mode = String(values[modeKey]?.value ?? builtinDefaults[modeKey] ?? 'inherit');
        const purposeKey = `purpose.chat.${k.id}`;
        const model = parsePurpose(String(values[purposeKey]?.value ?? builtinDefaults[purposeKey] ?? ''))?.model;
        const Icon = brandKindIcon(k.id);
        return (
          <SettingItem
            key={k.id}
            className="chat-settings-agent"
            data-agent={k.id}
            title={
              <>
                <span className="chat-settings-agent-icon" aria-hidden>
                  <Icon />
                </span>
                {agentName(k.id)}
              </>
            }
            badges={
              <StatusBadge status={offered ? 'ready' : 'off'}>{t(offered ? 'chat.agent.offered' : 'chat.agent.notOffered')}</StatusBadge>
            }
            description={t('chat.agent.summary', { mode: optionLabel(modeKey, mode), model: model || t('chat.agent.defaultModel') })}
            control={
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
    </div>
  );
}

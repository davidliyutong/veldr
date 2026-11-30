// The chat plugin's page in Settings (PluginSettingsDef.layout): its own
// settings, then each agent's permission mode for new chats. Which agents
// chats offer, the models each shows and the model a chat starts with are
// the AI provider registry's (Settings › AI: an agent's provider page and
// its chat purpose), shared with every other feature that uses a model;
// this page links there. The plugin's extra section (chat hosts and
// trusted folders) follows on the first page.
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import type { PluginSettingsLayoutProps } from '../api';

const MODE_PREFIX = 'chat.permissionMode.';
const LAST_PREFIX = 'chat.lastModel.';

export function ChatSettingsPage({ defs, rows, lead, footer, machine }: PluginSettingsLayoutProps) {
  // The model chosen last is no setting to edit: the picker keeps it.
  const own = defs.filter((d) => !d.key.startsWith(LAST_PREFIX));
  const modes = own.filter((d) => d.key.startsWith(MODE_PREFIX));
  const general = own.filter((d) => !d.key.startsWith(MODE_PREFIX));
  return (
    <>
      {lead}
      {rows(general)}
      {modes.length > 0 && (
        <>
          <h4 className="settings-group">{t('chat.settings.modesTitle')}</h4>
          {rows(modes.map((d) => ({ ...d, group: undefined })))}
        </>
      )}
      {!machine && (
        <div className="setting chat-settings-registry">
          <div className="setting-head">
            <span className="setting-title">{t('chat.settings.registryTitle')}</span>
            <button
              type="button"
              className="sm"
              onClick={() => useStore.getState().openSettings({ page: 'aiproviders', row: 'purpose.chat.claude' })}
            >
              {t('chat.settings.registryOpen')}
            </button>
          </div>
          <div className="setting-desc">{t('chat.settings.registryDesc')}</div>
        </div>
      )}
      {footer}
    </>
  );
}

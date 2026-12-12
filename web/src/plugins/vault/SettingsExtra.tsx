// The end of the vault's page in Settings: biometrics (Biometrics.tsx),
// then moving variables between vaults in encrypted files, with the panel's
// dialogs (Transfer.tsx), which ask for the vault's passphrase themselves:
// a setting's row whose buttons say why they cannot act (view only, no
// passphrase yet, nothing to export).
import { useEffect } from 'react';
import { Download, FileUp } from 'lucide-react';
import { SettingItem } from '../../components/settings/SettingItem';
import { t } from '../../i18n';
import { disabledTriggerProps, Tooltip, type DisabledReason } from '../../ui';
import type { PluginSettingsProps } from '../api';
import { loadErrorText, loadVault, useVault } from './api';
import { BiometricsSettings } from './Biometrics';
import { openVaultExport, openVaultImport } from './dialogs';
import './vault.css';

export function VaultSettingsExtra({ viewOnly }: PluginSettingsProps) {
  const status = useVault((s) => s.status);
  const error = useVault((s) => s.error);
  const count = useVault((s) => s.variables.length);
  useEffect(() => void loadVault(), []);
  // A new vault has no passphrase yet: nothing to export, nothing to seal
  // an import with.
  const note = viewOnly ? t('vault.viewOnly') : error ? loadErrorText(error) : status?.setup ? t('vault.settings.setup') : '';
  const blocked: DisabledReason | undefined = viewOnly
    ? 'viewOnly'
    : error
      ? { text: loadErrorText(error) }
      : !status
        ? { text: t('ui.loading') }
        : status.setup
          ? { text: t('vault.settings.setup') }
          : undefined;
  const exportBlocked: DisabledReason | undefined = blocked ?? (count === 0 ? { text: t('vault.export.none') } : undefined);
  return (
    <>
      <BiometricsSettings viewOnly={viewOnly} />
      <h4 className="settings-group">{t('vault.settings.files')}</h4>
      <SettingItem
        data-vault-files=""
        title={t('vault.settings.transfer')}
        description={t('vault.settings.transferDesc')}
        control={
          <>
            <Tooltip disabledReason={blocked}>
              <button
                type="button"
                className="sm"
                data-action="import"
                {...disabledTriggerProps(blocked)}
                onClick={() => openVaultImport()}
              >
                <FileUp aria-hidden /> {t('vault.import.open')}
              </button>
            </Tooltip>
            <Tooltip disabledReason={exportBlocked}>
              <button
                type="button"
                className="sm"
                data-action="export"
                {...disabledTriggerProps(exportBlocked)}
                onClick={() => openVaultExport()}
              >
                <Download aria-hidden /> {t('vault.export.open')}
              </button>
            </Tooltip>
          </>
        }
      >
        {note && (
          <p className="settings-note" data-note>
            {note}
          </p>
        )}
      </SettingItem>
    </>
  );
}

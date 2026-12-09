// WorkspaceDialog extension section for linking Variable Vault presets to a
// new or existing workspace. Owns preset loading, verifyEachAllow passphrase
// confirmation, untouched-save safety, and post-save commit error reporting.
import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { Picker, type PickerItem } from '../../components/Picker';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import type { WorkspaceDialogSectionProps } from '../api';
import { errorText, loadVault, saveWorkspacePresets, useVault } from './api';
import { resolvePresetSummary, workspacePresetIds } from './presetsModel';
import './vault.css';

export function VaultWorkspaceSection({ m, workspaceId, viewOnly, onStateChange, onSubmit, onCancel }: WorkspaceDialogSectionProps) {
  const connected = useStore((s) => s.connected);
  const presets = useVault((s) => s.presets);
  const variables = useVault((s) => s.variables);
  const workspaceLinks = useVault((s) => s.workspaceLinks);
  const loaded = useVault((s) => s.loaded);
  const session = useVault((s) => s.session);
  const guard = useVault((s) => s.guard);

  const edit = workspaceId !== undefined;
  const initialPresets = useMemo(
    () => (workspaceId ? workspacePresetIds(m, workspaceId, workspaceLinks) : []),
    [m, workspaceId, workspaceLinks],
  );
  const initialPresetsKey = initialPresets.join('\n');

  const [pickedPresets, setPickedPresets] = useState<string[]>(initialPresets);
  const [presetsTouched, setPresetsTouched] = useState(false);
  const [passphrase, setPassphrase] = useState('');

  // Load vault state if opened before VaultApprovals completes its initial load
  // (e.g. detached windows or fresh startup).
  useEffect(() => {
    if (!loaded && connected) void loadVault();
  }, [loaded, connected]);

  // Sync linked presets when vault finishes lazy-loading after the dialog
  // opened, so saving an edited workspace before touching presets never wipes
  // existing workspace links.
  useEffect(() => {
    if (!presetsTouched) setPickedPresets(initialPresets);
  }, [loaded, initialPresetsKey, presetsTouched]);

  const showPresets = presets.length > 0 || initialPresets.length > 0;
  const canEditPresets = session && !viewOnly;
  const presetsChanged = pickedPresets.length !== initialPresets.length || pickedPresets.some((id, i) => id !== initialPresets[i]);
  const wideningPresets = pickedPresets.some((id) => !initialPresets.includes(id));
  const verifyEachAllow = !!guard?.verifyEachAllow;
  const needPassphrase = showPresets && canEditPresets && verifyEachAllow && wideningPresets;
  const valid = !(needPassphrase && !passphrase);
  const shouldCommit = showPresets && canEditPresets && (edit ? presetsTouched && presetsChanged : pickedPresets.length > 0);

  const presetItems: PickerItem[] = useMemo(() => {
    const items: PickerItem[] = presets.map((p) => {
      const summary = resolvePresetSummary(p, variables);
      return {
        value: p.id,
        label: p.name,
        description: t('vault.preset.varCount', { n: summary.resolved.length }),
        detail: p.description,
      };
    });
    const known = new Set(presets.map((p) => p.id));
    for (const id of pickedPresets) {
      if (!known.has(id)) items.push({ value: id, label: id });
    }
    return items;
  }, [presets, variables, pickedPresets]);

  useLayoutEffect(() => {
    const pickedSnapshot = [...pickedPresets];
    const passphraseSnapshot = needPassphrase && passphrase ? passphrase : undefined;
    onStateChange({
      valid,
      ...(shouldCommit
        ? {
            commit: async (targetM: string, targetWsId: string) => {
              try {
                await saveWorkspacePresets(targetM, targetWsId, pickedSnapshot, passphraseSnapshot);
              } catch (e) {
                useStore.getState().toast(t('vault.workspace.presetsSaveFailed', { error: errorText(e) }), undefined, undefined, 'warning');
              }
            },
          }
        : {}),
    });
  }, [onStateChange, valid, shouldCommit, pickedPresets, needPassphrase, passphrase]);

  if (!showPresets) return null;

  return (
    <div className="vault-workspace-presets">
      <span>{t('vault.workspace.presets')}</span>
      <Picker
        multiple
        disabled={!canEditPresets}
        aria-label={t('vault.workspace.presets')}
        label={t('vault.workspace.presets')}
        noneLabel={t('vault.workspace.presetsPick')}
        items={presetItems}
        value={pickedPresets}
        onChange={(next) => {
          setPresetsTouched(true);
          setPickedPresets(next);
        }}
      />
      {canEditPresets ? (
        <div className="muted small">{t('vault.workspace.presetsHint')}</div>
      ) : (
        <div className="muted small">
          {t('vault.workspace.presetsLocked')}{' '}
          {!viewOnly && (
            <button
              type="button"
              className="link"
              onClick={() => {
                useStore.getState().setPanel('vault');
                onCancel();
              }}
            >
              {t('vault.workspace.presetsOpen')}
            </button>
          )}
        </div>
      )}
      {needPassphrase && (
        <input
          className="input"
          type="password"
          autoComplete="off"
          data-field="workspace-preset-passphrase"
          placeholder={t('vault.fresh.passphrase')}
          aria-label={t('vault.fresh.passphrase')}
          value={passphrase}
          onChange={(e) => setPassphrase(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && onSubmit()}
        />
      )}
    </div>
  );
}

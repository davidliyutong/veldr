// @vitest-environment jsdom
//
// File Explorer's browser-local override for files.showHidden: setting
// files.hidden in this browser surfaces a local-override note on the
// SettingRow with a reset action that clears it.

import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { t } from '@host/i18n';
import { localOverridesChanged } from '@host/localOverrides';
import { SettingRow } from '@host/settingRow';
import { useSettings, type SettingDef } from '@host/settings';
import { loadPref, savePref } from '@host/windowState';
import { DisposableStore } from '../../../../renderer/src/plugin-host/platform';
import { registerExplorerOverrides } from '../overrides';

const ui = withTestRoot();

afterEach(async () => {
  await ui.unmount();
  savePref('files.hidden', null);
});

describe('file explorer local setting overrides', () => {
  it('surfaces files.hidden override on the files.showHidden row with a way back', async () => {
    const d: SettingDef = { key: 'files.showHidden', type: 'bool', default: false, scope: 'app', section: 'files', order: 10, owner: 'ui' };
    useSettings.setState({
      loaded: true,
      defs: [d],
      sections: [{ id: 'files', order: 61, domain: 'plugins', plugin: 'files' }],
      values: {},
      problems: [],
    });
    const overrides = new DisposableStore();
    registerExplorerOverrides({ onDeactivate: (fn) => overrides.addFn(fn) });
    onTestFinished(() => overrides.dispose());

    await ui.renderAsync(createElement(SettingRow, { d, state: useSettings.getState().values[d.key], problems: [] }));
    expect(ui.host.querySelector('[data-local-override]')).toBeNull();
    savePref('files.hidden', true);
    await act(async () => localOverridesChanged());
    const note = ui.host.querySelector('[data-local-override]')!;
    expect(note.textContent).toContain(t('settings.localOverride', { value: t('settings.on') }));
    await act(async () => note.querySelector<HTMLButtonElement>('button')!.click());
    expect(loadPref('files.hidden', 'unset')).toBeNull();
    expect(ui.host.querySelector('[data-local-override]')).toBeNull();
  });
});

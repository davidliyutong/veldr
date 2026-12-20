// @vitest-environment jsdom
//
// Settings › Plugins (components/settings/PluginsPage.tsx): each plugin is a
// settings row, its name and what it does on the left, the button to its
// page (the kit's IconButton, named and hinted by the plugin) and its switch
// at the end.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { Box } from 'lucide-react';

import { PluginsPage } from '../../components/settings/PluginsPage';
import { t } from '../../i18n';
import { allPlugins, definePlugins } from '../../plugin-host/registry';
import type { PluginDef } from '../../plugin-host/api';
import { useSettings } from '../../core/settings';
import { useTerms } from '../../state/terms';
import { closeDialog, useDialog } from '@workspace/ui/dialogState';
import { fakeSettingsApi } from '../fakeSettings';

const demo: PluginDef = {
  id: 'demo',
  title: 'plugins.transfers.title',
  description: 'usage.description',
  icon: Box,
  settings: { section: 'demo' },
};

describe('the Plugins page', () => {
  const ui = withTestRoot();
  const saved = [...allPlugins()];

  beforeEach(() => {
    definePlugins([demo]);
    useSettings.setState({
      loaded: true,
      defs: [
        { key: 'plugins.demo.enabled', type: 'bool', default: true, scope: 'app', section: 'plugins', order: 1 },
        { key: 'demo.thing', type: 'bool', default: true, scope: 'app', section: 'demo', order: 1 },
      ],
      sections: [{ id: 'demo', order: 70, plugin: 'demo' }],
      values: { 'plugins.demo.enabled': { value: true, source: 'default' } },
      problems: [],
    } as never);
  });

  afterEach(async () => {
    await ui.unmount();
    definePlugins(saved);
  });

  it('draws a plugin as a settings row with its page’s button and its switch at the end', async () => {
    const opened: string[] = [];
    await ui.renderAsync(createElement(PluginsPage, { onOpen: (page: string) => void opened.push(page) }));
    const row = ui.host.querySelector<HTMLElement>('[data-plugins-page] .setting[data-plugin="demo"]')!;
    expect(row.querySelector('.setting-title')?.textContent).toBe(t('plugins.transfers.title'));
    expect(row.querySelector('.setting-desc')?.textContent).toContain(t('usage.description'));
    const end = row.querySelector('.setting-end')!;
    const gear = end.querySelector<HTMLButtonElement>('[data-plugin-settings]')!;
    expect(gear.classList.contains('ui-icon-button')).toBe(true);
    expect(gear.getAttribute('title')).toBeNull();
    expect(gear.getAttribute('aria-label')).toBe(t('plugins.page.settings', { plugin: t('plugins.transfers.title') }));
    expect(end.querySelector('[role="switch"]')).not.toBeNull();
    await act(async () => gear.click());
    expect(opened).toEqual(['demo']);
  });

  it('does not apply an old confirmation to a replacement pane or count independently enabled machines', async () => {
    const writes = fakeSettingsApi();
    const prior = useTerms.getState();
    const layout = (id: string) => {
      const root = { view: { id, plugin: demo.id, kind: 'demo' } };
      const ws = { id: 'one', name: 'One', cwd: '/', selected: 0, tabs: [{ id, root, focused: 'view:' + id }] };
      return { terminals: {}, layout: { version: 2 as const, selected: 0, workspaces: [ws] } };
    };
    try {
      useSettings.setState({ values: { 'plugins.demo.enabled': { value: true, source: 'global', machines: { other: true } } } });
      useTerms.setState({ machines: { here: layout('a'), other: layout('b') } });
      await ui.renderAsync(createElement(PluginsPage));
      await act(async () => ui.host.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
      const req = useDialog.getState().current;
      if (req?.kind !== 'confirm') throw Error('expected pane confirmation');
      expect(req.message).toBe(t('plugins.page.disableBody', { n: 1, plugin: t(demo.title) }));
      useTerms.setState({ machines: { here: layout('replacement'), other: layout('b') } });
      await act(async () => {
        closeDialog(req);
        req.resolve(true);
      });
      expect(writes).toEqual([]);
      expect(ui.host.textContent).toContain(t('settings.error.conflict'));
    } finally {
      useTerms.setState(prior);
      vi.unstubAllGlobals();
    }
  });
});

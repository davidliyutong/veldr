// @vitest-environment jsdom
//
// Settings › Plugins (components/settings/PluginsPage.tsx): each plugin is a
// settings row, its name and what it does on the left, the button to its
// page (the kit's IconButton, named and hinted by the plugin) and its switch
// at the end; in view only the switch says why it cannot change.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Box } from 'lucide-react';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, api: () => Promise.resolve({}), retry: () => {} } }));

import { PluginsPage } from '../components/settings/PluginsPage';
import { t } from '../i18n';
import { allPlugins, definePlugins } from '../plugins/registry';
import type { PluginDef } from '../plugins/api';
import { useSettings } from '../settings';
import { hoverText } from './hoverText';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const demo: PluginDef = {
  id: 'demo',
  title: 'plugins.transfers.title',
  description: 'usage.description',
  icon: Box,
  settings: { section: 'demo' },
};

describe('the Plugins page', () => {
  let host: HTMLElement;
  let root: Root;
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
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    definePlugins(saved);
  });

  it('draws a plugin as a settings row with its page’s button and its switch at the end', async () => {
    const opened: string[] = [];
    await act(async () => root.render(createElement(PluginsPage, { viewOnly: false, onOpen: (page: string) => void opened.push(page) })));
    const row = host.querySelector<HTMLElement>('[data-plugins-page] .setting[data-plugin="demo"]')!;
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

  it('says in view only why a plugin cannot be turned off', async () => {
    await act(async () => root.render(createElement(PluginsPage, { viewOnly: true })));
    const sw = host.querySelector<HTMLButtonElement>('[data-plugin="demo"] [role="switch"]')!;
    expect(sw.getAttribute('aria-disabled')).toBe('true');
    await act(async () => sw.click());
    expect(useSettings.getState().values['plugins.demo.enabled']?.value).toBe(true);
    expect(hoverText(sw)).toContain(t('ui.disabled.viewOnly'));
  });
});

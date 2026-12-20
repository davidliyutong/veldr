// @vitest-environment jsdom
//
// The plugin framework's guards: a plugin that fails while drawing (its
// pane, its panel, its status item) shows that in its place with Try
// Again, and the rest of the page goes on; the Plugins page's switch of a
// setting machines can have of their own (program windows); Monaco's
// editors already open follow later font changes.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { Files } from 'lucide-react';

import { useStore } from '../../state/store';
import { useSettings, type SettingDef } from '../../core/settings';
import { usePrefs } from '../../core/prefs';
import { definePlugins } from '../../plugin-host/registry';
import { RightBar } from '../../components/RightBar';
import { PluginPane } from '../../components/PluginPane';
import { PluginBoundary } from '../../plugin-host/PluginBoundary';
import { PluginsPage } from '../../components/settings/PluginsPage';
import { applyFont, followFont } from '../../editor/monaco';
import { t } from '../../i18n';
import { fakeHubPlugins, fakeSettingsApi } from '../fakeSettings';
import { silenceConsole } from '../consoleGuard';
import type { PluginDef } from '../../plugin-host/api';
import { appPlugins } from '../../app/plugins';

/** Whether the broken plugin's parts throw. */
let broken = true;
const Broken = () => {
  if (broken) throw new Error('kaput');
  return createElement('div', { className: 'fine' }, 'fine');
};
const flaky: PluginDef = {
  id: 'flaky',
  title: 'plugins.gui.title',
  icon: Files,
  panels: [{ id: 'flaky', title: 'plugins.gui.title', icon: Files, component: Broken }],
  paneViews: { thing: { icon: Files, title: () => 'thing', component: Broken } },
};

describe('the plugin framework', () => {
  const ui = withTestRoot();
  const render = async (el: ReturnType<typeof createElement>) => {
    await ui.renderAsync(el);
  };
  const button = (label: string) => [...ui.host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes(label));

  beforeEach(() => {
    fakeSettingsApi();
    broken = true;
    useSettings.setState({ values: {}, defs: [] });
    useStore.getState().setPanel(undefined);
  });
  afterEach(() => {
    ui.unmount();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("keeps a plugin's failing pane to itself, with Try Again", async () => {
    silenceConsole('error');
    definePlugins([flaky]);
    await render(
      createElement('div', null, [
        createElement('span', { key: 'other', className: 'other' }, 'other'),
        createElement(PluginPane, { key: 'p', m: 'm', pane: 'view:x', view: { id: 'x', plugin: 'flaky', kind: 'thing' }, focused: false }),
      ]),
    );
    expect(ui.host.querySelector('.other')).not.toBeNull();
    expect(ui.host.querySelector('.plugin-error')?.textContent).toContain(
      t('plugins.crashed', { plugin: t('plugins.gui.title'), error: 'kaput' }),
    );
    broken = false;
    await act(async () => button(t('plugins.retry'))!.click());
    expect(ui.host.querySelector('.fine')).not.toBeNull();
    expect(ui.host.querySelector('.plugin-error')).toBeNull();
  });

  it("keeps a plugin's failing panel to the panel", async () => {
    silenceConsole('error');
    definePlugins([flaky]);
    useStore.getState().setPanel('flaky');
    await render(createElement(RightBar));
    expect(ui.host.querySelector('.panel .plugin-error')).not.toBeNull();
    expect(ui.host.querySelector('.rail-button')).not.toBeNull();
  });

  it('keeps a disabled machine pane in place without mounting the active sibling’s body', async () => {
    broken = false;
    definePlugins([flaky]);
    useSettings.setState({ values: { 'plugins.flaky.enabled': { value: false, source: 'global', machines: { gpu: true } } } });
    const show = (m: string) =>
      render(createElement(PluginPane, { m, pane: 'view:x', view: { id: 'x', plugin: 'flaky', kind: 'thing' }, focused: false }));
    await show('gpu');
    expect(ui.host.querySelector('.fine')).not.toBeNull();
    await show('other');
    expect(ui.host.querySelector('.fine')).toBeNull();
    expect(ui.host.querySelector('.plugin-pane-off')).not.toBeNull();
    await show('gpu');
    expect(ui.host.querySelector('.fine')).not.toBeNull();
  });

  it('shows a failing status item as a small button that tries again', async () => {
    silenceConsole('error');
    await render(createElement(PluginBoundary, { plugin: 'Flaky', compact: true, children: createElement(Broken) }));
    const b = ui.host.querySelector<HTMLButtonElement>('.plugin-error-item')!;
    expect(b.getAttribute('aria-label')).toContain('kaput');
    broken = false;
    await act(async () => b.click());
    expect(ui.host.querySelector('.fine')).not.toBeNull();
  });

  it('says once in a toast that a plugin’s small items failed, its Try Again trying them all', async () => {
    silenceConsole('error');
    useStore.setState({ toasts: [] });
    const item = () =>
      createElement(PluginBoundary, { plugin: 'Toasty', pluginId: 'toasty', compact: true, children: createElement(Broken) });
    broken = true;
    await render(createElement('div', null, item(), item()));
    expect(ui.host.querySelectorAll('.plugin-error-item')).toHaveLength(2);
    const toasts = useStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatchObject({ kind: 'error', msg: t('plugins.crashedShort', { plugin: 'Toasty', error: 'kaput' }) });
    broken = false;
    await act(async () => toasts[0].action!.run());
    expect(ui.host.querySelectorAll('.plugin-error-item')).toHaveLength(0);
    expect(ui.host.querySelectorAll('.fine')).toHaveLength(2);
    useStore.setState({ toasts: [] });
  });

  it('switches program windows for every machine without a value of its own, and says so', async () => {
    fakeHubPlugins();
    definePlugins(appPlugins.filter((plugin) => plugin.id === 'gui' || plugin.id === 'files'));
    const def = { key: 'gui.enabled', type: 'bool', default: true, scope: 'remote-machine', section: 'gui', order: 10 } as SettingDef;
    useSettings.setState({
      defs: [def],
      values: { 'gui.enabled': { value: false, source: 'global', machines: { gpu: true } } },
    });
    await render(createElement(PluginsPage));
    const row = ui.host.querySelector('[data-plugin="gui"]')!;
    const box = row.querySelector<HTMLButtonElement>('[role="switch"]')!;
    // The User value, though one machine has program windows on.
    expect(box.getAttribute('aria-checked')).toBe('false');
    expect(row.textContent).toContain(t('plugins.page.perMachine'));
    expect(ui.host.querySelector('[data-plugin="files"]')?.textContent).not.toContain(t('plugins.page.perMachine'));
    await act(async () => box.click());
    await vi.waitFor(() => expect(useSettings.getState().values['gui.enabled']?.value).toBe(true));
  });

  it('gives editors already open the new font', () => {
    const calls: Array<Record<string, unknown>> = [];
    let disposed: (() => void) | undefined;
    const ed = { updateOptions: (o: Record<string, unknown>) => calls.push(o), onDidDispose: (l: () => void) => (disposed = l) };
    followFont(ed);
    const prefs = usePrefs.getState().prefs;
    usePrefs.setState({
      prefs: { ...prefs, termFontSize: prefs.termFontSize + 3, termFontFamily: 'Iosevka', termCjkFontFamily: 'LXGW WenKai' },
    });
    const remeasure = vi.fn();
    applyFont(remeasure);
    expect(calls.at(-1)).toMatchObject({ fontSize: prefs.termFontSize + 3 });
    expect(String(calls.at(-1)?.fontFamily)).toMatch(/^Iosevka, /);
    expect(String(calls.at(-1)?.fontFamily)).toContain('"LXGW WenKai"');
    expect(remeasure).toHaveBeenCalledTimes(1);
    // Unchanged: nothing to do; disposed: no longer followed.
    applyFont(remeasure);
    expect(remeasure).toHaveBeenCalledTimes(1);
    disposed!();
    usePrefs.setState({ prefs });
    applyFont();
    expect(calls.length).toBe(1);
  });
});

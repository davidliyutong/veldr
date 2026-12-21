// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Files, GitBranch } from 'lucide-react';
import { useSettings } from '@host/settings';
import { useStore } from '../../../../renderer/src/state/store';
import { definePlugins } from '../../../../renderer/src/plugin-host/registry';
import type { PluginDef } from '../../../../renderer/src/plugin-host/api';
import { withPlugins } from '@test/plugins';
import { fakeSettingsApi } from '@test/settings';
import { watchInspectionPanels, watchInspectionPlugins } from '../inspectionState';

const files: PluginDef = {
  id: 'files',
  title: 'plugins.gui.title',
  icon: Files,
  panels: [{ id: 'files', title: 'plugins.gui.title', icon: Files, component: () => createElement('div') }],
};
const git: PluginDef = {
  id: 'git',
  title: 'plugins.transfers.title',
  icon: GitBranch,
  panels: [{ id: 'git', title: 'plugins.transfers.title', icon: GitBranch, component: () => createElement('div') }],
};

const setValue = (key: string, value: boolean) =>
  useSettings.setState((s) => ({ values: { ...s.values, [key]: { value, source: 'global' } } }));

describe('inspectionState watchers', () => {
  withPlugins([files, git]);

  beforeEach(() => {
    fakeSettingsApi();
    useSettings.setState({ loaded: true, values: {} });
    useStore.getState().setPanel(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('invalidates on plugin catalog replacement, switch changes, and detaches cleanly', () => {
    const settings = useSettings.getState();
    useSettings.setState({ loaded: true, values: { 'plugins.git.enabled': { value: false, source: 'global', machines: { gpu: true } } } });
    const invalidate = vi.fn();
    const off = watchInspectionPlugins('gpu', invalidate);
    try {
      definePlugins([files, git]);
      expect(invalidate).toHaveBeenCalledTimes(1);

      setValue('plugins.git.enabled', false);
      expect(invalidate).toHaveBeenCalledTimes(2);
    } finally {
      off();
    }
    setValue('plugins.files.enabled', false);
    expect(invalidate).toHaveBeenCalledTimes(2);
    useSettings.setState(settings, true);
  });

  it('retires inspection targets on a panel round trip and detaches the watcher', () => {
    const invalidated = vi.fn();
    const off = watchInspectionPanels('a', invalidated);
    try {
      useStore.setState({ panel: 'files' });
      useStore.setState({ panel: undefined });
      expect(invalidated).toHaveBeenCalledTimes(2);
      const override = (machine: string) =>
        useSettings.setState({ values: { 'plugins.git.enabled': { value: true, source: 'global', machines: { [machine]: false } } } });
      override('b');
      expect(invalidated).toHaveBeenCalledTimes(2);
      override('a');
      override('b');
      expect(invalidated).toHaveBeenCalledTimes(4);
    } finally {
      off();
    }
    useStore.setState({ panel: 'git' });
    setValue('plugins.git.enabled', false);
    expect(invalidated).toHaveBeenCalledTimes(4);
  });
});

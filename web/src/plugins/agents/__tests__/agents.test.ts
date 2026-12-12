// The agents plugin on the page (plugins/agents): its switch, which turns
// the machines' session detection on and off (the hub's side), two buttons
// in terminals' headers (the preview's toggle; Continue in Chat,
// chatImport.test.tsx), one command (Switch Agent Preview Layout,
// terminalPreview.test.tsx), no new-tab items.

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import registry from '../../../../../spec/generated/registry.json';
import { PREVIEW_CYCLE_COMMAND } from '../../../components/terminalPreview/cycle';
import { withPlugins } from '../../../__tests__/fixtures';
import { agentsPlugin } from '..';
import { enableSetting, newTabGroups, pluginOn } from '../../registry';
import { useSettings } from '../../../settings';

withPlugins([agentsPlugin]);

afterEach(() => {
  useSettings.setState({ values: {} });
});

describe('the agents plugin', () => {
  it('is its switch, on by default', () => {
    expect(agentsPlugin.id).toBe('agents');
    expect(enableSetting(agentsPlugin)).toBe('plugins.agents.enabled');
    useSettings.setState({ values: {} });
    expect(pluginOn(agentsPlugin)).toBe(true);
    useSettings.setState({ values: { 'plugins.agents.enabled': { value: false, source: 'global' } } as never });
    expect(pluginOn(agentsPlugin)).toBe(false);
  });

  it('adds one command, no new-tab items, and two header buttons (preview toggle and continue in chat)', () => {
    const { commands, newTabItems, headerActions, panels, paneViews, statusItems } = agentsPlugin;
    expect({ newTabItems, panels, paneViews, statusItems }).toEqual({});
    expect(headerActions).toHaveLength(2);
    // Switch Agent Preview Layout, declared by the hub as every command is.
    expect(Object.keys(commands ?? {})).toEqual([PREVIEW_CYCLE_COMMAND]);
    expect(registry.commands.filter((c) => c.id.startsWith('agents.'))).toEqual([
      { id: PREVIEW_CYCLE_COMMAND, section: 'pane', when: 'terminal' },
    ]);
    expect(newTabGroups('a')).toEqual([]);
  });
});

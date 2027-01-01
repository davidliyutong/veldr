// @vitest-environment jsdom
//
// The buttons plugins add to a terminal pane's header (PaneHeader.tsx
// terminalHeaderItems): none without a plugin that is on and has some,
// each plugin's an item of the header's toolbar in its error boundary
// otherwise, given the pane's machine, terminal and leaf; a press on one
// leaves the keyboard where it is.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { Bot } from 'lucide-react';

import { useSettings } from '../../core/settings';
import { PaneHeader } from '../../components/PaneHeader';
import { definePlugins } from '../../plugin-host/registry';
import type { PluginDef, TerminalHeaderProps } from '../../plugin-host/api';
import { fakeSettingsApi } from '../fakeSettings';

let broken = false;
const Button = ({ m, terminal, leaf }: TerminalHeaderProps) => {
  if (broken) throw new Error('kaput');
  return createElement('button', { className: 'header-button', 'data-for': `${m}/${terminal}/${leaf.terminal}` }, terminal);
};
const withButtons: PluginDef = { id: 'buttons', title: 'agents.title', icon: Bot, headerActions: [Button] };
const plain: PluginDef = { id: 'plain', title: 'settings.section.history', icon: Bot };

describe('terminal header actions', () => {
  const ui = withTestRoot();

  beforeEach(() => {
    fakeSettingsApi();
    useSettings.setState({ values: {} });
    broken = false;
  });
  afterEach(() => {
    ui.unmount();
    vi.restoreAllMocks();
  });

  const draw = () =>
    ui.render(createElement(PaneHeader, { m: 'a', pane: 't1', leaf: { terminal: 't1' }, ws: 'w', focused: true, zoomed: false }));
  const buttons = () => ui.host.querySelectorAll('.pane-plugin-buttons');

  it('draw none while no plugin that is on has any', async () => {
    await act(async () => definePlugins([plain]));
    await draw();
    expect(buttons()).toHaveLength(0);
    await act(async () => {
      definePlugins([plain, withButtons]);
      useSettings.setState({ values: { 'plugins.buttons.enabled': { value: false, source: 'global' } } });
    });
    await draw();
    expect(buttons()).toHaveLength(0);
    // The pane's own are there all the same.
    expect(ui.host.querySelector('.pane-actions')).not.toBeNull();
  });

  it('draw each plugin’s buttons for the pane in its toolbar, a press leaving the keyboard where it is', async () => {
    definePlugins([plain, withButtons]);
    await draw();
    const button = ui.host.querySelector<HTMLElement>('.pane-actions .pane-plugin-buttons .header-button')!;
    expect(button.getAttribute('data-for')).toBe('a/t1/t1');
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    button.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    // One stop of Tab, the header's: its buttons are reached with the arrows.
    expect(button.tabIndex).toBe(-1);
  });

  it('show a plugin’s buttons that fail in their place, the rest of the page going on', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const other: PluginDef = {
      id: 'other',
      title: 'settings.section.history',
      icon: Bot,
      headerActions: [() => createElement('button', { className: 'fine' })],
    };
    definePlugins([withButtons, other]);
    broken = true;
    await draw();
    expect(ui.host.querySelector('.pane-plugin-buttons .plugin-error-item')).not.toBeNull();
    expect(ui.host.querySelector('.pane-plugin-buttons .fine')).not.toBeNull();
  });
});

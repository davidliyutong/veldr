// @vitest-environment jsdom
// Desktop PanelPaneHeader/PanelPaneBody integration with @workspace/ui PanelActions.
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { PanelActions } from '@workspace/ui';
import { PanelPaneBody, PanelPaneHeader } from '../../plugin-host/panelHeader';

const ui = withTestRoot();
const q = (sel: string) => ui.host.querySelector<HTMLElement>(sel)!;

describe('desktop panel pane header', () => {
  it("puts a panel's body actions in its pane header", () => {
    const Icon = () => createElement('svg');
    const Declared = () => createElement('button', { 'aria-label': 'New' });
    ui.render(
      createElement(
        'div',
        null,
        createElement(
          'div',
          { className: 'pane-header' },
          createElement(PanelPaneHeader, { pane: 'view:1', icon: Icon, title: 'Files', actions: Declared }),
        ),
        createElement(
          PanelPaneBody,
          { pane: 'view:1', id: 'files' },
          createElement(PanelActions, null, createElement('button', { 'aria-label': 'Collapse' })),
        ),
      ),
    );
    const head = q('.pane-header');
    expect(head.querySelector('.ui-panel-header-title')!.textContent).toBe('Files');
    expect([...head.querySelectorAll('.ui-action-custom button')].map((b) => b.getAttribute('aria-label'))).toEqual(['New', 'Collapse']);
    expect(q('.panel-pane[data-panel=files]').querySelector('button')).toBeNull();
  });
});

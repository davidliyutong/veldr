import { createElement } from 'react';
import { afterEach } from 'vitest';
import { useMenu } from '@workspace/ui/contextMenu';
import { withTestRoot } from '@test/teardown';
import { TransfersStatusItem } from '../Status';
import { hideTransfers } from '../rows';
import { startTransferTasks } from '../tasks';

/** Uploads and downloads share the same task registry and status item. */
export function withTransferPanel() {
  let stop: (() => void) | undefined;
  afterEach(() => {
    if (!stop) return;
    stop();
    hideTransfers();
    stop = undefined;
    useMenu.setState({ menu: undefined });
  });
  const ui = withTestRoot();
  const mount = async () => {
    hideTransfers();
    stop = startTransferTasks();
    await ui.renderAsync(createElement(TransfersStatusItem));
  };
  return {
    mount,
    item: () => ui.host.querySelector<HTMLButtonElement>('[data-transfers-status]'),
    popover: () => document.body.querySelector<HTMLElement>('.transfers-popover'),
    tasks: () => [...document.body.querySelectorAll<HTMLElement>('.transfers-popover .ui-task')],
  };
}

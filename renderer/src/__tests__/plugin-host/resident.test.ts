// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { registerCorePage, reserveSettingsPages } from '../../plugin-host/settingsCatalog';
import { mountResidents } from '../../plugin-host/platform/resident';
import { pluginMessage, registerCoreMessages } from '../../plugin-host/registry';

it('keeps the running window through a failed resident replacement without reviving a retired owner', () => {
  const receive = vi.fn();
  const next = vi.fn();
  const current = mountResidents((plan) => registerCoreMessages(plan, 'sample', receive));
  const send = () => pluginMessage('sample', '', {});
  const replace = (retire: boolean) =>
    mountResidents((plan) => {
      registerCoreMessages(plan, 'sample', next);
      send();
      plan.publish(() => {
        if (retire) current();
        throw new Error('publication failed');
      });
    });
  try {
    expect(() => replace(false)).toThrow('publication failed');
    send();
    expect(receive).toHaveBeenCalledTimes(2);
    expect(() => replace(true)).toThrow('publication failed');
    send();
    expect(receive).toHaveBeenCalledTimes(3);
    expect(next).not.toHaveBeenCalled();
  } finally {
    current();
  }
});

it('rejects ambiguous window routes before starting resources or exposing a partial replacement', () => {
  const start = vi.fn(() => () => {});
  const page = { id: 'local', aliases: ['old'], order: 1, label: () => 'Local', component: () => null };
  const previous = vi.fn();
  const release = mountResidents((plan) => registerCoreMessages(plan, 'sample', previous));
  try {
    expect(() =>
      mountResidents((plan) => {
        plan.subscribe(start);
        registerCoreMessages(plan, 'sample', vi.fn());
        registerCorePage(plan, page);
        reserveSettingsPages(plan, [{ settings: { section: 'old' } }]);
      }),
    ).toThrow('duplicate settings page: old');
    expect(() =>
      mountResidents((plan) => {
        registerCoreMessages(plan, 'sample', previous);
        registerCoreMessages(plan, 'sample', previous);
      }),
    ).toThrow('duplicate message handler: sample');
    expect(start).not.toHaveBeenCalled();
    pluginMessage('sample', '', {});
    expect(previous).toHaveBeenCalledOnce();
  } finally {
    release();
  }
});

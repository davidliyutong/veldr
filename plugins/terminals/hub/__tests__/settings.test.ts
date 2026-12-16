import { describe, expect, test } from 'bun:test';
import { Settings } from '../../../../backend/kernel/config/settings/index.ts';
import { UI } from '../../../../backend/kernel/config/ui/index.ts';
import { settings as machinesSettings } from '../../../machines/hub/settings.ts';
import { SSH_ENV, TERMINAL_CORE, TERMINAL_CORES, settings } from '../settings.ts';

describe('terminals settings', () => {
  test('declares terminal.sshEnv and machines.terminalCore with expected defaults, scopes, and backend ownership', () => {
    const s = new Settings('', { modules: [settings] });
    expect(s.bool(SSH_ENV, 'gpu')).toBe(true);
    expect(s.string(TERMINAL_CORE, 'gpu')).toBe('auto');

    const sshDef = s.defs().find((d) => d.key === SSH_ENV);
    expect(sshDef).toMatchObject({
      owner: 'backend',
      scope: 'remote-machine',
      section: 'terminal',
      group: 'behavior',
      order: 105,
      default: true,
    });

    const coreDef = s.defs().find((d) => d.key === TERMINAL_CORE);
    expect(coreDef).toMatchObject({
      owner: 'backend',
      scope: 'machine',
      section: 'machines',
      order: 60,
      default: 'auto',
      enum: [...TERMINAL_CORES],
      effect: 'coreStart',
      advanced: true,
    });
  });

  test('validates terminalCore values and merges cleanly with UI and machines sections', () => {
    const s = new Settings('', { modules: [UI, machinesSettings, settings] });
    expect(s.bool(SSH_ENV, 'gpu')).toBe(true);
    expect(s.string(TERMINAL_CORE, 'gpu')).toBe('auto');

    s.set(TERMINAL_CORE, 'gpu', 'internal');
    expect(s.string(TERMINAL_CORE, 'gpu')).toBe('internal');
    s.set(TERMINAL_CORE, 'gpu', 'herdr-core');
    expect(s.string(TERMINAL_CORE, 'gpu')).toBe('internal');
    expect(() => s.set(TERMINAL_CORE, 'gpu', 'invalid')).toThrow();

    s.set(SSH_ENV, 'gpu', false);
    expect(s.bool(SSH_ENV, 'gpu')).toBe(false);
  });
});

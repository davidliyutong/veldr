import { expect, test } from 'vitest';
import registry from '../../../spec/generated/session.json';
import { hasMessage } from '@workspace/session-i18n';

test('the phone ships agent metadata and terminal defaults without desktop contributions', () => {
  expect(Object.keys(registry).sort()).toEqual(['agents', 'settings']);
  expect(registry.agents.length).toBeGreaterThan(0);
  expect(registry.settings['terminal.cursorStyle']).toBeDefined();
  expect(Object.keys(registry.settings).every((k) => k.startsWith('terminal.'))).toBe(true);
  expect(hasMessage('ui.justNow')).toBe(true);
  expect(hasMessage('inspection.offer')).toBe(false);
  expect(hasMessage('settings.title')).toBe(false);
  expect(hasMessage('term.exitedCode')).toBe(true);
  expect(hasMessage('command.view.panel.statistics')).toBe(false);
});

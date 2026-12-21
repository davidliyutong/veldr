import { expect, test } from 'vitest';
import registry from '../../../spec/generated/session.json';
import { hasMessage } from '@workspace/session-i18n';
import { cloudAccountErrorsEn, cloudAccountErrorsZhCN, type CloudAccountErrorCode } from '@workspace/ui/cloudErrors';
import { kitEn } from '@workspace/ui/kit.en';
import { kitZhCN } from '@workspace/ui/kit.zh-CN';
import { en } from '../i18n/en.ts';
import { translate } from '../i18n/index.ts';
import { zhCN } from '../i18n/zh-CN.ts';

const vars = (s: string) =>
  [...s.matchAll(/\{(\w+)\}/g)]
    .map((m) => m[1])
    .sort()
    .join(',');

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

test('mobile i18n keeps en and zh-CN parity and delegates shared kit keys', () => {
  const enKeys = Object.keys(en).sort();
  expect(Object.keys(zhCN).sort()).toEqual(enKeys);
  for (const key of enKeys as (keyof typeof en)[]) {
    expect(en[key].trim().length, key).toBeGreaterThan(0);
    expect(zhCN[key].trim().length, key).toBeGreaterThan(0);
    expect(vars(zhCN[key]), key).toBe(vars(en[key]));
    expect(Object.hasOwn(kitEn, key), `duplicate kit key in mobile i18n: ${key}`).toBe(false);
  }
  expect(translate('en', 'ui.colorTheme.teal')).toBe(kitEn['ui.colorTheme.teal']);
  expect(translate('zh-CN', 'ui.colorTheme.teal')).toBe(kitZhCN['ui.colorTheme.teal']);
  expect(translate('zh-CN', 'dialog.cancel')).toBe(kitZhCN['dialog.cancel']);

  for (const code of Object.keys(cloudAccountErrorsEn) as CloudAccountErrorCode[]) {
    const key = `error.${code}` as const;
    expect(Object.hasOwn(en, key), `duplicate cloud account error in mobile en: ${key}`).toBe(false);
    expect(Object.hasOwn(zhCN, key), `duplicate cloud account error in mobile zh-CN: ${key}`).toBe(false);
    expect(translate('en', key)).toBe(cloudAccountErrorsEn[code]);
    expect(translate('zh-CN', key)).toBe(cloudAccountErrorsZhCN[code]);
  }
});

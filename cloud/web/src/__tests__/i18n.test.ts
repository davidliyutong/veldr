import { describe, expect, it } from 'vitest';
import { cloudAccountErrorsEn, cloudAccountErrorsZhCN, type CloudAccountErrorCode } from '@workspace/ui/cloudErrors';
import { kitEn } from '@workspace/ui/kit.en';
import { kitZhCN } from '@workspace/ui/kit.zh-CN';
import { ApiError } from '../api/client.ts';
import { APP_NAME, APP_SLUG } from '../brand.ts';
import { en, type PortalMessageKey } from '../i18n/en.ts';
import { formatErrorMessage, translate, translateErrorCode } from '../i18n/index.tsx';
import { zhCN } from '../i18n/zh-CN.ts';
import { resolveSafeRedirect } from '../pages/Login.tsx';

function placeholders(str: string): string[] {
  return Array.from(str.matchAll(/\{([a-zA-Z0-9_]+)\}/g), (m) => m[1]).sort();
}

const sourceModules = import.meta.glob<string>(['../**/*.ts', '../**/*.tsx', '!../brand.ts', '!../__tests__/**'], {
  query: '?raw',
  import: 'default',
  eager: true,
});

describe('i18n parity and brand hygiene', () => {
  it('has identical keys, non-empty strings, and matching placeholders between en and zh-CN', () => {
    const enKeys = Object.keys(en).sort();
    const zhKeys = Object.keys(zhCN).sort();
    expect(zhKeys).toEqual(enKeys);

    for (const key of enKeys as PortalMessageKey[]) {
      expect(en[key].trim().length, `empty en key: ${key}`).toBeGreaterThan(0);
      expect(zhCN[key].trim().length, `empty zh-CN key: ${key}`).toBeGreaterThan(0);
      expect(placeholders(zhCN[key]), `placeholder mismatch for ${key}`).toEqual(placeholders(en[key]));
      expect(Object.hasOwn(kitEn, key), `duplicate kit key in portal i18n: ${key}`).toBe(false);
    }
    expect(translate('en', 'ui.language')).toBe(kitEn['ui.language']);
    expect(translate('zh-CN', 'ui.language')).toBe(kitZhCN['ui.language']);
    expect(translate('zh-CN', 'dialog.cancel')).toBe(kitZhCN['dialog.cancel']);

    for (const code of Object.keys(cloudAccountErrorsEn) as CloudAccountErrorCode[]) {
      const key = `err.${code}` as const;
      expect(Object.hasOwn(en, key), `duplicate cloud account error in portal en: ${key}`).toBe(false);
      expect(Object.hasOwn(zhCN, key), `duplicate cloud account error in portal zh-CN: ${key}`).toBe(false);
      expect(translate('en', key)).toBe(cloudAccountErrorsEn[code]);
      expect(translate('zh-CN', key)).toBe(cloudAccountErrorsZhCN[code]);
      expect(translateErrorCode('en', code)).toBe(cloudAccountErrorsEn[code]);
      expect(translateErrorCode('zh-CN', code)).toBe(cloudAccountErrorsZhCN[code]);
    }
  });

  it('localizes the errors returned to the login page when SSO account linking or registration fails', () => {
    for (const code of ['registration_disabled', 'email_link_disabled', 'oidc_account_conflict']) {
      expect(translateErrorCode('en', code)).not.toBe(code);
      expect(translateErrorCode('zh-CN', code)).not.toBe(code);
    }
  });

  it('formats API errors in both languages', () => {
    expect(translate('en', 'setup.title', { name: 'Demo Cloud' })).toBe('Set up Demo Cloud');
    expect(translate('zh-CN', 'setup.title', { name: 'Demo Cloud' })).toBe('初始化 Demo Cloud');

    expect(formatErrorMessage('en', new ApiError(401, 'invalid_credentials', 'bad'))).toBe('Wrong username or password.');
    expect(formatErrorMessage('zh-CN', new ApiError(401, 'invalid_credentials', 'bad'))).toBe('用户名或密码错误。');
    expect(formatErrorMessage('en', new ApiError(400, 'custom_backend_code', 'Custom fallback text'))).toBe('Custom fallback text');
  });

  it('contains zero hardcoded product name/slug outside brand.ts', () => {
    const entries = Object.entries(sourceModules);
    expect(entries.length).toBeGreaterThan(10);
    const pattern = new RegExp(`\\b(${APP_SLUG}|${APP_NAME})\\b`, 'i');

    for (const [file, content] of entries) {
      const nonCommentLines = content
        .split('\n')
        .filter((line) => !/^\s*(\/\/|\/?\*)/.test(line))
        .join('\n');
      expect(pattern.test(nonCommentLines), `hardcoded product brand found in ${file}`).toBe(false);
    }
  });

  it('blocks open redirects while allowing safe relative routes', () => {
    expect(resolveSafeRedirect(null)).toEqual({ kind: 'internal', target: '/' });
    expect(resolveSafeRedirect('/device?code=ABCD-EFGH')).toEqual({ kind: 'internal', target: '/device?code=ABCD-EFGH' });
    expect(resolveSafeRedirect('//evil.example/phish')).toEqual({ kind: 'internal', target: '/' });
    expect(resolveSafeRedirect('/\\evil.example')).toEqual({ kind: 'internal', target: '/' });
    expect(resolveSafeRedirect('https://evil.example/steal')).toEqual({ kind: 'internal', target: '/' });
  });
});

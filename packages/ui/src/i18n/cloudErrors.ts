// Cloud account error messages shared by the Mobile PWA and Cloud Portal,
// indexed by error code so each client maps only its own key prefix and fallback.
import type { Locale } from './selection';

export const cloudAccountErrorsEn = {
  invalid_credentials: 'Wrong username or password.',
  invalid_code: 'Invalid verification code.',
  mfa_attempts_exceeded: 'Too many invalid codes. Please sign in again.',
  account_disabled: 'Your account has been disabled.',
  rate_limited: 'Too many attempts. Please wait a moment and try again.',
  unauthorized: 'Please sign in again.',
} as const;

export type CloudAccountErrorCode = keyof typeof cloudAccountErrorsEn;

export const cloudAccountErrorsZhCN: Record<CloudAccountErrorCode, string> = {
  invalid_credentials: '用户名或密码错误。',
  invalid_code: '验证码无效。',
  mfa_attempts_exceeded: '验证码错误次数过多，请重新登录。',
  account_disabled: '你的账户已被停用。',
  rate_limited: '操作过于频繁，请稍后再试。',
  unauthorized: '请重新登录。',
};

const cloudAccountErrorsByLocale: Record<Locale, Record<CloudAccountErrorCode, string>> = {
  en: cloudAccountErrorsEn,
  'zh-CN': cloudAccountErrorsZhCN,
};

export function isCloudAccountErrorCode(code: string): code is CloudAccountErrorCode {
  return Object.hasOwn(cloudAccountErrorsEn, code);
}

export function translateCloudAccountError(locale: Locale, code: CloudAccountErrorCode): string {
  return cloudAccountErrorsByLocale[locale]?.[code] ?? cloudAccountErrorsEn[code];
}

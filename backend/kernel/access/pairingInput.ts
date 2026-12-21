export const MAX_DEVICE_NAME_LEN = 64;
export const MAX_REMOTE_LEN = 128;

// Remove invisible characters and bidi overrides from device-supplied labels.
const CONTROL_OR_FORMAT_RE = /[\p{Cc}\p{Cf}]/gu;

function cleanLabel(raw: string, max: number): string {
  return [...raw.replace(CONTROL_OR_FORMAT_RE, '').trim()].slice(0, max).join('');
}

export const sanitizeDeviceName = (raw: string): string => cleanLabel(raw, MAX_DEVICE_NAME_LEN);
export const sanitizeRemote = (raw = ''): string => cleanLabel(raw, MAX_REMOTE_LEN);

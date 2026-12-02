export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

type UnauthorizedListener = (err: ApiError) => void;
const unauthorizedListeners = new Set<UnauthorizedListener>();

/** Subscribe to 401s from protected endpoints (expired or revoked session). */
export function onUnauthorized(fn: UnauthorizedListener): () => void {
  unauthorizedListeners.add(fn);
  return () => {
    unauthorizedListeners.delete(fn);
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function extractError(data: unknown, fallbackMessage: string): { code: string; message: string } {
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>;
    if (typeof obj.error === 'string') {
      return {
        code: obj.error,
        message: typeof obj.message === 'string' && obj.message ? obj.message : fallbackMessage || obj.error,
      };
    }
    if (obj.error && typeof obj.error === 'object') {
      const nested = obj.error as Record<string, unknown>;
      const code = typeof nested.code === 'string' ? nested.code : 'internal';
      const message = typeof nested.message === 'string' && nested.message ? nested.message : fallbackMessage || code;
      return { code, message };
    }
  }
  return { code: 'internal', message: fallbackMessage || 'Request failed' };
}

export async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  init?: { headers?: Record<string, string>; quiet401?: boolean },
): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json', ...init?.headers };
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
    });
  } catch (err) {
    throw new ApiError(0, 'network', err instanceof Error ? err.message : 'Network error');
  }

  if (res.status === 204) return undefined as T;
  const text = await res.text();
  const data = text ? safeJson(text) : undefined;

  if (!res.ok) {
    const { code, message } = extractError(data, res.statusText);
    const err = new ApiError(res.status, code, message);
    if (res.status === 401 && !init?.quiet401 && (err.code === 'unauthorized' || err.code === 'mfa_required')) {
      unauthorizedListeners.forEach((fn) => fn(err));
    }
    throw err;
  }

  return data as T;
}

export const http = {
  get: <T>(path: string, init?: { headers?: Record<string, string>; quiet401?: boolean }) => request<T>('GET', path, undefined, init),
  post: <T>(path: string, body?: unknown, init?: { headers?: Record<string, string>; quiet401?: boolean }) =>
    request<T>('POST', path, body ?? {}, init),
  put: <T>(path: string, body: unknown, init?: { headers?: Record<string, string>; quiet401?: boolean }) =>
    request<T>('PUT', path, body, init),
  patch: <T>(path: string, body: unknown, init?: { headers?: Record<string, string>; quiet401?: boolean }) =>
    request<T>('PATCH', path, body, init),
  del: <T = void>(path: string, init?: { headers?: Record<string, string>; quiet401?: boolean }) =>
    request<T>('DELETE', path, undefined, init),
};

export function qs(params: Record<string, string | number | boolean | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

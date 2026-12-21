export interface ShellPaths {
  readonly navigation: readonly string[];
  readonly files: readonly string[];
}

type Destination = 'navigation' | 'file' | 'ui' | 'backend';
const unsafe = /[\\?#\u0000-\u001f\u007f]|^\/\/|(?:^|\/)\.{1,2}(?:\/|$)/;

export function navigationParams(pattern: string, path: string): Record<string, string> | undefined {
  const segments = path.split('/');
  const parts = pattern.split('/');
  if (segments.length !== parts.length) return;
  const params: Record<string, string> = {};
  for (const [i, part] of parts.entries()) {
    const value = segments[i]!;
    if (part.startsWith(':')) {
      if (!value) return;
      if (part === ':positive' && (!/^\d+$/.test(value) || !Number.isSafeInteger(+value) || +value < 1)) return;
      params[part.slice(1)] = value;
    } else if (part !== value) return;
  }
  return params;
}

export function uiPath(path: string) {
  return path === '/api/ui' || path.startsWith('/api/ui/');
}

function destination(path: string, shell: ShellPaths | undefined): Destination {
  if (uiPath(path)) return 'ui';
  if (shell && path !== '/api' && !path.startsWith('/api/')) {
    if (shell.files.some((p) => (p.endsWith('/*') ? path.startsWith(p.slice(0, -1)) : p === path))) return 'file';
    if (shell.navigation.some((p) => navigationParams(p, path))) return 'navigation';
  }
  return 'backend';
}

// Accept a pathname, never a relative URL. Hono protects %25 before
// decodeURI. A second decoding pass must not expose a new escape or change
// who serves the request. Opaque path parameters may contain escaped slashes.
export function classifyPath(method: string, pathname: string, paths: ShellPaths, upgrade = false): Destination | undefined {
  if (!pathname.startsWith('/') || unsafe.test(pathname)) return;
  const shell = !upgrade && /^(GET|HEAD)$/i.test(method) ? paths : undefined;
  const target = destination(pathname, shell);
  const agrees = (path: string) =>
    !unsafe.test(path) &&
    destination(path, shell) === target &&
    (!path.includes('//') || destination(path.replace(/\/+/g, '/'), shell) === target);
  try {
    if (pathname.includes('//') && !agrees(pathname)) return;
    if (pathname.includes('%')) {
      const full = decodeURIComponent(pathname);
      if (/%[0-9a-f]{2}/i.test(full) || !agrees(full) || !agrees(decodeURI(pathname.replace(/%25/g, '%2525')))) return;
    }
    return target;
  } catch {
    return;
  }
}

import { SECURITY_HEADERS } from '../../backend/shared/lib/securityHeaders';
import { classifyPath } from '@workspace/hub-contract/path';
import { shellPaths } from '@workspace/desktop-contract/shellPaths';

export function windowPath(method: string, pathname: string, upgrade = false) {
  return classifyPath(method, pathname, shellPaths, upgrade);
}

export function requestPath(req: Request) {
  return windowPath(req.method, new URL(req.url).pathname, req.headers.has('upgrade'));
}

export function badPath() {
  return Response.json({ error: 'bad_request' }, { status: 400, headers: { ...SECURITY_HEADERS, 'Cache-Control': 'no-store' } });
}

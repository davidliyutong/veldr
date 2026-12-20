import type { Route } from './declarations.ts';
import { shellPaths, workbenchRoutes } from '../../../packages/desktop-contract/src/shellPaths.ts';
import { uiPath } from '../../../packages/hub-contract/src/path.ts';

type Claim = { feature: string } & Pick<Route, 'method' | 'path'> & Partial<Route>;

const shell = [...shellPaths.navigation, ...shellPaths.files].map((path) => path.split('/'));
const workbench = workbenchRoutes.map((grant) => ({ ...grant, parts: grant.path.split('/') }));
const ui = '/api/ui/*'.split('/');

// A final Hono wildcard includes the prefix itself. Match the two patterns
// directly. Substituting a sample parameter misses /:a/one vs /two/:b.
function intersect(a: string[], b: string[]): boolean {
  for (let i = 0; ; i++) {
    const x = a[i],
      y = b[i];
    if ((x === '*' && i === a.length - 1) || (y === '*' && i === b.length - 1)) return true;
    if (x === undefined || y === undefined) return x === y;
    if (x === y || x === '*' || y === '*') continue;
    if (!x || !y || !(x.startsWith(':') || y.startsWith(':'))) return false;
  }
}

export function checkClaims(routes: readonly Claim[]) {
  const claims = routes.map((route) => {
    const { method, path, feature } = route;
    // Hono uppercases registrations and dispatches HEAD as GET.
    if (method === 'HEAD' || !/^[A-Z]+$/.test(method)) throw Error('unsupported route method: ' + method);
    const parts = path.split('/');
    // Keep the grammar smaller than Hono's. Optional parameters and
    // regular expressions cannot be checked by literal segment intersection.
    if (
      !path.startsWith('/') ||
      parts
        .slice(1)
        .some((s, i) => (!s && i === parts.length - 2 ? false : s === '.' || s === '..' || !/^(?:[a-zA-Z0-9_.@~-]+|:\w+|\*)$/.test(s)))
    )
      throw Error('unsupported route pattern: ' + path);
    if (route.owner === 'ui' ? !uiPath(path) : intersect(parts, ui)) throw Error(feature + ': UI namespace conflict: ' + path);
    if (shell.some((pattern) => intersect(parts, pattern))) throw Error(feature + ': shell path conflict: ' + path);
    const grant = workbench.find((g) => g.method === method && g.path === path && g.target === route.workbench);
    if (route.workbench) {
      if (
        !grant ||
        route.owner !== 'backend' ||
        route.machineParam !== 'id' ||
        route.kind !== (grant.target === 'proxy' ? 'proxy' : 'http')
      )
        throw Error('invalid isolated workbench grant: ' + path);
    } else if (workbench.some((g) => (g.method === 'ALL' || method === 'ALL' || g.method === method) && intersect(parts, g.parts))) {
      throw Error(feature + ': reserved workbench route: ' + path);
    }
    return { ...route, parts, pattern: path.replace(/:\w+/g, ':') };
  });
  for (const [i, x] of claims.entries()) {
    for (let j = i + 1; j < claims.length; j++) {
      const y = claims[j]!;
      if (x.method !== 'ALL' && y.method !== 'ALL' && x.method !== y.method) continue;
      // An owner may specialize its own subtree (e.g. redirect the root
      // before proxying descendants). Renaming a parameter is no specialization.
      if (x.feature === y.feature && x.pattern !== y.pattern) continue;
      if (intersect(x.parts, y.parts))
        throw Error(`feature ${x.feature}: ${x.method} ${x.path} takes the requests of ${y.method} ${y.path} of feature ${y.feature}`);
    }
  }
}

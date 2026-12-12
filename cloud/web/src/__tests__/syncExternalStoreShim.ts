// React's own useSyncExternalStore, in place of the use-sync-external-store
// shim React Aria imports (vitest.config.ts): the shim is CommonJS, which
// Node would run with the React beside it in ../../web/node_modules rather
// than the portal's, whose hooks would then run on a React that renders
// nothing. React 18 and later have the hook itself.
export { useSyncExternalStore } from 'react';

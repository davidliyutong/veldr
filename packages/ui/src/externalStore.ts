// The CommonJS shim can resolve its own React outside the host's Vite
// graph. All clients have the native React hook.
export { useSyncExternalStore } from 'react';

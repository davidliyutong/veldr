// Runs before any other module in setup.ts so Node 22+/26's experimental
// globalThis.localStorage getter is shadowed in non-jsdom (node-env) tests
// before stores check `typeof localStorage`, avoiding ExperimentalWarning noise.
if (typeof window === 'undefined') {
  Object.defineProperty(globalThis, 'localStorage', { value: undefined, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'sessionStorage', { value: undefined, configurable: true, writable: true });
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

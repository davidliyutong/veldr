// Available only in the test environment. Each module registers its own reset.
declare global {
  var registerRendererReset: (phase: 'host' | 'catalog' | 'state', reset: () => void) => void;
}
export {};

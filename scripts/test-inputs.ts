// Expensive checks with inputs outside the runtime import graph. CI reads
// NUL-delimited paths so no filename is ever interpreted as a command.
export const grammarTest = 'packages/session-views/__tests__/highlight.test.ts';
export const grammarInput = (path: string) =>
  path === 'spec/languages.json' ||
  path === 'packages/text/src/fileLanguage.ts' ||
  path.startsWith('packages/session-views/src/highlight/') ||
  path === grammarTest ||
  /^packages\/session-views\/(?:package\.json|pnpm-lock\.yaml)$/.test(path);

export const databaseInput = (path: string) =>
  /^plugins\/databases\/(?:hub\/|shared\/|tests\/integration\/|protocol\.ts$|manifest\.json$)/.test(path) ||
  /^backend\/shared\/vendor\/(?:pg|mysql|mongodb)\.ts$/.test(path) ||
  path === 'backend/package.json' ||
  path === 'backend/pnpm-lock.yaml';

if (import.meta.main) {
  const paths = (await Bun.stdin.text()).split('\0');
  if (paths.some(grammarInput)) console.log('ALL_GRAMMARS=1');
  if (paths.some(databaseInput)) console.log('RUN_DATABASE_TESTS=1');
}

import '../bootstrap.ts';
// A separate executable for testing recovery from activation failure. The shipping
// command has no flag for changing the catalog or forcing activation faults.
import 'reflect-metadata';

const argv = process.argv.slice(2);
if (!argv[0]?.startsWith('--')) {
  await import('../main.ts');
} else {
  const { serve } = await import('../serve.ts');
  const { builtins } = await import('#hosts/common/builtins.ts');
  const fail = argv.includes('--fail-first');
  let first = true;
  await serve(
    argv.filter((arg) => arg !== '--fail-first'),
    () =>
      builtins().map((plugin) => {
        if (!fail || plugin.manifest.id !== 'gui' || 'extension' in plugin) return plugin;
        return {
          ...plugin,
          load: async () => {
            if (first) {
              first = false;
              throw Error('injected first activation failure');
            }
            return plugin.load();
          },
        };
      }),
  );
}

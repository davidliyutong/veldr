import { build } from 'esbuild';
import { buildHaptic, buildHelper, clangFound, swiftcFound } from './helper/build.mjs';

await build({
  entryPoints: ['src/main.ts'],
  outfile: 'dist/main.cjs',
  bundle: true,
  nodePaths: ['node_modules'],
  minifyWhitespace: true,
  minifySyntax: true,
  platform: 'node',
  target: 'node22',
  // ws (the WSS client to hubs) tries these optional native modules and
  // falls back to JavaScript without them; they are never bundled.
  external: ['electron', 'bufferutil', 'utf-8-validate'],
});

// The sandboxed preloads and the independent extension utility each
// need a self-contained entry in the packaged app.
for (const [entry, out] of [
  ['src/preload.ts', 'dist/preload.cjs'],
  ['src/framePreload.ts', 'dist/frames.cjs'],
  ['src/grantPreload.ts', 'dist/grant.cjs'],
  ['src/extensionHost.ts', 'dist/extension-host.cjs'],
]) {
  await build({
    entryPoints: [entry],
    outfile: out,
    bundle: true,
    nodePaths: ['node_modules'],
    minifyWhitespace: true,
    minifySyntax: true,
    platform: 'node',
    target: 'node22',
    external: ['electron'],
  });
}

// macOS: the Secure Enclave helper and the haptic feedback module
// (helper/build.mjs), which the packaged app carries in Contents/Helpers and
// Contents/Resources and the development run finds here. Without swiftc or
// clang the rest still builds, and the app runs without Touch ID unlocks or
// without ticks of the trackpad; electron-builder's beforePack refuses to
// package a Mac app without them.
if (process.platform === 'darwin') {
  if (await swiftcFound()) await buildHelper('dist/helper');
  else console.warn('warning: swiftc not found (Xcode command line tools): the Secure Enclave helper is not built');
  if (await clangFound()) await buildHaptic('dist/helper');
  else console.warn('warning: clang not found (Xcode command line tools): the haptic feedback module is not built');
}

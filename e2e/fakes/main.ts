// Multi-call dispatcher for E2E fake executables (single compiled musl binary
// mounted read-only into Docker sshd containers at /opt/e2e-bin/e2e-fakes,
// invoked via symlinks /usr/local/bin/{kimi,e2e-xclient,e2e-http}).
//
// In compiled Bun standalone binaries, `process.argv[0]` is `"bun"` while
// `process.argv0` preserves the symlink invocation path (e.g. `/usr/local/bin/kimi`).
import { basename } from 'node:path';

let cmd = basename(process.argv0 || process.argv[0] || '');
if ((cmd === 'e2e-fakes' || cmd === 'main.ts' || cmd === 'bun') && process.argv[2]) {
  cmd = process.argv[2];
  process.argv.splice(2, 1);
}

switch (cmd) {
  case 'kimi':
  case 'acp':
    await import('./acp.ts');
    break;
  case 'codex':
    await import('./codex.ts');
    break;
  case 'claude':
    await import('./claude.ts');
    break;
  case 'e2e-xclient':
  case 'xclient':
    await import('./xclient.ts');
    break;
  case 'e2e-http':
  case 'http':
    await import('./http.ts');
    break;
  default:
    process.stderr.write(`e2e-fakes: unknown applet "${cmd}" (expected kimi, codex, claude, e2e-xclient, e2e-http)\n`);
    process.exit(2);
}

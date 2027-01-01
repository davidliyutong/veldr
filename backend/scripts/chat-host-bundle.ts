// Builds and verifies the standalone ESM `chat-host.mjs` bundle that runs
// under external `node >= 22.13.0` or `bun >= 1.4.0` (or a managed `js-runtime`),
// using ONLY `node:*` built-in modules and strictly excluding
// `@anthropic-ai/claude-agent-sdk` (checked via SDK_MARKER).
import type { BunPlugin } from 'bun';
import { dirname, join, resolve } from 'node:path';

/** A string of the Agent SDK's code (sdk.mjs), in no source of ours. */
export const SDK_MARKER = 'CLAUDE_SDK_CAN_USE_TOOL' + '_SHADOWED';

/** Staged filename inside `<hostDir>/` on machines. */
export const CHAT_HOST_BUNDLE_NAME = 'chat-host.mjs';

const DEFAULT_REPO_ROOT = resolve(dirname(import.meta.path), '../..');

function makeNodeShimPlugin(repoRoot: string): BunPlugin {
  const standaloneDir = join(repoRoot, 'backend', 'hosts', 'machine', 'standalone');
  const redirects = new Map<string, string>([
    [resolve(repoRoot, 'backend/machine/state-worker.ts'), join(standaloneDir, 'state-worker.ts')],
    [resolve(repoRoot, 'backend/machine/sys/libc.ts'), join(standaloneDir, 'sys-libc.ts')],
    [resolve(repoRoot, 'backend/machine/sys/fs.ts'), join(standaloneDir, 'sys-fs.ts')],
    [resolve(repoRoot, 'backend/machine/sys/proc.ts'), join(standaloneDir, 'sys-proc.ts')],
    [resolve(repoRoot, 'backend/machine/sys/dirnames.ts'), join(standaloneDir, 'sys-dirnames.ts')],
    [resolve(repoRoot, 'backend/machine/agents/sqlworker.ts'), join(standaloneDir, 'sqlworker.ts')],
    [resolve(repoRoot, 'backend/machine/agents/version.ts'), join(standaloneDir, 'version.ts')],
  ]);

  const aliases: Record<string, string> = {
    '#shared/': join(repoRoot, 'backend/shared') + '/',
    '#machine/': join(repoRoot, 'backend/machine') + '/',
    '#kernel/': join(repoRoot, 'backend/kernel') + '/',
    '#hosts/': join(repoRoot, 'backend/hosts') + '/',
  };

  return {
    name: 'chat-host-standalone-node-shims',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.path.startsWith('node:')) return undefined;
        let resolved: string | undefined;
        for (const [prefix, target] of Object.entries(aliases)) {
          if (args.path.startsWith(prefix)) {
            resolved = resolve(target + args.path.slice(prefix.length));
            break;
          }
        }
        if (!resolved && (args.path.startsWith('./') || args.path.startsWith('../')) && args.importer) {
          resolved = resolve(dirname(args.importer), args.path);
        }
        if (resolved) {
          const replacement = redirects.get(resolved);
          if (replacement) return { path: replacement };
        }
        return undefined;
      });
    },
  };
}

/** Verifies that a built `chat-host.mjs` bundle contains zero Agent SDK code,
 * zero `bun:` imports or `Bun.*` references, and imports only `node:*` built-ins. */
export function verifyChatHostBundle(bundle: string | Uint8Array): void {
  const text = typeof bundle === 'string' ? bundle : Buffer.from(bundle).toString('utf8');
  if (text.length === 0) throw new Error('chat-host.mjs bundle is empty');
  if (text.includes(SDK_MARKER)) {
    throw new Error('chat-host.mjs holds @anthropic-ai/claude-agent-sdk code (SDK_MARKER detected)');
  }
  if (
    /from\s*['"]@anthropic-ai\/claude-agent-sdk|import\(\s*['"]@anthropic-ai\/claude-agent-sdk|require\(\s*['"]@anthropic-ai\/claude-agent-sdk/.test(
      text,
    )
  ) {
    throw new Error('chat-host.mjs imports @anthropic-ai/claude-agent-sdk statically');
  }
  if (/(?:from|import\(|require\()\s*['"]bun:/.test(text)) {
    throw new Error('chat-host.mjs imports a bun: module (must use node:* built-ins only)');
  }
  if (/\bBun\.[A-Za-z]/.test(text)) {
    throw new Error('chat-host.mjs references a Bun.* global (must be pure Node/ESM compatible)');
  }
  // Every static ESM import/re-export specifier in the emitted bundle must be a node:* built-in.
  const importRe = /(?:^|[\n;])\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(text)) !== null) {
    const spec = m[1]!;
    if (!spec.startsWith('node:')) {
      throw new Error(`chat-host.mjs has non-node:* external import ${JSON.stringify(spec)}`);
    }
  }
}

/** Bundles `backend/hosts/machine/chathost-standalone.ts` into a verified
 * standalone ESM `chat-host.mjs` buffer using ONLY `node:*` built-in modules. */
export async function buildChatHostBundle(opts: { readonly version?: string; readonly repoRoot?: string } = {}): Promise<Buffer> {
  const repoRoot = opts.repoRoot ? resolve(opts.repoRoot) : DEFAULT_REPO_ROOT;
  const version = opts.version ?? 'dev';
  const entry = join(repoRoot, 'backend/hosts/machine/chathost-standalone.ts');
  const result = await Bun.build({
    entrypoints: [entry],
    target: 'node',
    format: 'esm',
    minify: { syntax: true, whitespace: false, identifiers: false },
    define: {
      BUILD_VERSION: JSON.stringify(version),
    },
    plugins: [makeNodeShimPlugin(repoRoot)],
  });
  if (!result.success) {
    const details = result.logs.map((l) => l.message).join('; ');
    throw new Error(`chat-host.mjs build failed: ${details || 'unknown bundler error'}`);
  }
  const output = result.outputs[0];
  if (!output) throw new Error('chat-host.mjs build produced no output');
  const bytes = Buffer.from(await output.arrayBuffer());
  verifyChatHostBundle(bytes);
  return bytes;
}

if (import.meta.main) {
  await Bun.write(join(DEFAULT_REPO_ROOT, 'plugins/chat/machine/chat-host.bin'), await buildChatHostBundle());
}

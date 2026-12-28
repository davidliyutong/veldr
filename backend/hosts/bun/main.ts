// Embedded command handlers and resident extension hosts. Rust owns
// version, dial, node startup and service supervision. Keep roles lazy
// so a one-shot command never evaluates another role’s plugin modules.
//
// The Reflect polyfill comes first: @simplewebauthn/server's tsyringe (via
// @peculiar/x509) needs it at evaluation, and its own side-effect import is
// evaluated after tsyringe once the vault's modules sit behind a dynamic
// import in the compiled executable.
import { machineOwner } from './bootstrap.ts';
import 'reflect-metadata';
import { invocation } from '#shared/host/executable.ts';
import { posix } from 'node:path';
import { HUB_BIN, SLUG } from '#shared/lib/brand.ts';
import { dropForeignRuntimeVars } from '#shared/lib/bunenv.ts';
import { stderrLogger } from '#shared/lib/log.ts';

const USAGE = `usage: ${HUB_BIN} [serve] [flags] | dial|pair|devices|cloud [flags] | plugin [command] [flags] | open [-g] PATH... | PATH... | fetch-assets [flags] DIR | update [flags] | node [dial|stop|restart-host|migrate-terminal-core] [flags] | mcp [flags] | version`;
const MCP_LINK_NAME = `${SLUG}-mcp`;

function isMcpLink(argv0: string): boolean {
  const b = posix.basename(argv0);
  return b === MCP_LINK_NAME || b.startsWith(`${MCP_LINK_NAME}-`);
}

async function main(argv: string[]): Promise<void> {
  dropForeignRuntimeVars();
  if (machineOwner !== undefined) {
    if (argv[0] === 'machine-service') {
      const { activateService } = await import('../machine/service.ts');
      await activateService(argv[1] ?? '', argv[2] ?? '', machineOwner);
    } else {
      const { serveMachineHost } = await import('../machine/extension-host.ts');
      await serveMachineHost(argv[1] ?? '', machineOwner);
    }
    process.exit(0);
  }
  // Started by the stable link <data dir>/bin/<slug>-mcp (or a platform's
  // link beside it): the vault's MCP server. invocation() is the name the
  // executable was started by; argv[0] of a compiled executable is "bun".
  if (isMcpLink(invocation())) {
    const { mcpCommand } = await import('#hosts/machine/mcp.ts');
    process.exit(await mcpCommand(invocation(), argv));
  }
  // In a terminal the product started, the command on its own starts no
  // hub there: it says how to open files (#hosts/machine/open.ts).
  if (argv.length === 0 && process.env.HC_TERMINAL_SOCKET) {
    const { inProductTerminal, OPEN_USAGE } = await import('#hosts/machine/open.ts');
    if (inProductTerminal()) {
      process.stderr.write(`${USAGE}\n${OPEN_USAGE}`);
      process.exit(2);
    }
  }
  let cmd = 'serve';
  if (argv.length > 0 && !argv[0].startsWith('-')) [cmd, ...argv] = argv;
  switch (cmd) {
    case 'serve': {
      const { serve } = await import('./serve.ts');
      return serve(argv);
    }
    case 'plugin': {
      const { pluginCommand } = await import('./plugin-cli.ts');
      process.exit(await pluginCommand(argv));
    }
    case 'desktop': {
      const { desktopServe } = await import('./desktop.ts');
      return desktopServe();
    }
    case 'cloud': {
      const { cloudCommand } = await import('./remote-cli.ts');
      process.exit(await cloudCommand(argv));
    }
    case 'pair': {
      const { pairCommand } = await import('./remote-cli.ts');
      process.exit(await pairCommand(argv));
    }
    case 'devices': {
      const { devicesCommand } = await import('./remote-cli.ts');
      process.exit(await devicesCommand(argv));
    }
    case 'update': {
      const { updateCommand } = await import('./update.ts');
      process.exit(await updateCommand(argv));
    }
    case 'version': {
      const { VERSION } = await import('#shared/proto/agentproto/index.ts');
      console.log(HUB_BIN, VERSION);
      return;
    }
    case 'mcp': {
      const { mcpCommand } = await import('#hosts/machine/mcp.ts');
      process.exit(await mcpCommand(invocation(), argv));
    }
    case 'collab-mcp': {
      const { collabMcpCommand } = await import('#hosts/machine/collabmcp.ts');
      process.exit(await collabMcpCommand(argv));
    }
    case 'chat-host': {
      const { chatHostCommand } = await import('#hosts/machine/chathost.ts');
      process.exit(await chatHostCommand(argv));
    }
    case 'ssh-askpass': {
      // What ssh runs to ask the hub for an answer during a sign-in the
      // hub started (#kernel/machines/transport/askpass.ts).
      const { askpassCommand } = await import('#kernel/machines/transport/askpass-client.ts');
      process.exit(await askpassCommand(argv));
    }
    case 'fetch-assets': {
      const { fetchAssets } = await import('../../../plugins/vscode/hub/fetchassets.ts');
      process.exit(await fetchAssets(argv, { logger: stderrLogger(`${HUB_BIN}: `) }));
    }
    case 'node': {
      const { nodeCommand } = await import('#hosts/machine/cli.ts');
      process.exit(await nodeCommand(argv));
    }
    case 'open': {
      const { openCommand } = await import('#hosts/machine/open.ts');
      process.exit(await openCommand(argv));
    }
  }
  // Any other word is a path to open (`<slug> PATH...`) in a terminal the
  // product started; elsewhere it is a usage error, as it always was. A
  // path named as a command is given as ./PATH or after open.
  const { openCommand } = await import('#hosts/machine/open.ts');
  process.exit(await openCommand([cmd, ...argv], { implicit: true, usage: `${USAGE}\n` }));
}

void main(process.argv.slice(2)).catch((e) => {
  stderrLogger(`${HUB_BIN}: `)((e as Error).stack ?? String(e));
  process.exit(1);
});

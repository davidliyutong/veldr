import type { BuildContribution } from '../../renderer/build';
export default {
  notices: (read) => `\n## VSCodium logo (VSCodium ca7f7b44b5e5, MIT)\n\n${read('ui/vscodium/LICENSE')}\n`,
} satisfies BuildContribution;

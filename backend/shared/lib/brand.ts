// The product's names. Every identifier that contains the product name at
// runtime (binaries, directories, protocol prefixes, storage keys) derives
// from these constants. The desktop shell and its build scripts
// (electron-builder.cjs, helper/build.mjs, scripts/desktop.sh) read this
// file; packages/client-core/src/brand.ts and the bridge extension's src/brand.ts copy them
// (brand.test.ts keeps them in sync), and scripts/rename.sh renames all
// three.

/** The display name. */
export const NAME = 'veldr';
/** The lowercase identifier of binaries, directories, protocol prefixes and storage keys. */
export const SLUG = 'veldr';
/** The product's domain; reversed, it begins the desktop app's id. */
export const DOMAIN = 'veldr.app';
/** Prefix of environment variables. */
export const ENV_PREFIX = 'VELDR_';

/** The binary: the hub and, on machines, the agent it starts. */
export const HUB_BIN = SLUG;
export const PTY_HOLDER_BIN = `${SLUG}-pty`;
/** The VS Code bridge extension's name; its publisher is SLUG. */
export const BRIDGE_EXT = `${SLUG}-bridge`;
/** The per-machine state directory below $HOME. */
export const DATA_DIR_NAME = `.${SLUG}`;
/** Uploaded agents (shared by instances; one directory per build), relative to $HOME. */
export const AGENT_DIR = `${DATA_DIR_NAME}/agent`;

/** The name of a product environment variable. */
export const env = (name: string): string => ENV_PREFIX + name;

/** The state directory name of an instance; several hubs share machines without sharing state. */
export const dataDir = (instance: string): string => (instance === '' ? DATA_DIR_NAME : `${DATA_DIR_NAME}-${instance}`);

/** Whether s is usable as an instance name: empty, or up to 32 of a-z, 0-9 and '-'. */
export const validInstance = (s: string): boolean => s === '' || (s.length <= 32 && /^[a-z0-9-]+$/.test(s));

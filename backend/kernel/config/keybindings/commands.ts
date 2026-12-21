import { builtinCommands, builtinSections } from './builtins.ts';
import { assembleCommands, assembleSections, type Section, type Command } from './core.ts';

export { PLATFORMS, WHENS, type Command, type Default, type Platform, type Section, type When } from './core.ts';

export const SECTIONS: readonly Section[] = assembleSections(builtinSections);
export const COMMANDS: readonly Command[] = assembleCommands(builtinCommands, SECTIONS);

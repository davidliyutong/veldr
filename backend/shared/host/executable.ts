// The installation is replaceable. Children and self-deployment use the
// leased image of the generation which started this process.
let generation: { executable: string; installation: string; argv0: string; build: string } | undefined;

export function bindExecutable(context: NonNullable<typeof generation>) {
  if (generation) throw new Error('executable already bound');
  generation = context;
}

export const executable = () => generation?.executable ?? process.execPath;
export const installation = () => generation?.installation ?? process.execPath;
export const invocation = () => generation?.argv0 ?? process.argv0;
export const buildDigest = () => generation?.build;

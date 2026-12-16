// Build-time only. A contribution describes the same files for dev and
// distribution. Paths are relative to the named installed dependency.
export interface BuildContribution {
  readonly compiler?: true;
  readonly dependency?: string;
  readonly assets?: readonly {
    readonly from: string;
    readonly to: string;
    readonly include?: (relative: string) => boolean;
  }[];
  readonly notices?: (read: (file: string) => string, files: readonly string[]) => string;
  readonly transform?: (code: string, id: string) => string | null;
  readonly optimize?: true;
  readonly pre?: true;
}

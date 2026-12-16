export const SELECTION_LIMIT = 4096;
export interface SelectionTarget {
  /** Ends on the first selection, document, binding or service change. */
  readonly signal: AbortSignal;
  text: string;
  current(): boolean;
  readOnly: boolean;
  replace(text: string): boolean;
}

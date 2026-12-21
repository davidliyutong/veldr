export function sampleCommand(scene?: string): string;
export function stableLayout(): Promise<void>;
export function scrollCommand(el: Element): { end: number; actual: number; overflow: string };
export function geometry(el: Element, kind: string): { failures: string[] };

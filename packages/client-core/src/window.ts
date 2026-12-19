// The page running the application. A DOM owner's window takes precedence.
export const mainWindow = () => globalThis.window;
export const windowOf = (node: Node) => node.ownerDocument?.defaultView ?? mainWindow();

/** Web API failures can be created by a different document's realm. */
export function isDomException(error: unknown, ...names: string[]): boolean {
  return Object.prototype.toString.call(error) === '[object DOMException]' && names.includes((error as DOMException).name);
}

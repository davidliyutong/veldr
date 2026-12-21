declare module 'monaco-editor/base/browser/domStylesheets' {
  export function attachEditorWindow(target: Window): { dispose(): void };
  export function createCSSRule(selector: string, css: string): void;
  export function removeCSSRulesContainingSelector(selector: string): void;
}

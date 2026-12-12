// Monaco's find controller module, which monaco.ts gives routeMonacoFind
// (monacoFindRoute.ts, whose FindControllerModule these match): its API
// does not export it, and its sources (monaco-editor/esm/vs/editor/contrib/
// find/…) ship no types.

declare module 'monaco-editor/editor/contrib/find/browser/findController' {
  interface MultiEditorAction {
    addImplementation(
      priority: number,
      fn: (accessor: unknown, editor: { getContainerDomNode(): HTMLElement }, args: unknown) => boolean,
    ): { dispose(): void };
  }
  export const FindController: {
    prototype: {
      _start(opts: { forceRevealReplace?: boolean; shouldFocus?: number }): Promise<void>;
      highlightFindOptions(ignoreWhenVisible?: boolean): void;
      _createFindWidget(): void;
    };
  };
  export const StartFindAction: MultiEditorAction;
  export const StartFindReplaceAction: MultiEditorAction;
  export const NextMatchFindAction: MultiEditorAction;
  export const PreviousMatchFindAction: MultiEditorAction;
}

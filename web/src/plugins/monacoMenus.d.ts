// The parts of Monaco's menu registry and context key expressions that
// monaco.ts (addDiffGutterActions) uses: its API does not export them, and
// its sources (monaco-editor/esm/vs/platform/…) ship no types.

declare module 'monaco-editor/platform/actions/common/actions' {
  export const MenuId: { readonly DiffEditorHunkToolbar: object; readonly DiffEditorSelectionToolbar: object };
  export const MenuRegistry: {
    appendMenuItem(
      menu: object,
      item: { command: { id: string; title: string; icon?: { id: string } }; when?: object; group?: string; order?: number },
    ): { dispose(): void };
  };
}

declare module 'monaco-editor/platform/contextkey/common/contextkey' {
  export const ContextKeyExpr: { regex(key: string, value: RegExp): object };
}

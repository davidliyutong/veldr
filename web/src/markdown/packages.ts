// The Markdown renderer's packages (react-markdown and its remark/rehype
// plugins), loaded once when the first text is shown (Markdown.tsx), so the
// main bundle does not carry them. They are imported here, apart from the
// app's code that uses them, so that their chunks hold no module of the app
// and ship without source maps (vite.config.ts). A client that is about to
// show Markdown over a slower link (the Mobile PWA, entering a chat or an
// agent's preview) loads them beforehand with loadMarkdownPackages, so that
// its text is rendered from its first paint.

export interface MarkdownPackages {
  readonly Renderer: (typeof import('react-markdown'))['default'];
  readonly gfm: (typeof import('remark-gfm'))['default'];
  readonly math: (typeof import('remark-math'))['default'];
  readonly rehypeRaw: (typeof import('rehype-raw'))['default'];
  readonly rehypeSanitize: (typeof import('rehype-sanitize'))['default'];
}

let loaded: MarkdownPackages | undefined;
let loading: Promise<MarkdownPackages> | undefined;

/** The packages, once loaded. */
export function markdownPackages(): MarkdownPackages | undefined {
  return loaded;
}

/** Loads the packages (once; again after a failure). */
export function loadMarkdownPackages(): Promise<MarkdownPackages> {
  loading ??= Promise.all([
    import('react-markdown'),
    import('remark-gfm'),
    import('remark-math'),
    import('rehype-raw'),
    import('rehype-sanitize'),
  ]).then(
    ([{ default: Renderer }, { default: gfm }, { default: math }, { default: rehypeRaw }, { default: rehypeSanitize }]) =>
      (loaded = { Renderer, gfm, math, rehypeRaw, rehypeSanitize }),
    (err: unknown) => {
      loading = undefined;
      throw err;
    },
  );
  return loading;
}

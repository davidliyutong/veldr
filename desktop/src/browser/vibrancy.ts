// Chromium can blend an old macOS window frame into the translucent shell
// when a guest repaints a backdrop filter. Isolate the document, then drop
// backdrop filters only in the top layer, which paints outside that root.
// Match the popover through its exit animation as well as while open.
const GUEST_GLASS_CSS = `
  :root { will-change: opacity !important; }
  :is([popover], dialog), :is([popover], dialog) *,
  :is([popover], dialog)::before, :is([popover], dialog)::after,
  :is([popover], dialog) *::before, :is([popover], dialog) *::after,
  ::backdrop { backdrop-filter: none !important; }
`;

interface Page {
  on(event: 'dom-ready' | 'destroyed', listener: () => void): void;
  insertCSS(css: string, options: { cssOrigin: 'user' }): Promise<string>;
  removeInsertedCSS(key: string): Promise<void>;
  isDestroyed(): boolean;
}

export class BrowserVibrancy {
  private enabled = false;
  private readonly pages = new Set<() => void>();

  setEnabled(enabled: boolean): void {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    for (const update of this.pages) update();
  }

  track(page: Page): void {
    let sheet: Promise<string> | undefined;
    const update = () => {
      if (page.isDestroyed()) return;
      if (this.enabled) {
        sheet = page.insertCSS(GUEST_GLASS_CSS, { cssOrigin: 'user' });
        // A document may go away before the insertion completes.
        void sheet.catch(() => {});
      } else if (sheet) {
        const previous = sheet;
        sheet = undefined;
        void previous
          .then((key) => {
            if (!page.isDestroyed()) return page.removeInsertedCSS(key);
          })
          .catch(() => {});
      }
    };
    // Inserted sheets belong to one document, including across tab moves.
    page.on('dom-ready', () => {
      sheet = undefined;
      this.pages.add(update);
      update();
    });
    page.on('destroyed', () => this.pages.delete(update));
  }
}

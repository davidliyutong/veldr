// The hosts each page has connected to. Chromium keeps a WebSocket or a
// stream on the route it was opened with, also through closeAllConnections:
// only loading the page again ends it. A page connects to more hosts than its
// address says, so what it asked for is noted (docs/features/32-browser-and-ports.md).
const hostOf = (url: string | undefined) => URL.parse(url ?? '')?.hostname ?? '';

export class PageHosts {
  private readonly pages = new WeakMap<object, { shown: Set<string>; loading?: Set<string> }>();
  /** What a site's workers asked for; such a request names no page. */
  private readonly workers = new Map<string, Set<string>>();

  sent(request: { url: string; resourceType: string; referrer?: string; webContents?: object }): void {
    const host = hostOf(request.url);
    if (!host) return;
    if (!request.webContents) {
      const site = hostOf(request.referrer) || host;
      const hosts = this.workers.get(site) ?? new Set();
      this.workers.set(site, hosts.add(host));
      return;
    }
    const page = this.pages.get(request.webContents) ?? { shown: new Set() };
    this.pages.set(request.webContents, page);
    // The page shown stays until the next one answers, and may never leave
    // (a download): its hosts are forgotten in `navigated`.
    if (request.resourceType === 'mainFrame') page.loading = new Set();
    page.shown.add(host);
    page.loading?.add(host);
  }

  /** Another document took the page's place. */
  navigated(webContents: object): void {
    const page = this.pages.get(webContents);
    if (!page?.loading) return;
    page.shown = page.loading;
    page.loading = undefined;
  }

  /** Whether the page, or a worker of a site it uses, connected to such a host. */
  some(webContents: object, test: (host: string) => boolean): boolean {
    const shown = this.pages.get(webContents)?.shown;
    return !!shown && [...shown].some((h) => test(h) || [...(this.workers.get(h) ?? [])].some(test));
  }
}

import { randomUUID } from 'node:crypto';
import type { BrowserWindow, BrowserWindowConstructorOptions, WebContents } from 'electron';

interface Permit {
  opener: WebContents;
  hub: string;
  options: BrowserWindowConstructorOptions;
  register(win: BrowserWindow): void;
}

// An open request and did-create-window are separate Electron events. Consume
// the grant before allowing creation, and invalidate both halves on navigation.
export class AuxiliaryWindows {
  private readonly grants = new Map<string, Permit & { expires: number; opening: boolean; frame: WebContents['mainFrame'] }>();
  issue(permit: Permit) {
    const token = randomUUID();
    this.grants.set(token, { ...permit, frame: permit.opener.mainFrame, expires: Date.now() + 5000, opening: false });
    setTimeout(() => this.grants.delete(token), 5000).unref();
    return token;
  }
  revoke(opener: WebContents) {
    for (const [id, p] of this.grants) if (p.opener === opener) this.grants.delete(id);
  }
  get pending() {
    return this.grants.size;
  }
  private match(token: string, opener: WebContents, hub: string) {
    const p = this.grants.get(token);
    if (p && p.opener === opener && p.hub === hub && p.expires > Date.now() && !opener.isDestroyed() && p.frame === opener.mainFrame)
      return p;
  }
  begin(token: string, opener: WebContents, hub: string) {
    const p = this.match(token, opener, hub);
    if (!p || p.opening) return;
    p.opening = true;
    return p.options;
  }
  finish(token: string, opener: WebContents, hub: string, win: BrowserWindow) {
    const p = this.match(token, opener, hub);
    if (!p?.opening) return win.destroy();
    this.grants.delete(token);
    p.register(win);
  }
}

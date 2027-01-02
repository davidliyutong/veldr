// The page of the panel whose programs are dragged into a list of System
// Settings (main/grantPanel.ts): markup and styles only. Its preload
// (grantPreload.ts) turns the drags and the close button into messages.
import tokens from '../../spec/tokens.json';

export const GRANT_DRAG = 'grant:drag';
export const GRANT_CLOSE = 'grant:close';

export const GRANT_WIDTH = 440;
/** The panel's height for a number of programs. */
export const grantHeight = (programs: number): number => 52 + programs * 52;

export interface GrantPage {
  lang: string;
  title: string;
  close: string;
  /** Each program's name and icon (a data: URL). */
  programs: readonly { name: string; icon: string }[];
}

const escape = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

const { background, foreground, hover, muted } = tokens.color;
const colors = (theme: 'light' | 'dark') =>
  `--bg:${background[theme]};--fg:${foreground[theme]};--item:${hover[theme]};--muted:${muted[theme]}`;

const style = `
:root{${colors('light')}}
@media (prefers-color-scheme:dark){:root{${colors('dark')}}}
*{box-sizing:border-box;margin:0}
body{height:100vh;padding:0 12px 12px;background:var(--bg);color:var(--fg);font:13px system-ui;user-select:none;-webkit-app-region:drag;overflow:hidden}
header{display:flex;align-items:center;gap:8px;height:44px;font-weight:600}
header span{flex:1}
button{-webkit-app-region:no-drag;width:24px;height:24px;border:0;border-radius:6px;background:none;color:var(--muted);font:16px system-ui;line-height:1}
button:hover{background:var(--item);color:var(--fg)}
li{-webkit-app-region:no-drag;display:flex;align-items:center;gap:10px;height:44px;margin-bottom:8px;padding:0 12px;border-radius:8px;background:var(--item);cursor:grab}
ul{padding:0;list-style:none}
img{width:32px;height:32px;pointer-events:none}
i{margin-left:auto;color:var(--muted);font-style:normal}
`;

/** The panel's page as a data: URL. */
export function grantPageUrl(page: GrantPage): string {
  const items = page.programs
    .map(
      (p, i) =>
        `<li draggable="true" data-program="${i}"><img src="${escape(p.icon)}" alt="">${escape(p.name)}<i aria-hidden="true">⠿</i></li>`,
    )
    .join('');
  const html = `<!doctype html><html lang="${escape(page.lang)}"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><title>${escape(page.title)}</title><style>${style}</style><body><header><span>${escape(page.title)}</span><button type="button" aria-label="${escape(page.close)}">×</button></header><ul>${items}</ul></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

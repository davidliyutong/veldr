# 24 · Design tokens and design language

## Context

The web UI follows one design language: neutral greys, one accent for focus, selection and what asks for the user, color otherwise only for state, rows of fixed heights, in a light and a dark theme with a color theme of the user's choice and, in the desktop app, a window material of the user's choice. The same values are needed in the chrome's CSS, the terminals' default colors (settings of the hub), the desktop window before the page paints and the shell that draws a material; copied into each place, they drift.

## Goals / non-goals

Goals: one file of colors, themes, materials, sizes and terminal palettes, read by the web UI, the Mobile PWA, the hub and the desktop shell without a build step; sizes that scale with the UI font size; a theme or a material added as an entry of that file. Non-goals: themes that change the colors of backgrounds or text; user-defined themes; materials in browsers.

## Design

- `spec/tokens.json` holds each color's light and dark value, grouped by purpose, the color themes and the window materials (the first of each the default), the terminals' default palettes, the sizes and the touch sizes.
- `backend/scripts/tokens.ts` (`make tokens`) writes the checked-in `web/src/tokens.css`: `--ds-*` properties per theme (`data-theme`) and color theme (`data-accent`), sizes in `rem`. `--check`, run by `scripts/check.sh`, fails on a stale file.
- **Touch sizes** (`touch`: its root font size and the sizes of a row, a bar, a control and a key, in CSS pixels at that root) are for a finger rather than a pointer: `--ds-touch-root` (16 px) and `--ds-touch-row`, `--ds-touch-header`, `--ds-touch-control`, `--ds-touch-key` in rem of that root. The Mobile PWA ([53](53-mobile-pwa.md#visual-design)) sets its root font size to the touch root, so the chrome's rem sizes and type scale grow alike, and draws with the same tokens, the web UI's short variables (`web/src/styles/vars.css`) and no color of its own. The desktop app does not use them; `size` stays in rem of `font.root`, which `web/src/lib/sizes.ts` and the shell's title bar compute with.
- The hub reads `tokens.json` itself (`backend/kernel/config/ui/tokens.ts`): palettes as defaults of `terminal.colors.*`, theme ids as the values of `appearance.colorTheme`, material ids as the values of `window.material`.
- `web/src/styles/base.css` defines the chrome's short variables from the tokens: among them the type scale (`--fs-xs` to `--fs-display`) and the radii (`--radius-xs` for a mark such as a bar or a match, `--radius-sm`, `--radius`, `--radius-lg`), which every font size and radius of the other stylesheets names; `backend/scripts/css-tokens.ts --check` fails on a literal one ([52](52-ui-components.md#sizes-come-from-the-tokens)). The accent marks only focus, selection, a place's one primary button, badges and an agent waiting for the user; the active tab adds an outline, so it stands out by more than color (WCAG 1.4.11).

### Materials

A theme is two independent choices: the color theme (the accent) and the window material (what the desktop app's windows show behind the page). The two combine freely, in both the light and the dark theme.

- `materials` in `tokens.json` lists them, the first (`opaque`, the window's own background) the default. Every other names the vibrancy the shell draws on macOS (`mac`, Electron's `vibrancy`), the system backdrop on Windows 11 22H2 and later (`windows`, `backgroundMaterial`), and how much clearer the chrome is than the terminals (`chrome`, a share of the opacity). `glass` is under-window vibrancy and acrylic, the chrome at 0.55 of the terminals' opacity. `make tokens` validates them and writes `--ds-material-chrome` under `:root[data-material='<id>']`.
- `window.material` picks one and `window.opacity` (30–100 %, 80 by default) says how opaque the panes stay over it ([reference](../reference.md#settings)).
- The shell (`desktop/src/material.ts`, `main.ts`) draws the material behind the main and detached windows and makes their page's background transparent, at once when the setting changes; on macOS the vibrancy stays vivid while another app is in front. The bridge tells the page which materials this system has (`materials`): none on Linux, before Windows 11 22H2, or in a browser.
- The page (`web/src/materials.ts`, `appearance.ts`) sets `<html data-material>` and `--window-opacity` only for a material the shell draws, so a browser or a system without it keeps the opaque look whatever the setting says; the settings show the two rows only where the shell draws one.
- `web/src/styles/material.css`: the page paints no background of its own; the sidebars, rail, tab bar, panes' headers and status bar are their colors at `--window-opacity` × `--ds-material-chrome`; the lines between panes become each pane's borders, since the background they were gaps in would lie under every pane; a workspace without panes is as opaque as a pane.
- Every pane is tinted once at the opacity. Terminals draw their own background at it on a canvas with an alpha channel, while colors programs gave cells, the selection, matches and the cursor stay opaque ([26](26-web-terminals.md)). The other panes (chats, the browser, the plugins' views such as the task manager, previews, editors) tint their body. Inside every region (the chrome, those panes, the right sidebar's panels) the page's surface variables are frosted: `--bg` (what fills a region) none, since the region's tint is the one and tints must not pile up; `--field` (what the user types in), `--card` and `--bg-1` (cards, code, boxed lists) a light film of the text's color; `--bg-2` and `--bg-3` (rows under the pointer or selected) a stronger one. In the opaque theme `--field` and `--card` are the background, so a plugin's CSS names a surface by its role and the material does the rest. Monaco's editor takes the same: a transparent background and gutter, the current line a tint of the text.
- What is placed over others with those backgrounds (menus, popovers, switchers, sticky heads, and the frames of what paints itself: web pages, VS Code, program windows, PDFs) gets them back opaque, as do dialogs and the drawers of a narrow window, so text over them reads as in the opaque theme; `theme.test.ts` fails on a positioned rule painting `--bg…` that `material.css` does not list.
- No style uses `backdrop-filter`. Under a material, one element with a backdrop filter anywhere in a window makes Chromium on macOS composite the whole window without clearing its see-through parts between frames: a scrolled terminal or panel leaves ghosts of earlier frames and the material darkens. Small overlays (the pull pill over an agent's terminal, the sidebar's drop target) are opaque instead; `theme.test.ts` fails on a backdrop filter.

## Alternatives considered

| Alternative | Why not |
| --- | --- |
| Style Dictionary or another token toolchain | A Node dependency for one small output. |
| Generating at build time, or reading the JSON at run time | Vite would need a step first; colors would arrive after the first paint. |
| Themes that change backgrounds and text, as VS Code's do | A theme of the accent alone keeps every text contrast checked once. |
| A material as a color theme | Glass could not be combined with an accent; materials are a second choice beside the accent. |
| See-through menus, dialogs and web pages | A menu over a pane would mix its text with the pane's; a site paints its own page. They stay opaque; the window's surfaces and the panes let the desktop through. |
| Making each pane kind's CSS see-through | Some 200 rules paint the page's backgrounds; redefining the variables inside panes and giving floats theirs back covers every kind, also ones added later. |
| A transparent window (`transparent: true`) with CSS blur | Electron fixes transparency when a window is made, Windows' transparent windows lose their frame, and `backdrop-filter` blurs only the page, not the desktop behind it. |

## Failure modes

- **`tokens.json` edited without `make tokens`** → `make check` fails naming the stale file.
- **A color, shadow or backdrop filter in the Mobile PWA's stylesheets** → `backend/scripts/css-tokens.ts --check` names the file and line.
- **A token removed while CSS uses it** → the property falls back, visibly.
- **A material the system does not have** (Linux, Windows before 11 22H2, a browser, an id of a newer client) → the window and the page stay opaque; the settings hide the rows where the shell draws none.
- **The shell and the page get a change at different moments** → for that moment the page is see-through over the opaque window background (a darker shade) or opaque over the material (no change); both settle when each has the setting.

## Testing

`backend/scripts/tokens.test.ts` (parsing, output, the touch sizes, `--check`, what materials it refuses), `backend/kernel/config/ui/ui.test.ts` (themes, materials and terminal defaults), `web/src/__tests__/tokens.test.ts`, `fileIcons.test.ts` and `highlight.test.ts` (contrast), `theme.test.ts` (a material shown only where the shell draws it, every float kept opaque), `vt.test.ts` and `termPane.test.ts` (see-through terminals), `desktop/src/preload.test.ts` and `follow.test.ts` (the materials of each system, the setting).

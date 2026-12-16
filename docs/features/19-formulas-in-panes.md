# 19 · Formulas in panes

Resting the pointer on a LaTeX formula in any pane shows it typeset in a popover.

## Context

Agents answer in markdown with LaTeX math, which Claude Code and Codex print as text. Terminals are drawn on a canvas ([26](26-web-terminals.md)), so there is no DOM text to typeset, and a typeset formula does not fit the grid's rows. The agents' renderers also drop backslashes before punctuation (`\[ … \]` arrives as `[ … ]`), so those spellings are recognized too.

## Decisions

- **A popover, not the grid.** Rows have one height, so a fraction typeset in place would cover text.
- **The kit's hover card, anchored to the formula's box** ([52](52-ui-components.md#overlays)): it opens below the formula's rows, above them when there is no room, lies over the page in the hints' layer, and leaves Escape to the terminal unless the keyboard is in it. The terminal only says which formula the pointer rests on and when it moved on, keeping the way to the card over other formulas' rows (`vt/pane/hoverMath.ts`); the card's own rest makes up the rest of the delay. The terminal keeps that way itself because the card's corridor follows elements, and a formula is cells of a canvas. Rejected: a popover of its own inside the terminal, which the pane's edge clipped and which placed itself.
- **Never show text that is not a formula.** `$…$` counts only by pandoc's rule and with a TeX character inside, so `$HOME` and `$5 and $10` are left alone, and anything KaTeX cannot parse is not shown.
- **Scan on hover, only the paragraph under the pointer.** Delimiters never pair across paragraphs, and scanning the whole visible grid on every change would cost work on every frame of streaming output.
- **KaTeX, loaded with the first formula.** It renders synchronously; MathJax is larger, slower and asynchronous.

## Security

Pane text is controlled by the programs in it. KaTeX parses it with `trust` off (no `\href`, `\url`, `\includegraphics`, classes or ids), `throwOnError` and bounded expansion (`packages/terminal/src/mathRender.ts`); its HTML is the only markup inserted.

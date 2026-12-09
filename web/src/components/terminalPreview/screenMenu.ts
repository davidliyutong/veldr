// Whether a terminal's screen, as the page draws it, ends in a coding
// agent's selection list or dialog: what Enter would answer, not a prompt
// that takes a message. The terminal preview's Send to Terminal and the
// switch of a terminal's agent to a chat type text and Enter into the
// agent; into such a list the text is lost and Enter picks the option
// selected (Codex's question near a rate limit switched the model so).
//
// The machine's detection reports the lists it knows as blocked
// (docs/features/25-agent-detection.md; amendments/codex.toml); this check
// covers the others (a list the user opened, an agent's version whose
// rules lag) and the time before the machine's report arrives. It reads
// only the last few non-empty rows, where these lists put their footer,
// and only footers that name Enter as confirming or selecting: Codex's
// "Press enter to confirm or esc to go back", Claude Code's "Enter to
// confirm · Esc to cancel", Gemini CLI's "(Use Enter to select)". An
// agent's composer says "send" or "submit", never these.

/** How many of the screen's last non-empty rows are read. */
export const MENU_ROWS = 4;

const FOOTER = /(?<![\p{L}\p{N}])(?:enter|return|↵|⏎)\s+to\s+(?:confirm|select|choose)(?![\p{L}\p{N}])/iu;

/** Whether screen (rows separated by newlines) ends in a selection list's
 * or dialog's footer. */
export function screenShowsMenu(screen: string): boolean {
  const rows = screen.split('\n');
  for (let i = rows.length - 1, seen = 0; i >= 0 && seen < MENU_ROWS; i--) {
    const row = rows[i].trim();
    if (!row) continue;
    seen++;
    if (FOOTER.test(row)) return true;
  }
  return false;
}

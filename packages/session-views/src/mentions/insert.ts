// What a chosen mention puts into its input, by what reads the input:
//
// - A chat's agent (`chat`): a file stays `@path`, sent as a link to the
//   file as well (the composer's own, conversation/attach.ts promptContent);
//   a machine is its name, with the ssh target that reaches it, since the
//   agent knows no names of ours; a terminal is what its screen shows now,
//   in a fenced block under a line naming it, since the agent cannot reach
//   a terminal of ours (collaboration's tools may be off, [47]) and an
//   address alone would mean nothing to it.
// - A commit message (`plain`), read by people in a repository's history
//   long after the terminal and the machine are gone: a file is its path
//   in the repository, a machine its name, a terminal the text of its
//   screen (a test run's result), with no markup.
//
// A terminal gives its screen only, never its scrollback: reading history
// lines scrolls a full-screen program for everyone who watches it
// (AGENTS.md), and the screen is what the user saw when they named it.
import { t } from '@workspace/session-i18n';
import { mentionContent, type Mention, type MentionContext } from './model';

export type MentionStyle = 'chat' | 'plain';

/** What a mention inserts: inline text, or a block on lines of its own. */
export interface MentionInsert {
  text: string;
  block?: boolean;
}

/** A fence longer than any run of backticks in text (CommonMark). */
export function fenceFor(text: string): string {
  let longest = 0;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  return '`'.repeat(Math.max(3, longest + 1));
}

/** The text a mention inserts in an input of that style; rejects when
 * what it holds cannot be read (a terminal of a machine away). */
export async function mentionInsert(m: Mention, style: MentionStyle, ctx: MentionContext = {}): Promise<MentionInsert> {
  switch (m.ref.kind) {
    case 'file':
    case 'dir':
      return { text: m.label };
    case 'machine': {
      if (style === 'plain') return { text: m.label };
      if (m.ref.m === ctx.m) return { text: t('mentions.chat.thisMachine', { name: m.label }) };
      return { text: m.address ? `${m.label} (ssh ${m.address})` : m.label };
    }
    case 'terminal': {
      const screen = await mentionContent(m.ref);
      if (style === 'plain') return { text: screen, block: true };
      const fence = fenceFor(screen);
      const head = m.detail
        ? t('mentions.chat.terminalIn', { name: m.label, where: m.detail })
        : t('mentions.chat.terminal', { name: m.label });
      return { text: `${head}\n${fence}text\n${screen}\n${fence}`, block: true };
    }
  }
}

/** The text with a mention in place of the `@` word at range, and where the
 * caret goes after it. Inline text is followed by one space (one already
 * there is taken); a block gets lines of its own. */
export function placeMention(text: string, range: { start: number; end: number }, ins: MentionInsert): { text: string; caret: number } {
  const before = text.slice(0, range.start);
  const after = text.slice(range.end).replace(/^ /, '');
  if (!ins.block) {
    const head = `${before}${ins.text} `;
    return { text: head + after, caret: head.length };
  }
  const lead = before === '' || before.endsWith('\n') ? '' : '\n';
  const body = `${before}${lead}${ins.text.replace(/\n+$/, '')}`;
  return after.startsWith('\n') ? { text: body + after, caret: body.length + 1 } : { text: `${body}\n${after}`, caret: body.length + 1 };
}

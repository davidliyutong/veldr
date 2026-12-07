// The conversation view's English messages (web/src/conversation): the
// source of its message keys, gathered by web/src/i18n/en.ts.
// Split into timeline and composer modules for clean ownership.
import { composerEn } from './composer.en';
import { timelineEn } from './timeline.en';

export const en = {
  ...timelineEn,
  ...composerEn,
  'conversation.copy': 'Copy',
  'conversation.copyMessage': 'Copy message',
  'conversation.copyPlan': 'Copy plan',
  'conversation.copyTool': 'Copy tool content',
  'conversation.menu.copyMarkdown': 'Copy Message (Markdown)',
  'conversation.menu.copyPlainText': 'Copy Message (Plain Text)',
  'conversation.menu.copyCode': 'Copy Code',
  'conversation.menu.openFile': 'Open File',
  'conversation.menu.openInCode': 'Open in VS Code',
  'conversation.menu.copyPath': 'Copy Path',
  'conversation.menu.copyRelativePath': 'Copy Relative Path',
  'conversation.menu.openLink': 'Open Link',
  'conversation.menu.copyLink': 'Copy Link',
  'conversation.menu.quote': 'Quote in Reply',
  'conversation.menu.copyCommand': 'Copy Command',
  'conversation.menu.copyOutput': 'Copy Output',
} as const;

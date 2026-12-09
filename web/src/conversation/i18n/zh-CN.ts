// The conversation view's Chinese messages.
import type { en } from './en';
import { composerZhCN } from './composer.zh-CN';
import { timelineZhCN } from './timeline.zh-CN';

export const zhCN: Record<keyof typeof en, string> = {
  ...timelineZhCN,
  ...composerZhCN,
  'conversation.copy': '复制',
  'conversation.copyMessage': '复制消息',
  'conversation.copyPlan': '复制计划',
  'conversation.copyTool': '复制工具内容',
  'conversation.menu.copyMarkdown': '复制消息（Markdown）',
  'conversation.menu.copyPlainText': '复制消息（纯文本）',
  'conversation.menu.copyCode': '复制代码',
  'conversation.menu.openFile': '打开文件',
  'conversation.menu.openInCode': '在 VS Code 中打开',
  'conversation.menu.copyPath': '复制路径',
  'conversation.menu.copyRelativePath': '复制相对路径',
  'conversation.menu.openLink': '打开链接',
  'conversation.menu.copyLink': '复制链接',
  'conversation.menu.quote': '引用到回复',
  'conversation.menu.copyCommand': '复制命令',
  'conversation.menu.copyOutput': '复制输出',
};
